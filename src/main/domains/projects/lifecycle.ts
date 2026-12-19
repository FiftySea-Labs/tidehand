import type { Item, Store } from '../../../shared/host';
import type {
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectRecord,
  ProjectRolloverEvaluation,
} from '../../../shared/projects';
import {
  STORE_TABLES,
  type StoredBotRecord,
  type StoredGroupChatRecord,
  type StoredSessionRecord,
} from '../../../shared/store-tables';
import { normalizeProjectRelPath } from '../../policy/project-scope';

export const DEFAULT_ROLLOVER_IDLE_MS = 8 * 60 * 60 * 1000; // 8 hours
export const DEFAULT_ROLLOVER_MIN_TURNS = 6;
export const DEFAULT_ROLLOVER_CONTEXT_RATIO = 0.75;
export const DEFAULT_NUDGE_MIN_TURNS = 4;
const MAX_REFERENCED_PATHS_PER_SESSION = 64;

type StoredGroupSessionLike = Item & {
  groupChatId?: string;
  projectId?: string;
  title?: string;
  archived?: boolean;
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

/**
 * Lists all conversations across every BOT and Group Chat bound to a project, with optional
 * entity filtering, text query search, and file reverse-lookup (`relPath`).
 */
export function listProjectConversations(
  store: Store,
  project: ProjectRecord,
  options?: {
    entityId?: string;
    query?: string;
    relPath?: string;
    limit?: number;
  },
): ProjectConversationSummary[] {
  const boundBotIds = new Set<string>([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean));
  const boundGroupIds = new Set<string>((project.groupChatIds ?? []).filter(Boolean));
  const query = options?.query?.trim().toLowerCase() ?? '';
  const targetRel = options?.relPath ? normalizeProjectRelPath(options.relPath).toLowerCase() : '';
  const limit = Math.max(1, Math.min(200, options?.limit ?? 100));

  const botNames = new Map<string, string>();
  for (const bot of store.list<StoredBotRecord>(STORE_TABLES.bots)) {
    if (boundBotIds.has(bot.id)) botNames.set(bot.id, bot.name || bot.id);
  }
  const groupNames = new Map<string, string>();
  for (const group of store.list<StoredGroupChatRecord>(STORE_TABLES.group_chats)) {
    if (boundGroupIds.has(group.id)) groupNames.set(group.id, group.name || group.id);
  }

  const botMsgCounts = new Map<string, number>();
  for (const msg of store.list(STORE_TABLES.messages)) {
    const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (sid) botMsgCounts.set(sid, (botMsgCounts.get(sid) ?? 0) + 1);
  }
  const groupMsgCounts = new Map<string, number>();
  for (const msg of store.list(STORE_TABLES.group_messages)) {
    const sid = typeof msg.groupSessionId === 'string' ? msg.groupSessionId : '';
    if (sid) groupMsgCounts.set(sid, (groupMsgCounts.get(sid) ?? 0) + 1);
  }

  const results: ProjectConversationSummary[] = [];

  for (const session of store.list<StoredSessionRecord>(STORE_TABLES.bot_sessions)) {
    if (session.archived) continue;
    const botId = session.botId ?? '';
    if (!boundBotIds.has(botId) && session.projectId !== project.id) continue;
    if (options?.entityId && botId !== options.entityId) continue;

    const refs = Array.isArray(session.referencedRelPaths) ? session.referencedRelPaths : [];
    if (targetRel && !refs.some((p) => p.toLowerCase() === targetRel)) continue;

    const entityName = botNames.get(botId) ?? botId;
    const title = session.title || entityName;
    if (query) {
      const hay = `${title} ${entityName} ${refs.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    results.push({
      sessionId: session.id,
      kind: 'bot',
      entityId: botId,
      entityName,
      title,
      createdAt: session.createdAt ?? 0,
      updatedAt: session.updatedAt ?? session.createdAt ?? 0,
      messageCount: botMsgCounts.get(session.id) ?? 0,
      referencedRelPaths: refs,
      ...(session.rolloverFromSessionId ? { rolloverFromSessionId: session.rolloverFromSessionId } : {}),
      hasHandoffSummary: Boolean(session.handoffSummary?.trim()),
    });
  }

  for (const gSession of store.list<StoredGroupSessionLike>(STORE_TABLES.group_sessions)) {
    if (gSession.archived) continue;
    const groupId = gSession.groupChatId ?? '';
    if (!boundGroupIds.has(groupId) && gSession.projectId !== project.id) continue;
    if (options?.entityId && groupId !== options.entityId) continue;

    const refs = Array.isArray(gSession.referencedRelPaths) ? gSession.referencedRelPaths : [];
    if (targetRel && !refs.some((p) => p.toLowerCase() === targetRel)) continue;

    const entityName = groupNames.get(groupId) ?? groupId;
    const title = gSession.title || entityName;
    if (query) {
      const hay = `${title} ${entityName} ${refs.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    results.push({
      sessionId: gSession.id,
      kind: 'group',
      entityId: groupId,
      entityName,
      title,
      createdAt: gSession.createdAt ?? 0,
      updatedAt: gSession.updatedAt ?? gSession.createdAt ?? 0,
      messageCount: groupMsgCounts.get(gSession.id) ?? 0,
      referencedRelPaths: refs,
      ...(gSession.rolloverFromSessionId ? { rolloverFromSessionId: gSession.rolloverFromSessionId } : {}),
      hasHandoffSummary: Boolean(gSession.handoffSummary?.trim()),
    });
  }

  return results
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.sessionId.localeCompare(b.sessionId))
    .slice(0, limit);
}
