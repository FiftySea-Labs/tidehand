import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveConversationRuntimeState, type ConversationRuntimeSummary } from '@tidehand/composer-kit';
import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import { isSupersededSteerRun, type Item, type PreparedRun, type Run, type Store } from '../../../shared/host';
import {
  PROJECT_HANDOFF_MAX_BYTES,
  type ProjectConversationSummary,
  type ProjectCrossTopicNudge,
  type ProjectFsDeltaEvent,
  type ProjectRecord,
  type ProjectRolloverEvaluation,
} from '../../../shared/projects';
import {
  STORE_TABLES,
  type StoredBotRecord,
  type StoredGroupChatRecord,
  type StoredSessionRecord,
} from '../../../shared/store-tables';
import { queryGroupMessagesBySessionIds, queryMessagesBySessionIds } from '../../storage/domain-indexed-queries';
import { isPathInExcludedSubdir, isProjectMetadataRelPath, normalizeProjectRelPath } from '../../policy/project-scope';
import { resolveActiveProjectForRun } from '../../policy/workspace-scope';
import {
  canAccessGroupSession,
  canAccessSession,
  createRemoteAclStore,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isGroupReadable,
  OWNER_PRINCIPAL_ID,
} from '../../remote/acl';
import { queryPendingAttentionRecords, queryRunsForBot, queryRunsForGroupChat } from '../../storage/indexed-queries';
import { isInternalProactiveReflectionRun, redactSecretTokens } from '../bots/types';
import { resolveSessionReadCursor } from '../entity-list-enrichment';
import { selectLatestGroupRoundFailedRun } from '../inbox-group-and-flow-failures';
import { isNativeGroupChatRun } from '../trusted-policy';
import { readProjectManifest } from './manifest';

const TERMINAL_RUN_STATUSES = new Set<string>(['completed', 'failed', 'cancelled', 'interrupted', 'rejected']);

export const DEFAULT_ROLLOVER_IDLE_MS = 8 * 60 * 60 * 1000; // 8 hours
export const DEFAULT_ROLLOVER_MIN_TURNS = 6;
export const DEFAULT_ROLLOVER_CONTEXT_RATIO = 0.75;
export const DEFAULT_NUDGE_MIN_TURNS = 4;
const MAX_REFERENCED_PATHS_PER_SESSION = 64;
const MAX_HANDOFF_REFERENCED_PATHS = 8;
const MAX_HANDOFF_RECENT_MESSAGES = 6;
const MAX_HANDOFF_TURN_CHARS = 320;

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting multi-byte characters.
 */
export function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let out = '';
  let used = 0;
  for (const ch of raw) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return budget > 0 ? `${out.trimEnd()}${ellipsis}` : out;
}

/**
 * Checks whether automatic soft-handoff rollover is enabled for a project (default: true).
 */
export function isProjectAutoRolloverEnabled(rootPath: string): boolean {
  const loaded = readProjectManifest(rootPath);
  if (loaded.corruptError) return true;
  return loaded.data?.autoRolloverEnabled !== false;
}

/**
 * Builds a bounded (<= 3 KiB UTF-8), secret-redacted handoff summary from an existing
 * project session's latest compaction summary, recent turns, and recently referenced files.
 */
export function buildProjectRolloverHandoffSummary(params: {
  projectName: string;
  previousTitle?: string;
  compactionSummary?: string;
  recentTurns?: ReadonlyArray<{ roleLabel: string; text: string }>;
  referencedRelPaths?: readonly string[];
  maxBytes?: number;
}): string {
  const maxBytes = Math.max(256, Math.min(PROJECT_HANDOFF_MAX_BYTES, params.maxBytes ?? PROJECT_HANDOFF_MAX_BYTES));
  const sections: string[] = [];

  const titlePart = params.previousTitle?.trim()
    ? ` ("${redactSecretTokens(params.previousTitle.trim()).replace(/\s+/g, ' ').slice(0, 120)}")`
    : '';
  sections.push(`Continued from previous conversation${titlePart} in project "${params.projectName}".`);

  const compaction = params.compactionSummary?.trim();
  if (compaction) {
    sections.push(`Prior summary:\n${redactSecretTokens(compaction).slice(0, 1400)}`);
  }

  const recentLines = (params.recentTurns ?? [])
    .slice(-MAX_HANDOFF_RECENT_MESSAGES)
    .map((turn) => {
      const compact = redactSecretTokens(turn.text).replace(/\s+/g, ' ').trim();
      if (!compact) return undefined;
      const label = turn.roleLabel.trim() || 'Participant';
      return `- ${label}: ${compact.slice(0, MAX_HANDOFF_TURN_CHARS)}`;
    })
    .filter((line): line is string => Boolean(line));
  if (recentLines.length > 0) {
    sections.push(`Recent turns:\n${recentLines.join('\n')}`);
  }

  const refPaths = [...new Set((params.referencedRelPaths ?? []).map(normalizeProjectRelPath).filter(Boolean))].slice(
    0,
    MAX_HANDOFF_REFERENCED_PATHS,
  );
  if (refPaths.length > 0) {
    sections.push(`Recently referenced project files: ${refPaths.join(', ')}`);
  }

  return truncateUtf8Bytes(redactSecretTokens(sections.join('\n\n')).trim(), maxBytes);
}

/**
 * Records a project-relative file touched by an AI workspace tool during an active run.
 */
export function recordProjectToolFileReference(
  store: Store,
  run: Run,
  projectId: string | undefined,
  filePath: string,
): string[] | undefined {
  if (!projectId || !filePath.trim()) return undefined;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  if (!project || project.archived) return undefined;

  const isGroup = isNativeGroupChatRun(run) || run.request.trigger === 'group_message';
  const sessionId = isGroup
    ? (run.request.target.groupSessionId ?? run.request.target.sessionId)
    : run.request.target.sessionId;
  if (!sessionId) return undefined;

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(project.rootPath);
  } catch {
    canonicalRoot = resolve(project.rootPath);
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(filePath);
  } catch {
    canonicalTarget = resolve(filePath);
  }

  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  const relRaw = caseFold
    ? canonicalTarget.toLowerCase().startsWith(rootPrefix.toLowerCase())
      ? relative(canonicalRoot, canonicalTarget)
      : '..'
    : relative(canonicalRoot, canonicalTarget);
  if (!relRaw || relRaw.startsWith('..') || isAbsolute(relRaw)) return undefined;

  const relPath = normalizeProjectRelPath(relRaw);
  if (!relPath || relPath.includes('..') || isProjectMetadataRelPath(relPath)) return undefined;

  return recordSessionFileReference(store, isGroup ? 'group' : 'bot', sessionId, relPath, projectId);
}

type StoredGroupSessionLike = Item & {
  groupChatId?: string;
  projectId?: string;
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  referencedRelPaths?: string[];
  rolloverFromSessionId?: string;
  handoffSummary?: string;
  createdAt?: number;
  updatedAt?: number;
};

/**
 * Evaluates whether an active project conversation should automatically roll over into a fresh
 * session with a soft handoff summary:
 * - Idle >= 8 hours (or crossed local calendar day) AND turnCount >= 6, OR
 * - Context utilization >= 75% of the effective context window.
 */
export function evaluateProjectConversationRollover(params: {
  lastMessageAtMs?: number;
  nowMs: number;
  turnCount: number;
  usedTokens?: number;
  windowTokens?: number;
  idleThresholdMs?: number;
  minTurns?: number;
  contextRatioThreshold?: number;
}): ProjectRolloverEvaluation {
  const idleThresholdMs = params.idleThresholdMs ?? DEFAULT_ROLLOVER_IDLE_MS;
  const minTurns = params.minTurns ?? DEFAULT_ROLLOVER_MIN_TURNS;
  const contextThreshold = params.contextRatioThreshold ?? DEFAULT_ROLLOVER_CONTEXT_RATIO;

  const contextRatio =
    typeof params.usedTokens === 'number' && typeof params.windowTokens === 'number' && params.windowTokens > 0
      ? params.usedTokens / params.windowTokens
      : undefined;

  if (contextRatio !== undefined && contextRatio >= contextThreshold) {
    return {
      shouldRollover: true,
      reason: 'context_threshold',
      contextRatio: Number(contextRatio.toFixed(3)),
      turnCount: params.turnCount,
    };
  }

  if (typeof params.lastMessageAtMs === 'number' && params.turnCount >= minTurns) {
    const elapsedMs = Math.max(0, params.nowMs - params.lastMessageAtMs);
    if (elapsedMs >= idleThresholdMs) {
      return {
        shouldRollover: true,
        reason: 'daily_idle',
        idleHours: Number((elapsedMs / 3_600_000).toFixed(2)),
        turnCount: params.turnCount,
      };
    }
  }

  return {
    shouldRollover: false,
    ...(contextRatio !== undefined ? { contextRatio: Number(contextRatio.toFixed(3)) } : {}),
    turnCount: params.turnCount,
  };
}

function extractTopicDirectoryKey(relPath: string): string | undefined {
  const clean = normalizeProjectRelPath(relPath);
  if (!clean) return undefined;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  // Use up to 2 leading segments (e.g., `02-Targets/NVDA` vs `02-Targets/TSM`) so sibling entity
  // folders inside a structured directory trigger accurate cross-topic detection.
  return parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * Zero-LLM heuristic that detects when the user opens a file in a different project topic
 * directory after spending >= 4 turns focused on another directory, allowing the UI to surface
 * a gentle, non-blocking suggestion to open a dedicated conversation.
 */
export function evaluateProjectCrossTopicNudge(params: {
  sessionReferencedRelPaths: readonly string[];
  turnCount: number;
  openedFileRelPath: string;
  minTurns?: number;
}): ProjectCrossTopicNudge {
  const minTurns = params.minTurns ?? DEFAULT_NUDGE_MIN_TURNS;
  if (params.turnCount < minTurns || params.sessionReferencedRelPaths.length === 0) {
    return { shouldNudge: false };
  }

  const targetDir = extractTopicDirectoryKey(params.openedFileRelPath);
  if (!targetDir) return { shouldNudge: false };

  const dirCounts = new Map<string, number>();
  for (const rel of params.sessionReferencedRelPaths) {
    const key = extractTopicDirectoryKey(rel);
    if (!key) continue;
    dirCounts.set(key, (dirCounts.get(key) ?? 0) + 1);
  }

  let dominantDir: string | undefined;
  let dominantCount = 0;
  for (const [dir, count] of dirCounts.entries()) {
    if (count > dominantCount) {
      dominantDir = dir;
      dominantCount = count;
    }
  }

  if (!dominantDir || dominantDir.toLowerCase() === targetDir.toLowerCase()) {
    return { shouldNudge: false };
  }

  // Only nudge when the conversation is genuinely focused on one topic directory rather than
  // already spanning multiple unrelated directories.
  if (dirCounts.has(targetDir)) return { shouldNudge: false };

  return {
    shouldNudge: true,
    currentFocusDir: dominantDir,
    newTargetDir: targetDir,
    newFileRelPath: normalizeProjectRelPath(params.openedFileRelPath),
  };
}

/**
 * Records a project-relative file path touched or referenced by a BOT or Group Chat session,
 * powering File -> Conversations reverse lookup without scanning full transcripts.
 */
export function recordSessionFileReference(
  store: Store,
  kind: 'bot' | 'group',
  sessionId: string,
  relPath: string,
  projectId?: string,
): string[] {
  const normalized = normalizeProjectRelPath(relPath);
  if (!normalized || normalized.includes('..')) return [];

  const table = kind === 'bot' ? STORE_TABLES.bot_sessions : STORE_TABLES.group_sessions;
  const row = store.get<StoredSessionRecord & StoredGroupSessionLike>(table, sessionId);
  if (!row) return [];

  const existing = Array.isArray(row.referencedRelPaths) ? row.referencedRelPaths : [];
  const next = [normalized, ...existing.filter((p) => p !== normalized)].slice(0, MAX_REFERENCED_PATHS_PER_SESSION);
  store.put(table, {
    ...row,
    ...(projectId && !row.projectId ? { projectId } : {}),
    referencedRelPaths: next,
  });
  return next;
}

const MAX_SNIPPET_CHARS = 140;

function extractMatchedMessageSnippet(rawText: string, lowerQuery: string): string | undefined {
  const clean = redactSecretTokens(rawText).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const idx = clean.toLowerCase().indexOf(lowerQuery);
  if (idx < 0) return undefined;
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  const start = Math.max(0, idx - 36);
  const end = Math.min(clean.length, start + MAX_SNIPPET_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/**
 * Lists all conversations across every BOT and Group Chat bound to a project, with optional
 * entity filtering, text query search (matching title, member name, referenced files, and
 * non-compaction message text), and file reverse-lookup (`relPath`).
 */
export function listProjectConversations(
  store: Store,
  project: ProjectRecord,
  options?: {
    entityId?: string;
    query?: string;
    relPath?: string;
    limit?: number;
    includeArchived?: boolean;
    callerPrincipalId?: string;
    excludedSubdirs?: readonly string[];
    isTitleNaming?: (sessionId: string) => boolean;
  },
): ProjectConversationSummary[] {
  const boundBotIds = new Set<string>([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean));
  const boundGroupIds = new Set<string>((project.groupChatIds ?? []).filter(Boolean));
  const query = options?.query?.trim().toLowerCase() ?? '';
  const targetRel = options?.relPath ? normalizeProjectRelPath(options.relPath).toLowerCase() : '';
  const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
  const includeArchived = options?.includeArchived === true;
  const callerPrincipalId = options?.callerPrincipalId?.trim() || OWNER_PRINCIPAL_ID;
  const excludedSubdirs = options?.excludedSubdirs ?? [];
  const callerPolicy =
    callerPrincipalId !== OWNER_PRINCIPAL_ID ? createRemoteAclStore(store).resolvePolicy(callerPrincipalId) : null;

  const botNames = new Map<string, string>();
  for (const bot of store.list<StoredBotRecord>(STORE_TABLES.bots)) {
    if (boundBotIds.has(bot.id)) botNames.set(bot.id, bot.name || bot.id);
  }
  const groupNames = new Map<string, string>();
  const groupRecordsById = new Map<string, StoredGroupChatRecord>();
  for (const group of store.list<StoredGroupChatRecord>(STORE_TABLES.group_chats)) {
    if (boundGroupIds.has(group.id)) {
      groupNames.set(group.id, group.name || group.id);
      groupRecordsById.set(group.id, group);
    }
  }

  const scrubRefs = (raw: unknown): string[] => {
    const refs = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [];
    if (excludedSubdirs.length === 0) return refs;
    return refs.filter((rel) => !isPathInExcludedSubdir(project.rootPath, rel, excludedSubdirs));
  };

  // Phase 1: Collect ACL-authorized candidate sessions belonging to this project BEFORE scanning messages/runs
  // or slicing to `limit`, preventing Owner private/archived/schedule rows from starving non-Owner members.
  // 1:1 BOT conversations are strictly scoped to `session.projectId === project.id` so unscoped
  // BOT-list chats do not clutter bound projects' conversation rails.
  const candidateBotSessions: Array<{ session: StoredSessionRecord; botId: string; refs: string[] }> = [];
  const candidateBotSessionIds = new Set<string>();
  for (const session of store.list<StoredSessionRecord>(STORE_TABLES.bot_sessions)) {
    if (!includeArchived && session.archived) continue;
    if (session.projectId !== project.id) continue;
    const botId = session.botId ?? '';
    if (options?.entityId && botId !== options.entityId) continue;

    if (callerPolicy) {
      const botMode = getBotGrantMode(callerPolicy, botId);
      if (!isBotReadable(botMode)) continue;
      if (
        !canAccessSession(callerPolicy, botMode, session, {
          store,
          botId,
          projectId: project.id,
        })
      ) {
        continue;
      }
    }

    const refs = scrubRefs(session.referencedRelPaths);
    if (targetRel && !refs.some((p) => p.toLowerCase() === targetRel)) continue;

    candidateBotSessions.push({ session, botId, refs });
    candidateBotSessionIds.add(session.id);
  }

  // Group Chat conversations are likewise strictly scoped to `gSession.projectId === project.id`
  // so unscoped Group-list chats do not clutter bound projects' conversation rails.
  const candidateGroupSessions: Array<{ gSession: StoredGroupSessionLike; groupId: string; refs: string[] }> = [];
  const candidateGroupSessionIds = new Set<string>();
  for (const gSession of store.list<StoredGroupSessionLike>(STORE_TABLES.group_sessions)) {
    if (!includeArchived && gSession.archived) continue;
    if (gSession.projectId !== project.id) continue;
    const groupId = gSession.groupChatId ?? '';
    if (options?.entityId && groupId !== options.entityId) continue;

    if (callerPolicy) {
      const groupMode = getGroupGrantMode(callerPolicy, groupId);
      if (!isGroupReadable(groupMode)) continue;
      const gc = groupRecordsById.get(groupId);
      if (gc && filterAuthorizedGroupMembers(callerPolicy, gc.memberBotIds ?? [], false).length === 0) continue;
      if (
        !canAccessGroupSession(callerPolicy, groupMode, gSession, {
          store,
          groupChatId: groupId,
          projectId: project.id,
        })
      ) {
        continue;
      }
    }

    const refs = scrubRefs(gSession.referencedRelPaths);
    if (targetRel && !refs.some((p) => p.toLowerCase() === targetRel)) continue;

    candidateGroupSessions.push({ gSession, groupId, refs });
    candidateGroupSessionIds.add(gSession.id);
  }

  // Phase 2: Count messages and match search snippets strictly for candidate sessions.
  const botMsgCounts = new Map<string, number>();
  const botMatchedSnippet = new Map<string, { ts: number; snippet: string }>();
  if (candidateBotSessionIds.size > 0) {
    for (const msg of queryMessagesBySessionIds<
      Item & { sessionId?: string; kind?: string; text?: string; createdAt?: number }
    >(store, [...candidateBotSessionIds])) {
      const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      if (!sid) continue;
      botMsgCounts.set(sid, (botMsgCounts.get(sid) ?? 0) + 1);
      if (!query || msg.kind === 'compaction') continue;
      const rawText = typeof msg.text === 'string' ? msg.text : '';
      if (!rawText) continue;
      const displayText =
        msg.role === 'user'
          ? resolveUserMessagePlainDisplayText({
              text: rawText,
              cardAction: msg.cardAction,
            })
          : rawText;
      const snippet = extractMatchedMessageSnippet(displayText, query);
      if (!snippet) continue;
      const ts = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = botMatchedSnippet.get(sid);
      if (!prev || ts >= prev.ts) {
        botMatchedSnippet.set(sid, { ts, snippet });
      }
    }
  }
  const groupMsgCounts = new Map<string, number>();
  const groupMatchedSnippet = new Map<string, { ts: number; snippet: string }>();
  if (candidateGroupSessionIds.size > 0) {
    for (const msg of queryGroupMessagesBySessionIds<
      Item & { groupSessionId?: string; hiddenNoReply?: boolean; text?: string; createdAt?: number }
    >(store, [...candidateGroupSessionIds])) {
      const sid = typeof msg.groupSessionId === 'string' ? msg.groupSessionId : '';
      if (!sid) continue;
      if (msg.hiddenNoReply === true) continue;
      groupMsgCounts.set(sid, (groupMsgCounts.get(sid) ?? 0) + 1);
      if (!query) continue;
      const rawText = typeof msg.text === 'string' ? msg.text : '';
      if (!rawText) continue;
      const sender = msg.sender && typeof msg.sender === 'object' ? (msg.sender as { kind?: unknown }) : undefined;
      const displayText =
        sender?.kind === 'user'
          ? resolveUserMessagePlainDisplayText({
              text: rawText,
              cardAction: msg.cardAction,
            })
          : rawText;
      const snippet = extractMatchedMessageSnippet(displayText, query);
      if (!snippet) continue;
      const ts = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = groupMatchedSnippet.get(sid);
      if (!prev || ts >= prev.ts) {
        groupMatchedSnippet.set(sid, { ts, snippet });
      }
    }
  }

  // Phase 3: Apply query filter on scrubbed refs + title + entityName + message snippets.
  const matchedBotSessions: Array<{ session: StoredSessionRecord; botId: string; refs: string[] }> = [];
  const referencedBotIds = new Set<string>();
  for (const item of candidateBotSessions) {
    const { session, botId, refs } = item;
    const entityName = botNames.get(botId) ?? botId;
    const title = session.title || entityName;
    if (query) {
      const hay = `${title} ${entityName} ${refs.join(' ')}`.toLowerCase();
      if (!hay.includes(query) && !botMatchedSnippet.has(session.id)) continue;
    }
    matchedBotSessions.push(item);
    if (botId) referencedBotIds.add(botId);
  }

  const matchedGroupSessions: Array<{ gSession: StoredGroupSessionLike; groupId: string; refs: string[] }> = [];
  const referencedGroupIds = new Set<string>();
  for (const item of candidateGroupSessions) {
    const { gSession, groupId, refs } = item;
    const entityName = groupNames.get(groupId) ?? groupId;
    const title = gSession.title || entityName;
    if (query) {
      const hay = `${title} ${entityName} ${refs.join(' ')}`.toLowerCase();
      if (!hay.includes(query) && !groupMatchedSnippet.has(gSession.id)) continue;
    }
    matchedGroupSessions.push(item);
    if (groupId) referencedGroupIds.add(groupId);
  }

  const pendingAttentionByRun = new Map<string, number>();
  if (matchedBotSessions.length > 0 || matchedGroupSessions.length > 0) {
    for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(
      store,
    )) {
      if (typeof att.runId !== 'string') continue;
      pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
    }
  }

  const botRunsBySession = new Map<string, Run[]>();
  for (const botId of referencedBotIds) {
    for (const run of queryRunsForBot(store, botId)) {
      if (isInternalProactiveReflectionRun(run)) continue;
      const sid = run.request.target.sessionId;
      if (!sid) continue;
      const list = botRunsBySession.get(sid);
      if (list) list.push(run);
      else botRunsBySession.set(sid, [run]);
    }
  }

  const groupRunsBySession = new Map<string, Run[]>();
  for (const groupId of referencedGroupIds) {
    for (const run of queryRunsForGroupChat(store, groupId)) {
      const sid = run.request.target.groupSessionId ?? run.request.target.sessionId;
      if (!sid) continue;
      const list = groupRunsBySession.get(sid);
      if (list) list.push(run);
      else groupRunsBySession.set(sid, [run]);
    }
  }

  const results: ProjectConversationSummary[] = [];

  for (const { session, botId, refs } of matchedBotSessions) {
    const entityName = botNames.get(botId) ?? botId;
    const title = session.title || entityName;

    const sRuns = botRunsBySession.get(session.id) ?? [];
    sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const activeRuns = sRuns.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status));
    const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
    const isRunning = activeRuns.length > 0;
    let pendingAttentionCount = 0;
    for (const r of activeRuns) {
      const mapped = pendingAttentionByRun.get(r.id) ?? 0;
      const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
      pendingAttentionCount += Math.max(mapped, waitingFallback);
    }
    const latestRun = sRuns.find((r) => !isSupersededSteerRun(r));
    const principalLastReadAt = resolveSessionReadCursor(session, callerPrincipalId);
    const latestRunErrorAt = latestRun?.endedAt ?? latestRun?.createdAt ?? 0;
    const hasRecentError =
      Boolean(latestRun && (latestRun.status === 'failed' || latestRun.status === 'interrupted')) &&
      latestRunErrorAt > principalLastReadAt;
    const hasUnreadMessage =
      typeof session.lastAssistantMessageAt === 'number' && session.lastAssistantMessageAt > principalLastReadAt;
    const unreadDone = !isRunning && hasUnreadMessage;
    const runtimeSummary: ConversationRuntimeSummary = {
      state: resolveConversationRuntimeState({
        pendingAttentionCount,
        hasRecentError,
        isRunning,
        unreadDone,
      }),
      queuedCount,
      pendingAttentionCount,
      unreadDone,
      hasUnreadMessage,
      ...(session.planMode ? { planMode: true } : {}),
      ...(session.pinned ? { pinned: true } : {}),
      ...(hasRecentError && latestRun?.error ? { lastError: latestRun.error } : {}),
      ...(hasRecentError && latestRunErrorAt > 0 ? { lastErrorAt: latestRunErrorAt } : {}),
    };

    results.push({
      sessionId: session.id,
      kind: 'bot',
      entityId: botId,
      entityName,
      title,
      ...((session as { titleSource?: ProjectConversationSummary['titleSource'] }).titleSource
        ? { titleSource: (session as { titleSource?: ProjectConversationSummary['titleSource'] }).titleSource }
        : {}),
      ...(options?.isTitleNaming?.(session.id) ? { titleNaming: true } : {}),
      createdAt: session.createdAt ?? 0,
      updatedAt: session.updatedAt ?? session.createdAt ?? 0,
      messageCount: botMsgCounts.get(session.id) ?? 0,
      referencedRelPaths: refs,
      ...(session.rolloverFromSessionId ? { rolloverFromSessionId: session.rolloverFromSessionId } : {}),
      ...(session.forkedFromSessionId ? { forkedFromSessionId: session.forkedFromSessionId } : {}),
      ...(typeof session.version === 'number' ? { version: session.version } : {}),
      ...(query && botMatchedSnippet.get(session.id)
        ? { matchedSnippet: botMatchedSnippet.get(session.id)!.snippet }
        : {}),
      hasHandoffSummary: Boolean(session.handoffSummary?.trim()),
      purpose: session.purpose ?? 'chat',
      archived: Boolean(session.archived),
      pinned: Boolean(session.pinned),
      runtimeSummary,
    });
  }

  for (const { gSession, groupId, refs } of matchedGroupSessions) {
    const entityName = groupNames.get(groupId) ?? groupId;
    const title = gSession.title || entityName;

    const sRuns = groupRunsBySession.get(gSession.id) ?? [];
    const activeRuns = sRuns.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status));
    const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
    const isRunning = activeRuns.length > 0;
    let pendingAttentionCount = 0;
    for (const r of activeRuns) {
      const mapped = pendingAttentionByRun.get(r.id) ?? 0;
      const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
      pendingAttentionCount += Math.max(mapped, waitingFallback);
    }
    const principalLastReadAt = resolveSessionReadCursor(gSession, callerPrincipalId);
    const recentFailed = selectLatestGroupRoundFailedRun(sRuns, principalLastReadAt);
    const recentFailedRun = recentFailed?.run;
    const hasRecentError = Boolean(recentFailed);
    const recentFailedRunAt = recentFailed?.errorAt ?? 0;
    const hasUnreadMessage =
      typeof gSession.lastBotMessageAt === 'number' && gSession.lastBotMessageAt > principalLastReadAt;
    const unreadDone = !isRunning && hasUnreadMessage;
    const runtimeSummary: ConversationRuntimeSummary = {
      state: resolveConversationRuntimeState({
        pendingAttentionCount,
        hasRecentError,
        isRunning,
        unreadDone,
      }),
      queuedCount,
      pendingAttentionCount,
      unreadDone,
      hasUnreadMessage,
      ...(gSession.pinned ? { pinned: true } : {}),
      ...(hasRecentError && recentFailedRun?.error ? { lastError: recentFailedRun.error } : {}),
      ...(hasRecentError && recentFailedRunAt > 0 ? { lastErrorAt: recentFailedRunAt } : {}),
    };

    results.push({
      sessionId: gSession.id,
      kind: 'group',
      entityId: groupId,
      entityName,
      title,
      ...((gSession as { titleSource?: ProjectConversationSummary['titleSource'] }).titleSource
        ? { titleSource: (gSession as { titleSource?: ProjectConversationSummary['titleSource'] }).titleSource }
        : {}),
      ...(options?.isTitleNaming?.(gSession.id) ? { titleNaming: true } : {}),
      createdAt: gSession.createdAt ?? 0,
      updatedAt: gSession.updatedAt ?? gSession.createdAt ?? 0,
      messageCount: groupMsgCounts.get(gSession.id) ?? 0,
      referencedRelPaths: refs,
      ...(gSession.rolloverFromSessionId ? { rolloverFromSessionId: gSession.rolloverFromSessionId } : {}),
      ...(typeof gSession.version === 'number' ? { version: gSession.version } : {}),
      ...(query && groupMatchedSnippet.get(gSession.id)
        ? { matchedSnippet: groupMatchedSnippet.get(gSession.id)!.snippet }
        : {}),
      hasHandoffSummary: Boolean(gSession.handoffSummary?.trim()),
      purpose: 'chat',
      archived: Boolean(gSession.archived),
      pinned: Boolean(gSession.pinned),
      runtimeSummary,
    });
  }

  const bucketRank = (item: ProjectConversationSummary): number => {
    if (item.archived) return 3;
    if (item.purpose && item.purpose !== 'chat') return 2;
    return item.pinned ? 0 : 1;
  };

  return results
    .sort(
      (a, b) =>
        bucketRank(a) - bucketRank(b) ||
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt ||
        a.sessionId.localeCompare(b.sessionId),
    )
    .slice(0, limit);
}

/**
 * Triggers post-run incremental project reindexing and broadcasts a full-refresh FS delta
 * when a Project-scoped BOT, Group Chat, or Flow run settles, ensuring externally or ACP-written
 * files become visible and searchable immediately even if no client watcher was attached during the run.
 */
export function notifyProjectRunSettled(params: {
  store: Store;
  run: Run;
  prepared?: PreparedRun;
  invalidateIndexCache: (projectId: string) => void;
  scheduleFullIndex: (project: ProjectRecord) => void;
  onProjectFsChanged?: (event: ProjectFsDeltaEvent) => void;
}): void {
  const { store, run, prepared } = params;
  if (
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective' ||
    run.request.trigger === 'flow_builder'
  ) {
    return;
  }
  if (run.startedAt === undefined && run.status !== 'succeeded') return;
  const explicitProjectId =
    typeof prepared?.metadata?.projectId === 'string' && prepared.metadata.projectId.trim()
      ? prepared.metadata.projectId.trim()
      : undefined;
  const project = explicitProjectId
    ? store.get<ProjectRecord>(STORE_TABLES.projects, explicitProjectId)
    : resolveActiveProjectForRun(store, run);
  if (!project || project.archived) return;
  params.invalidateIndexCache(project.id);
  params.scheduleFullIndex(project);
  params.onProjectFsChanged?.({
    projectId: project.id,
    relPaths: [],
    fullRefresh: true,
    manifestChanged: false,
    automationsChanged: false,
    memoryChanged: false,
  });
}
