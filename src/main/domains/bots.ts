import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { type EntityAvatarConfig, normalizeAvatarTone, normalizeEntityAvatarConfig } from '@tidehand/avatar-kit';
import { normalizeMobileClientContext } from '@tidehand/remote-protocol';
import { normalizeBrowserProfileBinding, type BrowserProfileBinding } from '../../shared/browser';
import {
  HostError,
  type AttachmentMeta,
  type BotPermissionPolicy,
  type Data,
  type Handlers,
  type Item,
  type ModelSelection,
  type PreparedRun,
  type PromptPart,
  type RewindCommitResult,
  type RewindPreview,
  type Run,
  type Runs,
  type Store,
  type UiBlock,
} from '../../shared/host';
import type { Attachments } from './attachments';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace, rollbackCreatedBotWorkspace } from './bot-workspace';
import {
  evaluateAutoCompactionGuard,
  recordAutoCompactionFailure,
  recordAutoCompactionSuccess,
  resetCompactionGuard,
} from './compaction-guard';
import { consumeRunGuardrailNotices } from './run-guardrails';
import {
  clearEphemeralRunClientContext,
  formatMobileTurnContextLines,
  getEphemeralRunClientContext,
  setEphemeralRunClientContext,
} from './device-location-tool';
import {
  canAccessBotMemory,
  canAccessSession,
  getBotGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveRunPrincipalId,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import type { TurnChanges } from './turn-changes';
import {
  queryAllSessionMessages,
  queryBotSessions,
  queryPendingAttentionRecords,
  queryRunsForBot,
  querySessionMessagesPage,
} from '../storage/indexed-queries';
import {
  bool,
  digest,
  heading,
  id,
  integer,
  lookupText,
  optionalText,
  read,
  requestId,
  selection,
  terminal,
  text,
  version,
} from './common';
import {
  estimateTokens,
  extractReportedContextTokens,
  inspectSessionContext,
  invalidateCompactions,
  latestCompaction,
  persistCompaction,
  readWorkspaceInstructions,
  resolveContextWindow,
  selectEligibleCompactionMessages,
  selectHistoryWithinBudget,
  type CompactionSummarizer,
} from './context';
import {
  renderMentionDisplayText,
  resolveConversationRuntimeState,
  type ConversationRuntimeSummary,
  type StructuredContextRef,
} from '@tidehand/composer-kit';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../capabilities/evaluate-run';
import { assembleBotSystemContext, formatCapabilityTurnDelta } from '../context/assemblers';
import { toPromptMemories, type MemorySnapshot } from '../context/memory-helpers';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { prependTurnContext, renderTurnContextBlock, type TurnContextSection } from '../context/turn-context';
import { resolveFrozenWorkspaceInstructions } from '../context/workspace-instructions-snapshot';
import { BOT_SCHEDULE_RICH_OUTPUT_PROMPT } from './rich-output-prompt';
import { formatWorkspaceRosterPrompt } from './object-calls';
import type { ProactiveFeedbackUiBlock } from '@tidehand/remote-protocol';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import { CacheExpiryCompactionScheduler } from './cache-expiry-compaction';
import { recordGuardBaseline } from './flow-guard';
import { localDateString } from './memory-model';
import {
  computeMemoryTurnDelta,
  fitMemoriesToWindow,
  getOrFreezeSessionMemorySnapshot,
  removeSessionMemorySnapshots,
  renderFrozenMemoryBlock,
  touchMemorySnapshotDelta,
} from './memory-prompt';

const PERMISSION_POLICIES = new Set<BotPermissionPolicy>(['ask', 'workspace_auto', 'trusted']);

export type Bot = Item & {
  version: number;
  name: string;
  role: string;
  summary?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  workspacePath?: string;
  permissionPolicy?: BotPermissionPolicy;
  permissionPolicyExplicit?: boolean;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  notificationLevel?: 'all' | 'needs_me' | 'muted';
  browserProfile?: BrowserProfileBinding;
  autoCompactThreshold?: number;
  starterPrompts?: string[];
  dedicatedPrincipalId?: string;
  groupId?: string;
  archived: boolean;
  selection?: ModelSelection;
  createdAt: number;
  updatedAt: number;
  historyEpoch: number;
};

export type SessionSyncWatermark = {
  memoryEpoch?: number;
  memoryDate?: string;
  compactionId?: string;
  rosterFingerprint?: string;
  profileVersion?: number;
  lastDelegationSeq?: number;
  capabilityFingerprint?: string;
  workspaceDocDigest?: string;
};

export type ScheduleDigestRecord = Item & {
  id: string;
  botId: string;
  scheduleId?: string;
  title: string;
  summary: string;
  runId: string;
  createdAt: number;
  consumedAt?: number;
};

export type Session = Item & {
  version: number;
  botId: string;
  title: string;
  purpose: 'chat' | 'schedule' | 'call' | 'channel';
  purposeRef?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  planMode?: boolean;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  syncWatermark?: SessionSyncWatermark;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  nextSeq: number;
  completedSeq: number;
};

function sanitizeContextRefsInput(raw: unknown): StructuredContextRef[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set(['bot', 'file', 'dir', 'skill', 'flow', 'session']);
  const out: StructuredContextRef[] = [];
  for (const entry of raw.slice(0, 32)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.kind !== 'string' || !validKinds.has(rec.kind)) continue;
    if (typeof rec.id !== 'string' || !rec.id.trim() || rec.id.length > 512) continue;
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 200) : rec.id.trim();
    out.push({ kind: rec.kind as StructuredContextRef['kind'], id: rec.id.trim(), label });
  }
  return out;
}

export type DelegationResultMeta = {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
};

export type Message = Item & {
  botId: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  runId?: string;
  createdAt: number;
  completedSeq?: number;
  userMessageId?: string;
  steered?: boolean;
  attachments?: AttachmentMeta[];
  replyToMessageId?: string;
  replyPreview?: string;
  uiBlocks?: UiBlock[];
  kind?: 'compaction' | 'delegation_result' | 'handoff';
  compaction?: { beforeTokens: number; afterTokens: number; coveredUntilSeq: number; auto?: boolean };
  delegation?: DelegationResultMeta;
};

type ConversationRequest = Item & { fingerprint: string; sessionId: string; messageId: string; runId: string };
function normalizeWorkspacePath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = text(value, 'workspacePath', 4096);
  if (!isAbsolute(raw)) throw new HostError('INVALID_FIELD', { field: 'workspacePath' });
  try {
    const resolved = realpathSync(raw);
    if (!statSync(resolved).isDirectory()) throw new HostError('INVALID_DIRECTORY');
    return resolved;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_DIRECTORY');
  }
}

function normalizePermissionPolicy(value: unknown): BotPermissionPolicy {
  if (value === undefined || value === null || value === '') return 'workspace_auto';
  if (typeof value === 'string' && PERMISSION_POLICIES.has(value as BotPermissionPolicy)) {
    return value as BotPermissionPolicy;
  }
  throw new HostError('INVALID_FIELD', { field: 'permissionPolicy' });
}

function normalizeAvatarColor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = normalizeAvatarTone(value);
  if (normalized) return normalized;
  throw new HostError('INVALID_FIELD', { field: 'avatarColor' });
}

function normalizeBotAvatar(value: unknown): EntityAvatarConfig | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return normalizeEntityAvatarConfig(value, 'bot');
  } catch {
    throw new HostError('INVALID_FIELD', { field: 'avatar' });
  }
}

function normalizeAutoCompactThreshold(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0.6 && value <= 0.9) {
    return Math.round(value * 100) / 100;
  }
  throw new HostError('INVALID_FIELD', { field: 'autoCompactThreshold' });
}

function normalizeStarterPrompts(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > 120) throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= 4) break;
  }
  return cleaned.length ? cleaned : undefined;
}

function parseHistoryAfterBound(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const rel = /^(\d{1,4})([mhdw])$/i.exec(trimmed);
  if (rel) {
    const amount = Number.parseInt(rel[1]!, 10);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000;
    return Date.now() - amount * mult;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function redactSecretTokens(raw: string): string {
  return raw.replace(
    /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g,
    '[REDACTED]',
  );
}

/**
 * Formats cache-friendly runtime environment metadata (local date, weekday, IANA timezone, OS)
 * plus optional external IM channel framing for interactive BOT turns.
 */
function formatRuntimeEnvironmentContext(run: Run, nowMs = Date.now(), frozenDateOverride?: string): string[] {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const dateObj = frozenDateOverride ? new Date(`${frozenDateOverride}T12:00:00Z`) : new Date(nowMs);
  let dateLabel = frozenDateOverride ?? dateObj.toISOString().slice(0, 10);
  let weekday = '';
  try {
    if (!frozenDateOverride) {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(dateObj);
      const part = (kind: string) => parts.find((p) => p.type === kind)?.value ?? '';
      const built = `${part('year')}-${part('month')}-${part('day')}`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(built)) dateLabel = built;
    }
    weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(dateObj);
  } catch {
    // Fall back to UTC ISO date when Intl timezone formatting is unavailable.
  }
  const osLabel = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const lines = [
    `Runtime context: Local date ${dateLabel}${weekday ? ` (${weekday})` : ''}, timezone ${tz}, OS ${osLabel}.`,
  ];
  if (run.request.origin?.kind === 'channel') {
    const provider =
      (typeof run.request.origin.platform === 'string' && run.request.origin.platform.trim()
        ? run.request.origin.platform.trim()
        : undefined) ??
      (typeof run.request.origin.provider === 'string' && run.request.origin.provider.trim()
        ? run.request.origin.provider.trim()
        : undefined) ??
      'external IM';
    const chatType = run.request.origin.chatType === 'group' ? 'group' : 'direct';
    lines.push(
      `Channel context: External IM channel (${provider}, ${chatType} chat). Keep replies concise and readable on mobile chat clients.`,
    );
  }
  return lines;
}

export function createBots(
  store: Store,
  runs: Runs,
  memory: (botId: string) => MemorySnapshot,
  invalidateSources: (botId: string, sourceIds: string[]) => void,
  attachments?: Attachments,
  extras?: {
    previewMemoryRemoval?: (botId: string, sourceIds: string[]) => { memoryIds: string[]; candidateIds: string[] };
    turnChanges?: TurnChanges;
    dataRoot?: string;
    aclStore?: RemoteAclStore;
    onScheduleChanged?: (scheduleId: string) => void;
    getCompactionSummarizer?: () => CompactionSummarizer | undefined;
    getUserProfile?: () => { version: number; text: string };
    onTurnSettled?: (botId: string, sessionId: string) => void;
    onPreCompaction?: (botId: string) => void;
    onSessionBoundary?: (botId: string) => void;
    onProactiveSettle?: (run: Run) => {
      suppressChatMessage?: boolean;
      deferredToBriefing?: boolean;
      feedbackBlock?: ProactiveFeedbackUiBlock;
      urgent?: boolean;
    };
    onBotDeleted?: (botId: string) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
  },
) {
  const inFlightCompactions = new Map<string, Promise<void>>();

  const cacheExpiryCompaction = new CacheExpiryCompactionScheduler({
    enabled: () => {
      const pref = store.get<Item & { expiryCompactionEnabled?: unknown }>('model_settings', 'prompt-cache');
      return pref?.expiryCompactionEnabled !== false;
    },
    isSessionBusy: (sessionId) =>
      inFlightCompactions.has(sessionId) ||
      store
        .list<Run>('runs')
        .some(
          (r) =>
            r.request.executor.kind === 'bot' && r.request.target.sessionId === sessionId && !terminal.has(r.status),
        ),
    getSessionBudget: (botId, sessionId) => {
      const bot = store.get<Bot>('bots', botId);
      const session = store.get<Session>('bot_sessions', sessionId);
      if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return undefined;
      const messages = sessionMessages(bot.id, session.id);
      const remembered = memory(bot.id);
      const reported = latestSessionReportedTokens(bot.id, session.id);
      const breakdown = inspectSessionContext(store, {
        botId: bot.id,
        sessionId: session.id,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: bot.selection,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: reported,
      });
      return { usedTokens: breakdown.usedTokens, windowTokens: breakdown.windowTokens };
    },
    onCompact: (botId, sessionId) => {
      void runAutoCompactAsync(botId, sessionId, { preExpiry: true });
    },
  });
  const SCHEDULE_DIGESTS_TABLE = 'schedule_digests';
  const SCHEDULE_DIGEST_MAX_ENTRY_CHARS = 1_500;
  const SCHEDULE_DIGEST_MAX_UNREAD_BYTES = 6_144;

  function appendScheduleDigest(params: {
    botId: string;
    scheduleId?: string;
    title: string;
    summary: string;
    runId: string;
  }): void {
    const cleanSummary = redactSecretTokens(params.summary.trim()).slice(0, SCHEDULE_DIGEST_MAX_ENTRY_CHARS);
    if (!cleanSummary) return;
    const digestId = `sdig:${params.runId}`;
    if (store.get<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, digestId)) return;
    store.put<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, {
      id: digestId,
      botId: params.botId,
      ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
      title: params.title.slice(0, 120),
      summary: cleanSummary,
      runId: params.runId,
      createdAt: Date.now(),
    });
    // Enforce a rolling 6 KB cap per BOT on unread standalone schedule digests.
    const unread = store
      .list<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE)
      .filter((row) => row.botId === params.botId && !row.consumedAt)
      .sort((a, b) => a.createdAt - b.createdAt);
    let totalBytes = unread.reduce((sum, row) => sum + Buffer.byteLength(row.summary, 'utf8'), 0);
    for (const oldest of unread) {
      if (totalBytes <= SCHEDULE_DIGEST_MAX_UNREAD_BYTES) break;
      store.remove(SCHEDULE_DIGESTS_TABLE, oldest.id);
      totalBytes -= Buffer.byteLength(oldest.summary, 'utf8');
    }
  }

  function listUnreadScheduleDigests(botId: string): ScheduleDigestRecord[] {
    return store
      .list<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE)
      .filter((row) => row.botId === botId && !row.consumedAt)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-8);
  }

  function markScheduleDigestsConsumed(ids: readonly string[]): void {
    const now = Date.now();
    for (const digestId of ids) {
      const row = store.get<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, digestId);
      if (row && !row.consumedAt) {
        store.put<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, { ...row, consumedAt: now });
      }
    }
  }
  const get = (botId: string) => read<Bot>(store, 'bots', botId, 'BOT_NOT_FOUND');

  // DEC-01 Option A: smoothly migrate legacy non-archived BOTs that use an isolated default
  // sandbox directory and never had an explicit `permissionPolicy` set from `ask` -> `workspace_auto`.
  // BOTs bound to custom external directories or dedicated family principals remain untouched.
  if (extras?.dataRoot) {
    const migrationFlag = store.get<Item>('host_migrations', 'bot-default-policy-v1');
    if (!migrationFlag) {
      store.transaction(() => {
        for (const bot of store.list<Bot>('bots')) {
          if (
            !bot.archived &&
            !bot.dedicatedPrincipalId &&
            bot.permissionPolicy === 'ask' &&
            bot.permissionPolicyExplicit !== true &&
            isDefaultBotWorkspace(extras.dataRoot!, bot.id, bot.workspacePath)
          ) {
            store.put<Bot>('bots', {
              ...bot,
              permissionPolicy: 'workspace_auto',
              version: bot.version + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.put('host_migrations', { id: 'bot-default-policy-v1', appliedAt: Date.now() });
      });
    }
  }

  function active(botId: string) {
    const bot = get(botId);
    if (bot.archived) throw new HostError('BOT_ARCHIVED', { id: botId });
    return bot;
  }

  function getSession(botId: string, sessionId: string, requireActive = false) {
    const session = store.get<Session>('bot_sessions', sessionId);
    if (!session || session.botId !== botId) throw new HostError('CONVERSATION_NOT_FOUND', { id: sessionId });
    if (requireActive && session.archived) throw new HostError('CONVERSATION_ARCHIVED', { id: sessionId });
    return session;
  }

  function sessionMessages(botId: string, sessionId: string) {
    return queryAllSessionMessages<Message>(store, botId, sessionId);
  }

  function createSession(
    botId: string,
    title: string,
    purpose: Session['purpose'] = 'chat',
    purposeRef?: string,
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ) {
    active(botId);
    const now = Date.now();
    const ownerPrincipalId =
      typeof ownership?.ownerPrincipalId === 'string' && ownership.ownerPrincipalId.trim()
        ? ownership.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    const visibility: 'private' | 'shared' = ownership?.visibility === 'shared' ? 'shared' : 'private';
    return store.put<Session>('bot_sessions', {
      id: id(),
      version: 1,
      botId,
      title,
      purpose,
      purposeRef,
      ownerPrincipalId,
      visibility,
      archived: false,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      completedSeq: 0,
    });
  }

  const LEGACY_SYSTEM_SESSION_TITLES = new Set(['Scheduled conversation', 'Flow conversation']);

  function ensureSession(botId: string, purpose: 'schedule' | 'call', purposeRef: string, customTitle?: string) {
    return store.transaction(() => {
      active(botId);
      const preferredTitle = customTitle?.trim().slice(0, 120);
      const fallbackTitle = purpose === 'schedule' ? 'Schedule run' : 'Delegation';
      const existing = store
        .list<Session>('bot_sessions')
        .find((row) => row.botId === botId && row.purpose === purpose && row.purposeRef === purposeRef);
      if (existing) {
        const loaded = getSession(botId, existing.id, true);
        if (preferredTitle && LEGACY_SYSTEM_SESSION_TITLES.has(loaded.title) && loaded.title !== preferredTitle) {
          store.put<Session>('bot_sessions', {
            ...loaded,
            title: preferredTitle,
            version: loaded.version + 1,
            updatedAt: Date.now(),
          });
        }
        return loaded.id;
      }
      return createSession(botId, preferredTitle || fallbackTitle, purpose, purposeRef).id;
    });
  }

  function writeMessage(session: Session, role: Message['role'], body: string, fields: Partial<Message> = {}) {
    const completedSeq = fields.completedSeq ?? session.completedSeq;
    store.put<Session>('bot_sessions', {
      ...session,
      nextSeq: session.nextSeq + 1,
      completedSeq,
      updatedAt: Date.now(),
    });
    return store.put<Message>('messages', {
      ...fields,
      id: fields.id ?? id(),
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq,
      role,
      text: body,
      createdAt: Date.now(),
    });
  }

  function latestSessionReportedTokens(botId: string, sessionId: string): number | undefined {
    const compaction = latestCompaction(store, botId, sessionId);
    const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
    let recent: Run | undefined;
    if (db) {
      const row = db
        .prepare(
          `SELECT body FROM records
           WHERE scope = 'runs'
             AND json_extract(body, '$.request.executor.kind') = 'bot'
             AND json_extract(body, '$.request.executor.id') = ?
             AND json_extract(body, '$.request.target.sessionId') = ?
             AND json_extract(body, '$.status') = 'succeeded'
           ORDER BY COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC
           LIMIT 1`,
        )
        .get(botId, sessionId) as { body?: string } | undefined;
      if (row?.body) recent = JSON.parse(row.body) as Run;
    } else {
      recent = store
        .list<Run>('runs')
        .filter(
          (r) =>
            r.request.executor.kind === 'bot' &&
            r.request.executor.id === botId &&
            r.request.target.sessionId === sessionId &&
            r.status === 'succeeded',
        )
        .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
    }
    if (!recent) return undefined;
    // Ignore stale pre-compaction reported token counts until a newer turn completes after compaction.
    if (compaction && compaction.createdAt >= (recent.endedAt ?? recent.createdAt)) {
      return undefined;
    }
    return extractReportedContextTokens(recent.usage ?? (recent.result?.usage as Data | undefined));
  }

  function submit(input: Data, retry?: Run) {
    const botId = text(input.botId, 'botId', 200);
    const key = requestId(input);
    const rawAttachments = Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : (retry?.request.inputRefs ?? []);
    const contextRefs = retry
      ? sanitizeContextRefsInput(retry.request.input?.contextRefs)
      : sanitizeContextRefsInput(input.contextRefs);
    const rawText = retry ? optionalText(retry.request.input?.text, 'text') : optionalText(input.text, 'text');
    if (!rawText && !rawAttachments.length) throw new HostError('INVALID_FIELD', { field: 'text' });
    const messageText = rawText ?? (rawAttachments.length ? 'Please inspect the attached files.' : '');
    const requestedSession = optionalText(input.sessionId, 'sessionId', 200);
    const replyToMessageId = retry
      ? optionalText(retry.request.input?.replyToMessageId, 'replyToMessageId', 200)
      : optionalText(input.replyToMessageId, 'replyToMessageId', 200);
    const modelOverride = Object.hasOwn(input, 'modelOverride') ? selection(input.modelOverride) : undefined;
    const explicitOrigin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const callerPrincipalId =
      typeof explicitOrigin?.principalId === 'string' && explicitOrigin.principalId.trim()
        ? explicitOrigin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const requestedVisibility: 'private' | 'shared' = input.visibility === 'shared' ? 'shared' : 'private';
    const fingerprint = digest({
      requestedSession,
      messageText,
      retry: retry?.id,
      modelOverride,
      rawAttachments,
      replyToMessageId,
    });

    return store.transaction(() => {
      const previous = store.get<ConversationRequest>('conversation_requests', botId + ':' + key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return { sessionId: previous.sessionId, messageId: previous.messageId, runId: previous.runId };
      }
      active(botId);
      const session = requestedSession
        ? getSession(botId, requestedSession, true)
        : createSession(
            botId,
            optionalText(input.sessionTitle, 'sessionTitle', 120) ??
              heading(renderMentionDisplayText(messageText), 'New conversation'),
            'chat',
            undefined,
            { ownerPrincipalId: callerPrincipalId, visibility: requestedVisibility },
          );
      const oldMessageId = retry?.request.input?.messageId;
      if (
        retry &&
        (typeof oldMessageId !== 'string' ||
          !sessionMessages(botId, session.id).some((message) => message.id === oldMessageId && message.role === 'user'))
      ) {
        throw new HostError('MESSAGE_NOT_FOUND');
      }
      let replyPreview: string | undefined;
      if (replyToMessageId) {
        const target = sessionMessages(botId, session.id).find((msg) => msg.id === replyToMessageId);
        if (!target) throw new HostError('MESSAGE_NOT_FOUND');
        replyPreview = renderMentionDisplayText(target.text).replace(/\s+/g, ' ').trim().slice(0, 180);
      }
      const boundAttachments =
        rawAttachments.length && attachments ? attachments.bindToSession(botId, session.id, rawAttachments) : [];
      const messageId = typeof oldMessageId === 'string' ? oldMessageId : id();
      if (boundAttachments.length && attachments) {
        for (const att of boundAttachments) {
          attachments.updateMetadata(att.id, {
            messageId,
            origin: att.origin ?? 'upload',
          });
        }
      }
      const runOrigin: Data | undefined = retry
        ? { ...(explicitOrigin ?? {}), retryOf: retry.id, ...(modelOverride ? { switchOnce: true } : {}) }
        : explicitOrigin;
      const clientContext =
        !retry && explicitOrigin?.kind === 'remote_mobile' && Object.hasOwn(input, 'clientContext')
          ? normalizeMobileClientContext(input.clientContext)
          : null;
      const run = runs.start({
        requestId: 'conversation:' + botId + ':' + key,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(contextRefs.length ? { contextRefs } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyPreview } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        origin: runOrigin,
      });
      if (clientContext) {
        // Keep mobile context (especially precise GPS coordinates) strictly in memory for this run only.
        setEphemeralRunClientContext(run.id, clientContext);
      }
      if (!retry) {
        writeMessage(session, 'user', messageText, {
          id: messageId,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyPreview } : {}),
        });
      }
      const result = { sessionId: session.id, messageId, runId: run.id };
      store.put<ConversationRequest>('conversation_requests', { id: botId + ':' + key, fingerprint, ...result });
      return result;
    });
  }

  function submitChannelMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    sessionId?: string;
    silentByDefault?: boolean;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }) {
    const rawAttachments = Array.isArray(params.attachmentIds)
      ? params.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const rawText = optionalText(params.text, 'text');
    if (!rawText && !rawAttachments.length) throw new HostError('INVALID_FIELD', { field: 'text' });
    const messageText = rawText ?? 'Please inspect the attached files.';
    return store.transaction(() => {
      active(params.botId);
      const explicitSession = params.sessionId ? store.get<Session>('bot_sessions', params.sessionId) : undefined;
      const existing =
        explicitSession && explicitSession.botId === params.botId && !explicitSession.archived
          ? explicitSession
          : store
              .list<Session>('bot_sessions')
              .find(
                (row) =>
                  row.botId === params.botId &&
                  row.purpose === 'channel' &&
                  row.purposeRef === params.sessionKey &&
                  !row.archived,
              );
      const session =
        existing ?? createSession(params.botId, params.sessionTitle.slice(0, 120), 'channel', params.sessionKey);
      const key = `${params.botId}:${params.requestId}`;
      const fingerprint = digest({ sessionId: session.id, messageText, rawAttachments });
      const previous = store.get<ConversationRequest>('conversation_requests', key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return { sessionId: previous.sessionId, messageId: previous.messageId, runId: previous.runId };
      }
      const boundAttachments =
        rawAttachments.length && attachments ? attachments.bindToSession(params.botId, session.id, rawAttachments) : [];
      const messageId = id();
      if (boundAttachments.length && attachments) {
        for (const att of boundAttachments) {
          attachments.updateMetadata(att.id, {
            messageId,
            origin: att.origin ?? 'upload',
          });
        }
      }
      const run = runs.start({
        requestId: 'channel:' + params.botId + ':' + params.requestId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: params.botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(params.silentByDefault === true ? { silentByDefault: true } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        origin: params.origin,
      });
      writeMessage(session, 'user', messageText, {
        id: messageId,
        runId: run.id,
        ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      });
      const result = { sessionId: session.id, messageId, runId: run.id };
      store.put<ConversationRequest>('conversation_requests', { id: key, fingerprint, ...result });
      return result;
    });
  }

  function changeBot(input: Data, archived: boolean) {
    return store.transaction(() => {
      const row = get(text(input.id ?? input.botId, 'botId', 200));
      version(row, input.expectedVersion);
      return store.put<Bot>('bots', { ...row, archived, version: row.version + 1, updatedAt: Date.now() });
    });
  }

  function changeSession(input: Data, update: (row: Session) => Partial<Session>) {
    return store.transaction(() => {
      const row = getSession(text(input.botId, 'botId', 200), text(input.sessionId ?? input.id, 'sessionId', 200));
      version(row, input.expectedVersion);
      return store.put<Session>('bot_sessions', {
        ...row,
        ...update(row),
        version: row.version + 1,
        updatedAt: Date.now(),
      });
    });
  }

  function sourceIds(botId: string, sessionId: string) {
    return [sessionId, ...sessionMessages(botId, sessionId).map((message) => message.id)];
  }

  function ensureNoActiveRunForSession(sessionId: string) {
    const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
    if (db) {
      const row = db
        .prepare(
          `SELECT 1 AS busy FROM records
           WHERE scope = 'runs'
             AND json_extract(body, '$.request.target.sessionId') = ?
             AND json_extract(body, '$.status') NOT IN ('succeeded', 'partial', 'failed', 'cancelled', 'interrupted')
           LIMIT 1`,
        )
        .get(sessionId) as { busy?: number } | undefined;
      if (row?.busy) throw new HostError('CONVERSATION_BUSY');
      return;
    }
    const busy = store
      .list<Run>('runs')
      .some((run) => run.request.target.sessionId === sessionId && !terminal.has(run.status));
    if (busy) throw new HostError('CONVERSATION_BUSY');
  }

  const countUnreadForBot = (botId: string): number => {
    let unread = 0;
    for (const sess of store.list<Session>('bot_sessions')) {
      if (sess.botId !== botId || sess.archived || sess.purpose !== 'chat') continue;
      if (sess.lastAssistantMessageAt && (!sess.lastReadAt || sess.lastAssistantMessageAt > sess.lastReadAt)) {
        unread += 1;
      }
    }
    return unread;
  };

  const handlers: Handlers = {
    'bots.list': (input) => {
      const unreadByBot = new Map<string, number>();
      for (const sess of store.list<Session>('bot_sessions')) {
        if (sess.archived || sess.purpose !== 'chat') continue;
        if (sess.lastAssistantMessageAt && (!sess.lastReadAt || sess.lastAssistantMessageAt > sess.lastReadAt)) {
          unreadByBot.set(sess.botId, (unreadByBot.get(sess.botId) ?? 0) + 1);
        }
      }
      return store
        .list<Bot>('bots')
        .filter((row) => input.includeArchived === true || !row.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((row) => ({ ...row, unreadCount: unreadByBot.get(row.id) ?? 0 }));
    },
    'bots.get': (input) => {
      const bot = get(text(input.id ?? input.botId, 'botId', 200));
      return { ...bot, unreadCount: countUnreadForBot(bot.id) };
    },
    'bots.save': (input) => {
      let createdDefaultDir: string | undefined;
      let upgradedToTrustedBotId: string | undefined;
      try {
        const saved = store.transaction(() => {
          const botId = optionalText(input.id ?? input.botId, 'botId', 200);
          const previous = botId ? get(botId) : undefined;
          if (previous) version(previous, input.expectedVersion);
          const nextId = previous?.id ?? id();
          const now = Date.now();
          const summary = Object.hasOwn(input, 'summary')
            ? optionalText(input.summary, 'summary', 240)
            : previous?.summary;
          const rawAvatar = Object.hasOwn(input, 'avatar') ? normalizeBotAvatar(input.avatar) : previous?.avatar;
          const explicitColor = Object.hasOwn(input, 'avatarColor')
            ? normalizeAvatarColor(input.avatarColor)
            : previous?.avatarColor
              ? normalizeAvatarTone(previous.avatarColor)
              : undefined;
          // Keep structured `avatar.tone` and legacy `avatarColor` synchronized.
          const avatar =
            rawAvatar && explicitColor && !Object.hasOwn(input, 'avatar')
              ? ({ ...rawAvatar, tone: explicitColor } as EntityAvatarConfig)
              : rawAvatar;
          const avatarColor = avatar ? avatar.tone : explicitColor;
          let workspacePath = Object.hasOwn(input, 'workspacePath')
            ? normalizeWorkspacePath(input.workspacePath)
            : previous?.workspacePath;
          // Auto-provision `<dataRoot>/bots/<botId>` for newly created BOTs when no explicit workspace is given.
          if (!previous && !workspacePath && extras?.dataRoot) {
            const provisioned = ensureDefaultBotWorkspace(extras.dataRoot, nextId);
            workspacePath = provisioned.path;
            if (provisioned.created) createdDefaultDir = provisioned.path;
          }
          const explicitPolicy =
            Object.hasOwn(input, 'permissionPolicy') &&
            input.permissionPolicy !== undefined &&
            input.permissionPolicy !== '';
          const permissionPolicy = explicitPolicy
            ? normalizePermissionPolicy(input.permissionPolicy)
            : (previous?.permissionPolicy ?? 'workspace_auto');
          const permissionPolicyExplicit = explicitPolicy || previous?.permissionPolicyExplicit === true;
          const allowWebSearch = Object.hasOwn(input, 'allowWebSearch')
            ? input.allowWebSearch === true
            : (previous?.allowWebSearch ?? false);
          const allowShell = Object.hasOwn(input, 'allowShell')
            ? input.allowShell !== false
            : (previous?.allowShell ?? true);
          const browserProfile = Object.hasOwn(input, 'browserProfile')
            ? input.browserProfile === null || input.browserProfile === undefined
              ? undefined
              : normalizeBrowserProfileBinding(input.browserProfile)
            : previous?.browserProfile;
          const autoCompactThreshold = Object.hasOwn(input, 'autoCompactThreshold')
            ? normalizeAutoCompactThreshold(input.autoCompactThreshold)
            : previous?.autoCompactThreshold;
          const starterPrompts = Object.hasOwn(input, 'starterPrompts')
            ? normalizeStarterPrompts(input.starterPrompts)
            : previous?.starterPrompts;
          const dedicatedPrincipalId = Object.hasOwn(input, 'dedicatedPrincipalId')
            ? optionalText(input.dedicatedPrincipalId, 'dedicatedPrincipalId', 128)
            : previous?.dedicatedPrincipalId;
          const groupId = Object.hasOwn(input, 'groupId')
            ? optionalText(input.groupId, 'groupId', 200)
            : previous?.groupId;
          if (previous && previous.permissionPolicy !== 'trusted' && permissionPolicy === 'trusted') {
            upgradedToTrustedBotId = nextId;
          }
          return store.put<Bot>('bots', {
            id: nextId,
            version: (previous?.version ?? 0) + 1,
            name: text(input.name, 'name', 120),
            role: text(input.role ?? input.instructions, 'role'),
            ...(summary !== undefined ? { summary } : {}),
            ...(avatarColor !== undefined ? { avatarColor } : {}),
            ...(avatar !== undefined ? { avatar } : {}),
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            permissionPolicy,
            ...(permissionPolicyExplicit ? { permissionPolicyExplicit: true } : {}),
            ...(allowWebSearch ? { allowWebSearch: true } : {}),
            allowShell,
            ...(browserProfile !== undefined ? { browserProfile } : {}),
            ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
            ...(starterPrompts !== undefined ? { starterPrompts } : {}),
            ...(dedicatedPrincipalId !== undefined ? { dedicatedPrincipalId } : {}),
            ...(groupId !== undefined ? { groupId } : {}),
            selection: Object.hasOwn(input, 'selection') ? selection(input.selection) : previous?.selection,
            archived: previous?.archived ?? false,
            historyEpoch: previous?.historyEpoch ?? 0,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          });
        });
        if (upgradedToTrustedBotId) {
          runs.settleBotApprovalsOnTrustedUpgrade?.(upgradedToTrustedBotId);
        }
        return saved;
      } catch (error) {
        if (createdDefaultDir) rollbackCreatedBotWorkspace(createdDefaultDir);
        throw error;
      }
    },
    'bots.setAllowWebSearch': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const allowWebSearch = input.allowWebSearch === true;
        const next: Bot = {
          ...bot,
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        if (allowWebSearch) next.allowWebSearch = true;
        else delete next.allowWebSearch;
        return store.put<Bot>('bots', next);
      }),
    'bots.setAllowShell': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const allowShell = bool(input.allowShell, 'allowShell');
        const next: Bot = {
          ...bot,
          allowShell,
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        return store.put<Bot>('bots', next);
      }),
    'bots.setNotificationLevel': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const rawLevel = input.level ?? input.notificationLevel;
        const notificationLevel =
          rawLevel === 'all' || rawLevel === 'needs_me' || rawLevel === 'muted'
            ? rawLevel
            : rawLevel === null || rawLevel === '' || rawLevel === 'inherit'
              ? undefined
              : (() => {
                  throw new HostError('INVALID_FIELD', { field: 'notificationLevel' });
                })();
        const next: Bot = {
          ...bot,
          ...(notificationLevel ? { notificationLevel } : { notificationLevel: undefined }),
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        if (!notificationLevel) delete next.notificationLevel;
        return store.put<Bot>('bots', next);
      }),
    'bots.ensureDefaultWorkspace': (input) => {
      if (!extras?.dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
      const dataRoot = extras.dataRoot;
      let createdDefaultDir: string | undefined;
      try {
        return store.transaction(() => {
          const bot = active(text(input.id ?? input.botId, 'botId', 200));
          if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
          const needsProvision = input.resetToDefault === true || !bot.workspacePath || !existsSync(bot.workspacePath);
          if (!needsProvision) return bot;
          const provisioned = ensureDefaultBotWorkspace(dataRoot, bot.id);
          if (provisioned.created) createdDefaultDir = provisioned.path;
          if (bot.workspacePath === provisioned.path) return bot;
          return store.put<Bot>('bots', {
            ...bot,
            workspacePath: provisioned.path,
            version: bot.version + 1,
            updatedAt: Date.now(),
          });
        });
      } catch (error) {
        if (createdDefaultDir) rollbackCreatedBotWorkspace(createdDefaultDir);
        throw error;
      }
    },
    'bots.archive': (input) => changeBot(input, true),
    'bots.restore': (input) => changeBot(input, false),
    'bots.deletePreview': (input) => {
      const botId = text(input.id ?? input.botId, 'botId', 200);
      const bot = get(botId);
      const sessionCount = store.list<Session>('bot_sessions').filter((s) => s.botId === botId).length;
      const messageCount = store.list<Message>('messages').filter((m) => m.botId === botId).length;
      const activeRunCount = store
        .list<Run>('runs')
        .filter(
          (run) =>
            run.request.executor.kind === 'bot' && run.request.executor.id === botId && !terminal.has(run.status),
        ).length;
      const isScheduleForBot = (s: { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string }) => {
        if (s.mode === 'bot') return s.targetId === botId;
        if (s.mode === 'flow') return false;
        return s.owner?.kind === 'bot' && s.owner?.id === botId;
      };
      const scheduleCount = store
        .list<Item & { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string; deleted?: boolean }>(
          'schedules',
        )
        .filter((s) => !s.deleted && isScheduleForBot(s)).length;
      const groupChatCount = store
        .list<Item & { memberBotIds?: string[] }>('group_chats')
        .filter((gc) => Array.isArray(gc.memberBotIds) && gc.memberBotIds.includes(botId)).length;
      const hasDefaultWorkspace = Boolean(
        extras?.dataRoot && bot.workspacePath && isDefaultBotWorkspace(extras.dataRoot, bot.id, bot.workspacePath),
      );
      const isExternalWorkspace = Boolean(bot.workspacePath && !hasDefaultWorkspace);
      return {
        botId: bot.id,
        name: bot.name,
        archived: bot.archived,
        sessionCount,
        messageCount,
        activeRunCount,
        scheduleCount,
        groupChatCount,
        hasDefaultWorkspace,
        isExternalWorkspace,
      };
    },
    'bots.delete': (input) => {
      const botId = text(input.id ?? input.botId, 'botId', 200);
      const wantDeleteDefaultWorkspace = input.deleteDefaultWorkspace === true;
      let removedBot: Bot | undefined;
      const removedScheduleIds = new Set<string>();
      const removedSessionIds = new Set<string>();
      store.transaction(() => {
        const row = get(botId);
        if (input.expectedVersion !== undefined) version(row, input.expectedVersion);
        const busy = store
          .list<Run>('runs')
          .some(
            (run) =>
              run.request.executor.kind === 'bot' && run.request.executor.id === botId && !terminal.has(run.status),
          );
        if (busy) throw new HostError('BOT_BUSY', { id: botId });

        for (const msg of store.list<Message>('messages')) {
          if (msg.botId === botId) store.remove('messages', msg.id);
        }
        for (const sess of store.list<Session>('bot_sessions')) {
          if (sess.botId === botId) {
            removedSessionIds.add(sess.id);
            resetCompactionGuard(store, sess.id);
            store.remove('bot_sessions', sess.id);
          }
        }
        for (const table of [
          'memories',
          'memory_candidates',
          'memory_revisions',
          'memory_reviews',
          'memory_change_log',
          'memory_session_snapshots',
          'memory_curation_batches',
          'memory_readd_guards',
          'follow_ups',
          'session_compactions',
          'turn_change_sets',
          'control_actions',
          'proactive_audit_logs',
          'pending_briefings',
          'proactive_feedback_stats',
          'bot_event_waits',
          'workspace_watchers',
        ] as const) {
          for (const rec of store.list<Item & { botId?: string }>(table)) {
            if (rec.botId === botId) store.remove(table, rec.id);
          }
        }
        for (const keyedTable of [
          'memory_epochs',
          'memory_review_settings',
          'memory_review_cursors',
          'memory_curation_state',
          'follow_up_settings',
          'proactive_configs',
        ] as const) {
          if (store.get(keyedTable, botId)) store.remove(keyedTable, botId);
        }
        extras?.onBotDeleted?.(botId);
        for (const sched of store.list<
          Item & {
            version?: number;
            owner?: { kind?: string; id?: string };
            createdBy?: { kind?: string; id?: string };
            mode?: string;
            targetId?: string;
            updatedAt?: number;
          }
        >('schedules')) {
          const targetsBot =
            sched.mode === 'bot'
              ? sched.targetId === botId
              : sched.mode !== 'flow' && sched.owner?.kind === 'bot' && sched.owner?.id === botId;
          if (targetsBot) {
            removedScheduleIds.add(sched.id);
            store.remove('schedules', sched.id);
          } else if (
            sched.mode === 'flow' &&
            sched.owner?.kind === 'bot' &&
            sched.owner?.id === botId &&
            typeof sched.targetId === 'string' &&
            sched.targetId
          ) {
            // Normalize legacy BOT-owned Flow schedules onto their Flow target instead of deleting them.
            store.put('schedules', {
              ...sched,
              owner: { kind: 'flow', id: sched.targetId },
              createdBy: sched.createdBy ?? { kind: 'bot', id: botId },
              version: (sched.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        if (removedScheduleIds.size > 0) {
          for (const occ of store.list<Item & { scheduleId?: string }>('schedule_occurrences')) {
            if (occ.scheduleId && removedScheduleIds.has(occ.scheduleId)) {
              store.remove('schedule_occurrences', occ.id);
            }
          }
        }
        if (removedSessionIds.size > 0 || removedScheduleIds.size > 0) {
          for (const openItem of store.list<Item>('schedule_open_items')) {
            const [sessPart, schedPart] = openItem.id.split(':');
            if ((sessPart && removedSessionIds.has(sessPart)) || (schedPart && removedScheduleIds.has(schedPart))) {
              store.remove('schedule_open_items', openItem.id);
            }
          }
        }
        for (const table of ['capability_refs', 'mcp_server_optouts', 'grants', 'approval_rules'] as const) {
          for (const rec of store.list<Item & { executor?: { kind?: string; id?: string } }>(table)) {
            if (rec.executor?.kind === 'bot' && rec.executor?.id === botId) {
              store.remove(table, rec.id);
            }
          }
        }
        for (const att of store.list<Item & { botId?: string; owner?: { kind?: string; id?: string } }>(
          'attachments',
        )) {
          if (att.botId === botId || (att.owner?.kind === 'bot' && att.owner?.id === botId)) {
            store.remove('attachments', att.id);
          }
        }
        for (const task of store.list<Item & { parentBotId?: string; targetBotId?: string }>('async_bot_tasks')) {
          if (task.parentBotId === botId || task.targetBotId === botId) {
            store.remove('async_bot_tasks', task.id);
          }
        }
        for (const hook of store.list<Item & { target?: { kind?: string; id?: string } }>('inbound_webhooks')) {
          if (hook.target?.kind === 'bot' && hook.target?.id === botId) {
            store.remove('inbound_webhooks', hook.id);
          }
        }
        for (const pref of store.list<
          Item & {
            pins?: Array<{ kind?: string; id?: string }>;
            itemOrder?: Array<{ kind?: string; id?: string }>;
            version?: number;
          }
        >('sidebar_prefs')) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'bot' && p.id === botId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'bot' && p.id === botId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put('sidebar_prefs', {
              ...pref,
              ...(nextPins ? { pins: nextPins } : {}),
              ...(nextOrder ? { itemOrder: nextOrder } : {}),
              version: (pref.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        const desktopSettings = store.get<
          Item & { sidebarPins?: Array<{ kind?: string; id?: string }>; version?: number }
        >('settings', 'desktop');
        if (desktopSettings && Array.isArray(desktopSettings.sidebarPins)) {
          const nextPins = desktopSettings.sidebarPins.filter((p) => !(p.kind === 'bot' && p.id === botId));
          if (nextPins.length !== desktopSettings.sidebarPins.length) {
            store.put('settings', {
              ...desktopSettings,
              sidebarPins: nextPins,
              version: (desktopSettings.version ?? 0) + 1,
            });
          }
        }
        // Detach deleted BOT from any group chats and reassign leadBotId if needed.
        for (const gc of store.list<
          Item & {
            memberBotIds?: string[];
            leadBotId?: string;
            archived?: boolean;
            version?: number;
          }
        >('group_chats')) {
          if (!Array.isArray(gc.memberBotIds) || !gc.memberBotIds.includes(botId)) continue;
          const remaining = gc.memberBotIds.filter((idVal) => idVal !== botId);
          const nextLead = gc.leadBotId === botId ? (remaining[0] ?? '') : gc.leadBotId;
          store.put('group_chats', {
            ...gc,
            memberBotIds: remaining,
            leadBotId: nextLead,
            archived: remaining.length === 0 ? true : gc.archived,
            version: (gc.version ?? 0) + 1,
            updatedAt: Date.now(),
          });
        }
        store.remove('bots', botId);
        removedBot = row;
      });

      for (const schedId of removedScheduleIds) {
        extras?.onScheduleChanged?.(schedId);
      }

      let deletedDefaultWorkspace = false;
      if (
        wantDeleteDefaultWorkspace &&
        removedBot?.workspacePath &&
        extras?.dataRoot &&
        isDefaultBotWorkspace(extras.dataRoot, botId, removedBot.workspacePath)
      ) {
        rollbackCreatedBotWorkspace(removedBot.workspacePath);
        deletedDefaultWorkspace = true;
      }
      return { deleted: true, id: botId, deletedDefaultWorkspace };
    },
    'conversations.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      get(botId);
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId =
        typeof origin?.principalId === 'string' && origin.principalId.trim()
          ? origin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const rows = queryBotSessions<Session>(store, botId, input.includeArchived === true);
      const botRuns = queryRunsForBot(store, botId);
      const runsBySession = new Map<string, Run[]>();
      for (const run of botRuns) {
        const sid = run.request.target.sessionId;
        if (!sid) continue;
        const list = runsBySession.get(sid);
        if (list) list.push(run);
        else runsBySession.set(sid, [run]);
      }
      const pendingAttentionByRun = new Map<string, number>();
      for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(
        store,
      )) {
        if (typeof att.runId !== 'string') continue;
        pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
      }

      return rows
        .map((row) => {
          const sRuns = runsBySession.get(row.id) ?? [];
          sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
          const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
          const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
          const isRunning = activeRuns.length > 0;
          let pendingAttentionCount = 0;
          for (const r of activeRuns) {
            const mapped = pendingAttentionByRun.get(r.id) ?? 0;
            const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
            pendingAttentionCount += Math.max(mapped, waitingFallback);
          }
          const latestRun = sRuns[0];
          const principalLastReadAt =
            callerPrincipalId === OWNER_PRINCIPAL_ID
              ? Math.max(row.lastReadAt ?? 0, row.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
              : (row.readByPrincipal?.[callerPrincipalId] ?? 0);
          const hasRecentError =
            Boolean(latestRun && latestRun.status === 'failed') &&
            (latestRun?.endedAt ?? latestRun?.createdAt ?? 0) > principalLastReadAt;
          const unreadDone =
            !isRunning &&
            typeof row.lastAssistantMessageAt === 'number' &&
            row.lastAssistantMessageAt > principalLastReadAt;
          const state = resolveConversationRuntimeState({
            pendingAttentionCount,
            hasRecentError,
            isRunning,
            unreadDone,
          });
          const runtimeSummary: ConversationRuntimeSummary = {
            state,
            queuedCount,
            pendingAttentionCount,
            unreadDone,
            ...(row.planMode ? { planMode: true } : {}),
            ...(row.pinned ? { pinned: true } : {}),
            ...(hasRecentError && latestRun?.error ? { lastError: latestRun.error } : {}),
          };
          return { ...row, runtimeSummary };
        })
        .sort((a, b) => {
          const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
          if (pinDiff !== 0) return pinDiff;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
    },
    'conversations.page': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      getSession(botId, sessionId);
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 200);
      const beforeSeq =
        input.beforeSeq === undefined ? Infinity : integer(input.beforeSeq, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER);
      return querySessionMessagesPage<Message>(store, botId, sessionId, beforeSeq, limit);
    },
    'conversations.create': (input) => {
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const ownerPrincipalId =
        typeof origin?.principalId === 'string' && origin.principalId.trim()
          ? origin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const visibility: 'private' | 'shared' = input.visibility === 'shared' ? 'shared' : 'private';
      return createSession(
        text(input.botId, 'botId', 200),
        optionalText(input.title, 'title', 120) ?? 'New conversation',
        'chat',
        undefined,
        { ownerPrincipalId, visibility },
      );
    },
    'conversations.rename': (input) => changeSession(input, () => ({ title: text(input.title, 'title', 120) })),
    'conversations.setPinned': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        if (typeof input.pinned !== 'boolean') {
          throw new HostError('INVALID_FIELD', { field: 'pinned', reason: 'Expected boolean.' });
        }
        const session = getSession(botId, sessionId);
        return store.put<Session>('bot_sessions', {
          ...session,
          pinned: input.pinned,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      }),
    'conversations.markRead': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const origin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const callerPrincipalId =
          typeof origin?.principalId === 'string' && origin.principalId.trim()
            ? origin.principalId.trim()
            : OWNER_PRINCIPAL_ID;
        const session = getSession(botId, sessionId);
        const now = Date.now();
        const watermark = Math.max(now, session.lastAssistantMessageAt ?? 0);
        const readByPrincipal = {
          ...(session.readByPrincipal ?? {}),
          [callerPrincipalId]: watermark,
        };
        return store.put<Session>('bot_sessions', {
          ...session,
          ...(callerPrincipalId === OWNER_PRINCIPAL_ID ? { lastReadAt: watermark } : {}),
          readByPrincipal,
        });
      }),
    'conversations.archive': (input) => changeSession(input, () => ({ archived: true, pinned: false })),
    'conversations.restore': (input) =>
      changeSession(input, (row) => {
        active(row.botId);
        return { archived: false };
      }),
    'conversations.search': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const query = text(input.query, 'query', 200);
      get(botId);
      const scope = new Map(
        store
          .list<Session>('bot_sessions')
          .filter((row) => row.botId === botId && (input.includeArchived === true || !row.archived))
          .map((row) => [row.id, row]),
      );
      const titles = lookupText<Session>(store, 'bot_sessions', botId, query, 'title')
        .filter((row) => scope.has(row.id))
        .map((session) => ({ session }));
      const messages = lookupText<Message>(store, 'messages', botId, query, 'text')
        .filter((row) => scope.has(row.sessionId) && row.botId === botId)
        .map((message) => ({ session: scope.get(message.sessionId), message }));
      return [...titles, ...messages].slice(0, 100);
    },
    'conversations.deletePreview': (input) => {
      const row = getSession(text(input.botId, 'botId', 200), text(input.sessionId, 'sessionId', 200));
      const sources = new Set(sourceIds(row.botId, row.id));
      const memories = store
        .list('memories')
        .filter(
          (item) =>
            item.botId === row.botId &&
            Array.isArray(item.sourceRefs) &&
            item.sourceRefs.some((ref) => sources.has(ref)),
        );
      const schedules = store.list('schedules').filter((item) => item.sessionId === row.id);
      return {
        sessionId: row.id,
        version: row.version,
        messages: sources.size - 1,
        memoryIds: memories.map((item) => item.id),
        scheduleIds: schedules.map((item) => item.id),
      };
    },
    'conversations.delete': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const row = getSession(botId, text(input.sessionId, 'sessionId', 200));
        version(row, input.expectedVersion);
        if (input.confirmed !== true) throw new HostError('CONFIRM_REQUIRED');
        const relatedRuns = store.list<Run>('runs').filter((run) => run.request.target.sessionId === row.id);
        if (relatedRuns.some((run) => !terminal.has(run.status))) throw new HostError('CONVERSATION_BUSY');
        const ids = sourceIds(botId, row.id);
        invalidateSources(botId, ids);
        invalidateCompactions(store, botId, ids);
        attachments?.removeSessionAttachments(botId, row.id);
        extras?.turnChanges?.removeForSession(botId, row.id);
        for (const message of sessionMessages(botId, row.id)) store.remove('messages', message.id);
        for (const run of relatedRuns) {
          store.put<Run>('runs', {
            ...run,
            request: { ...run.request, input: undefined, inputRefs: undefined },
            text: '',
            reasoning: undefined,
            steps: undefined,
            result: undefined,
          });
          (store as Store & { redactRunEvents?(runId: string): void }).redactRunEvents?.(run.id);
        }
        for (const item of store.list('schedule_open_items')) {
          if (item.sessionId === row.id || item.id.startsWith(row.id + ':'))
            store.remove('schedule_open_items', item.id);
        }
        removeSessionMemorySnapshots(store, row.id);
        resetCompactionGuard(store, row.id);
        const bot = get(botId);
        store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1 });
        store.remove('bot_sessions', row.id);
        return { sessionId: row.id };
      }),
    'conversations.setPlanMode': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        if (typeof input.enabled !== 'boolean') {
          throw new HostError('INVALID_FIELD', { field: 'enabled', reason: 'Expected boolean.' });
        }
        active(botId);
        const session = getSession(botId, sessionId, true);
        return store.put<Session>('bot_sessions', {
          ...session,
          planMode: input.enabled,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      }),
    'conversations.deleteMessage': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const messageId = text(input.messageId, 'messageId', 200);
        active(botId);
        getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const target = store.get<Message>('messages', messageId);
        if (!target || target.botId !== botId || target.sessionId !== sessionId)
          throw new HostError('MESSAGE_NOT_FOUND');
        invalidateSources(botId, [messageId]);
        invalidateCompactions(store, botId, [messageId]);
        store.remove('messages', messageId);
        const bot = get(botId);
        store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });
        return { messageId };
      }),
    'conversations.editAndResend': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const messageId = text(input.messageId, 'messageId', 200);
        const nextText = text(input.text, 'text');
        const key = requestId(input);
        active(botId);
        const session = getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const messages = sessionMessages(botId, sessionId);
        const targetUser = messages.find((msg) => msg.id === messageId && msg.role === 'user');
        if (!targetUser) throw new HostError('MESSAGE_NOT_FOUND');

        // Remove all messages generated after this user message (supports editing both the latest
        // and earlier historical user turns cleanly, truncating downstream turns & invalidating memories).
        const toRemove = messages.filter((msg) => msg.seq > targetUser.seq);
        const invalidated = [messageId, ...toRemove.map((msg) => msg.id)];
        invalidateSources(botId, invalidated);
        invalidateCompactions(store, botId, invalidated);
        for (const msg of toRemove) store.remove('messages', msg.id);

        const attachmentIds = Array.isArray(input.attachmentIds)
          ? input.attachmentIds.filter((item): item is string => typeof item === 'string')
          : (targetUser.attachments?.map((a) => a.id) ?? []);
        const boundAttachments =
          attachmentIds.length && attachments
            ? attachments.bindToSession(botId, sessionId, attachmentIds)
            : (targetUser.attachments ?? []);

        const editOrigin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const run = runs.start({
          requestId: 'conversation:edit:' + botId + ':' + key,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botId },
          target: { sessionId },
          input: {
            text: nextText,
            messageId,
            ...(targetUser.replyToMessageId
              ? { replyToMessageId: targetUser.replyToMessageId, replyPreview: targetUser.replyPreview }
              : {}),
          },
          ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
          origin: { ...(editOrigin ?? {}), editedMessageId: messageId },
        });
        store.put<Message>('messages', {
          ...targetUser,
          text: nextText,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
        });
        store.put<Session>('bot_sessions', { ...session, updatedAt: Date.now() });
        const bot = get(botId);
        store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });
        return { sessionId, messageId, runId: run.id, truncatedCount: toRemove.length };
      }),
    'conversations.context': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = get(botId);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const messages = sessionId ? (getSession(botId, sessionId), sessionMessages(botId, sessionId)) : [];
      const remembered = memory(botId);
      return inspectSessionContext(store, {
        botId,
        sessionId,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: bot.selection,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: sessionId ? latestSessionReportedTokens(botId, sessionId) : undefined,
      });
    },
    'conversations.compact': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const instructions = optionalText(input.instructions, 'instructions', 500);
      const existingCompact = inFlightCompactions.get(sessionId);
      if (existingCompact) {
        await existingCompact.catch(() => {});
      }

      const work = (async () => {
        const botSnapshot = active(botId);
        getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const snapshotMessages = sessionMessages(botId, sessionId);
        const latestBefore = latestCompaction(store, botId, sessionId);
        const uncompactedBefore = latestBefore
          ? snapshotMessages.filter((m) => m.seq > latestBefore.coveredUntilSeq)
          : snapshotMessages;
        const eligibleBefore = selectEligibleCompactionMessages(uncompactedBefore, 0);
        if (eligibleBefore.length < 2) throw new HostError('NOTHING_TO_COMPACT');
        const beforeHistoryEpoch = botSnapshot.historyEpoch;
        const beforeCompactionId = latestBefore?.id;
        const targetMaxSeq = eligibleBefore[eligibleBefore.length - 1]!.seq;
        const eligibleIds = eligibleBefore.map((m) => m.id);

        let summaryOverride: string | undefined;
        const summarizer = extras?.getCompactionSummarizer?.();
        if (summarizer) {
          try {
            summaryOverride = await summarizer({
              botId: botSnapshot.id,
              botName: botSnapshot.name,
              selection: botSnapshot.selection,
              messages: eligibleBefore,
              instructions,
            });
          } catch {
            summaryOverride = undefined;
          }
        }

        return store.transaction(() => {
          const bot = active(botId);
          const session = getSession(botId, sessionId, true);
          ensureNoActiveRunForSession(sessionId);
          const messages = sessionMessages(botId, sessionId);
          const latest = latestCompaction(store, botId, sessionId);
          const liveIds = new Set(messages.map((m) => m.id));
          if (
            bot.historyEpoch !== beforeHistoryEpoch ||
            latest?.id !== beforeCompactionId ||
            eligibleIds.some((idVal) => !liveIds.has(idVal))
          ) {
            throw new HostError('CONVERSATION_BUSY');
          }
          // Restrict compaction strictly to the exact messages summarized before `await summarizer()`
          // so any concurrent turn that arrived after targetMaxSeq is never silently swallowed.
          const uncompacted = messages.filter(
            (m) => (!latest || m.seq > latest.coveredUntilSeq) && m.seq <= targetMaxSeq,
          );
          const remembered = memory(botId);
          const before = inspectSessionContext(store, {
            botId,
            sessionId,
            botName: bot.name,
            botRole: bot.role,
            workspacePath: bot.workspacePath,
            selection: bot.selection,
            memories: remembered.essentialItems ?? remembered.items,
            messages,
            lastReportedContextTokens: latestSessionReportedTokens(botId, sessionId),
          });
          const compaction = persistCompaction(store, {
            botId,
            sessionId,
            messages: uncompacted,
            beforeTokens: before.usedTokens,
            instructions,
            summaryOverride,
          });
          writeMessage(session, 'system', compaction.summary, {
            kind: 'compaction',
            compaction: {
              beforeTokens: compaction.beforeTokens,
              afterTokens: compaction.afterTokens,
              coveredUntilSeq: compaction.coveredUntilSeq,
            },
          });
          store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });
          resetCompactionGuard(store, sessionId);
          return compaction;
        });
      })();

      const settledMarker = work.then(
        () => {},
        () => {},
      );
      inFlightCompactions.set(sessionId, settledMarker);
      try {
        return await work;
      } finally {
        if (inFlightCompactions.get(sessionId) === settledMarker) {
          inFlightCompactions.delete(sessionId);
        }
      }
    },
    'conversations.fork': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sourceSessionId = text(input.sessionId, 'sessionId', 200);
        const fromMessageId = text(input.fromMessageId, 'fromMessageId', 200);
        active(botId);
        const source = getSession(botId, sourceSessionId);
        const messages = sessionMessages(botId, sourceSessionId);
        const target = messages.find((msg) => msg.id === fromMessageId);
        if (!target) throw new HostError('MESSAGE_NOT_FOUND');

        const title =
          optionalText(input.title, 'title', 120) ?? heading(`${source.title} (Fork)`, 'Forked conversation');
        const now = Date.now();
        const slice = messages.filter((msg) => msg.seq <= target.seq);
        const forkedId = id();
        const idMap = new Map<string, string>();
        const seqMap = new Map<number, number>();
        let completedSeq = 0;
        let nextSeq = 1;

        for (const msg of slice) {
          const clonedId = id();
          idMap.set(msg.id, clonedId);
          seqMap.set(msg.seq, nextSeq);
          const mappedReplyTo = msg.replyToMessageId ? idMap.get(msg.replyToMessageId) : undefined;
          const mappedUserMsg = msg.userMessageId ? idMap.get(msg.userMessageId) : undefined;
          const nextCompleted = msg.completedSeq !== undefined ? ++completedSeq : undefined;
          store.put<Message>('messages', {
            id: clonedId,
            botId,
            sessionId: forkedId,
            seq: nextSeq,
            role: msg.role,
            text: msg.text,
            createdAt: msg.createdAt,
            ...(nextCompleted !== undefined ? { completedSeq: nextCompleted } : {}),
            ...(mappedUserMsg ? { userMessageId: mappedUserMsg } : {}),
            ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
            ...(mappedReplyTo ? { replyToMessageId: mappedReplyTo, replyPreview: msg.replyPreview } : {}),
            ...(msg.uiBlocks?.length ? { uiBlocks: msg.uiBlocks } : {}),
            ...(msg.kind ? { kind: msg.kind } : {}),
            ...(msg.compaction
              ? {
                  compaction: {
                    ...msg.compaction,
                    coveredUntilSeq: seqMap.get(msg.compaction.coveredUntilSeq) ?? nextSeq - 1,
                  },
                }
              : {}),
          });
          nextSeq++;
        }

        const priorCompaction = latestCompaction(store, botId, sourceSessionId);
        if (priorCompaction && priorCompaction.coveredUntilSeq <= target.seq) {
          const mappedBoundary = seqMap.get(priorCompaction.coveredUntilSeq) ?? 0;
          if (mappedBoundary > 0) {
            store.put('session_compactions', {
              ...priorCompaction,
              id: id(),
              sessionId: forkedId,
              coveredUntilSeq: mappedBoundary,
              sourceIds: [
                forkedId,
                ...priorCompaction.sourceIds.map((ref) => idMap.get(ref)).filter((v): v is string => !!v),
              ],
              createdAt: now,
            });
          }
        }

        const forkOrigin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const forkOwner =
          typeof forkOrigin?.principalId === 'string' && forkOrigin.principalId.trim()
            ? forkOrigin.principalId.trim()
            : OWNER_PRINCIPAL_ID;
        return store.put<Session>('bot_sessions', {
          id: forkedId,
          version: 1,
          botId,
          title,
          purpose: 'chat',
          ownerPrincipalId: forkOwner,
          visibility: 'private',
          forkedFromSessionId: sourceSessionId,
          forkedFromMessageId: fromMessageId,
          archived: false,
          createdAt: now,
          updatedAt: now,
          nextSeq,
          completedSeq,
        });
      }),
    'conversations.exportMarkdown': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const includeSteps = input.includeSteps === true;
      const bot = get(botId);
      const session = getSession(botId, sessionId);
      const messages = sessionMessages(botId, sessionId);
      const lines: string[] = [
        `# ${session.title}`,
        '',
        `- **BOT**: ${bot.name}`,
        `- **Exported**: ${new Date().toISOString()}`,
        ...(session.forkedFromSessionId ? [`- **Forked from session**: \`${session.forkedFromSessionId}\``] : []),
        '',
        '---',
        '',
      ];
      for (const msg of messages) {
        if (msg.kind === 'compaction') {
          lines.push(
            `> *Context compacted (${msg.compaction?.beforeTokens ?? 0} → ${msg.compaction?.afterTokens ?? 0} tokens)*`,
            '',
          );
          continue;
        }
        const speaker = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? bot.name : 'System';
        lines.push(`## ${speaker} (${new Date(msg.createdAt).toLocaleString()})`, '');
        if (msg.attachments?.length) {
          lines.push(`*Attachments*: ${msg.attachments.map((a) => `\`${a.name}\``).join(', ')}`, '');
        }
        if (includeSteps && msg.runId) {
          const run = runs.get(msg.runId);
          if (run?.reasoning) {
            lines.push('<details><summary>Reasoning</summary>', '', run.reasoning, '', '</details>', '');
          }
          if (run?.steps?.length) {
            lines.push('**Steps**:', ...run.steps.map((s) => `- [${s.status}] ${s.label}`), '');
          }
        }
        lines.push(renderMentionDisplayText(msg.text), '');
      }
      const slug =
        session.title
          .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 48) || 'conversation';
      return {
        fileName: `${slug}.md`,
        markdown: lines.join('\n'),
      };
    },
    'conversations.send': (input) => submit(input),
    'conversations.rewindPreview': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const targetMessageId = text(input.targetMessageId ?? input.messageId, 'targetMessageId', 200);
      active(botId);
      getSession(botId, sessionId, true);
      ensureNoActiveRunForSession(sessionId);
      const messages = sessionMessages(botId, sessionId);
      const target = messages.find((msg) => msg.id === targetMessageId);
      if (!target) throw new HostError('MESSAGE_NOT_FOUND');
      if (target.role !== 'user') throw new HostError('REWIND_TARGET_MUST_BE_USER_MESSAGE');

      const toRemove = messages.filter((msg) => msg.seq >= target.seq);
      const removedIds = toRemove.map((msg) => msg.id);
      const removedSet = new Set(removedIds);
      const filePreview = extras?.turnChanges
        ? extras.turnChanges.previewRewindFiles(botId, sessionId, removedSet)
        : { affectedChangeSets: [], filesToRevert: [], hasConflicts: false };
      const memoryPreview = extras?.previewMemoryRemoval
        ? extras.previewMemoryRemoval(botId, removedIds)
        : { memoryIds: [], candidateIds: [] };

      return {
        botId,
        sessionId,
        targetMessageId: target.id,
        targetMessageSeq: target.seq,
        targetMessageText: target.text,
        removedMessageCount: toRemove.length,
        removedUserTurns: toRemove.filter((msg) => msg.role === 'user').length,
        affectedChangeSets: filePreview.affectedChangeSets,
        filesToRevert: filePreview.filesToRevert,
        hasConflicts: filePreview.hasConflicts,
        affectedMemoryIds: memoryPreview.memoryIds,
        affectedCandidateIds: memoryPreview.candidateIds,
      } satisfies RewindPreview;
    },
    'conversations.rewindCommit': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const targetMessageId = text(input.targetMessageId ?? input.messageId, 'targetMessageId', 200);
      const restoreFiles = input.restoreFiles !== false;
      active(botId);
      getSession(botId, sessionId, true);
      ensureNoActiveRunForSession(sessionId);

      const initialMessages = sessionMessages(botId, sessionId);
      const target = initialMessages.find((msg) => msg.id === targetMessageId);
      if (!target) throw new HostError('MESSAGE_NOT_FOUND');
      if (target.role !== 'user') throw new HostError('REWIND_TARGET_MUST_BE_USER_MESSAGE');
      const toRemove = initialMessages.filter((msg) => msg.seq >= target.seq);
      const removedIds = toRemove.map((msg) => msg.id);
      const removedSet = new Set(removedIds);

      // Revert workspace files first (outside SQLite transaction) with pre-rollback safety snapshot.
      const fileOutcome =
        restoreFiles && extras?.turnChanges
          ? extras.turnChanges.revertForRewind(botId, sessionId, removedSet)
          : { revertedChangeSetCount: 0, revertedFileCount: 0, preRollbackSnapshotId: undefined };

      return store.transaction(() => {
        ensureNoActiveRunForSession(sessionId);
        const session = getSession(botId, sessionId, true);
        const currentMessages = sessionMessages(botId, sessionId);
        const currentRemove = currentMessages.filter((msg) => msg.seq >= target.seq);
        const currentIds = currentRemove.map((msg) => msg.id);
        const currentSet = new Set(currentIds);
        const memPreview = extras?.previewMemoryRemoval
          ? extras.previewMemoryRemoval(botId, currentIds)
          : { memoryIds: [], candidateIds: [] };

        invalidateSources(botId, currentIds);
        invalidateCompactions(store, botId, currentIds);
        extras?.turnChanges?.removeForMessages(botId, sessionId, currentSet);
        for (const msg of currentRemove) store.remove('messages', msg.id);

        const remaining = currentMessages.filter((msg) => msg.seq < target.seq);
        const maxSeq = remaining.at(-1)?.seq ?? 0;
        const maxCompleted = remaining.reduce((max, msg) => Math.max(max, msg.completedSeq ?? 0), 0);
        store.put<Session>('bot_sessions', {
          ...session,
          nextSeq: maxSeq + 1,
          completedSeq: maxCompleted,
          updatedAt: Date.now(),
        });
        const bot = get(botId);
        store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });

        return {
          sessionId,
          targetMessageId: target.id,
          targetMessageText: target.text,
          removedMessageCount: currentRemove.length,
          revertedChangeSetCount: fileOutcome.revertedChangeSetCount,
          revertedFileCount: fileOutcome.revertedFileCount,
          invalidatedMemoryCount: memPreview.memoryIds.length,
          ...(fileOutcome.preRollbackSnapshotId ? { preRollbackSnapshotId: fileOutcome.preRollbackSnapshotId } : {}),
        } satisfies RewindCommitResult;
      });
    },
    'conversations.retry': (input) => {
      const original = runs.get(text(input.runId, 'runId', 200));
      if (
        original?.request.trigger !== 'bot_message' ||
        !terminal.has(original.status) ||
        !original.request.target.sessionId
      )
        throw new HostError('RUN_NOT_RETRYABLE');
      if (original.needsVerification && Object.hasOwn(input, 'modelOverride'))
        throw new HostError('RUN_NEEDS_VERIFICATION');
      if (input.botId !== original.request.executor.id) throw new HostError('BOT_NOT_FOUND');
      return submit({ ...input, sessionId: original.request.target.sessionId }, original);
    },
  };

  async function prepare(run: Run): Promise<PreparedRun> {
    let bot = active(run.request.executor.id);
    const session = getSession(bot.id, text(run.request.target.sessionId, 'sessionId', 200), true);
    cacheExpiryCompaction.beginTurn(session.id);
    const pendingCompact = inFlightCompactions.get(session.id);
    if (pendingCompact) {
      await pendingCompact.catch(() => {});
      bot = active(run.request.executor.id);
    }
    const input = run.request.input ?? {};
    const instruction = input.text ?? input.instruction ?? input.request;
    let current =
      typeof instruction === 'string'
        ? renderMentionDisplayText(text(instruction, 'instruction'))
        : JSON.stringify(input);
    if (typeof input.replyPreview === 'string' && input.replyPreview.trim()) {
      current = `Replying to earlier message: "${renderMentionDisplayText(input.replyPreview.trim())}"\n\n${current}`;
    }

    const isSchedule = run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial';
    const historyScope = input.historyScope;

    // Pre-turn budget guard: compact earlier turns before sending if current input would exceed the threshold.
    if (run.request.trigger === 'bot_message' && historyScope !== 'none') {
      const preMessages = sessionMessages(bot.id, session.id);
      const preOwn = preMessages.find((message) => message.id === input.messageId);
      const incomingTokens = estimateTokens(current);
      await runAutoCompactAsync(bot.id, session.id, {
        incomingInputTokens: incomingTokens,
        excludeFromSeq: preOwn?.seq,
        selectionOverride: run.request.modelOverride,
      });
      bot = active(run.request.executor.id);
    }

    const remembered = memory(bot.id);
    const messages = sessionMessages(bot.id, session.id);
    const ownMessage = messages.find((message) => message.id === input.messageId);
    const attemptTime = run.createdAt;
    const maxMessages =
      historyScope === 'none'
        ? 0
        : typeof historyScope === 'number'
          ? Math.max(0, Math.min(80, Math.trunc(historyScope)))
          : undefined;

    const byId = new Map(messages.map((message) => [message.id, message]));
    const answered = new Set(messages.flatMap((message) => (message.userMessageId ? [message.userMessageId] : [])));
    const prior = messages.filter((message) => {
      if (message.role === 'system') return false;
      const authorMessage = message.userMessageId ? byId.get(message.userMessageId) : undefined;
      const position = authorMessage ?? message;
      if (ownMessage && position.seq >= ownMessage.seq) return false;
      if (!ownMessage && position.createdAt > attemptTime) return false;
      return message.role === 'assistant' || answered.has(message.id);
    });

    const openItem =
      isSchedule && typeof run.request.origin?.scheduleId === 'string'
        ? store.get<Item & { text: string }>('schedule_open_items', session.id + ':' + run.request.origin.scheduleId)
        : undefined;

    // Self-heal if this BOT's default managed workspace folder was removed externally.
    if (
      bot.workspacePath &&
      extras?.dataRoot &&
      !existsSync(bot.workspacePath) &&
      isDefaultBotWorkspace(extras.dataRoot, bot.id, bot.workspacePath)
    ) {
      ensureDefaultBotWorkspace(extras.dataRoot, bot.id);
    }

    const liveWorkspaceDoc = readWorkspaceInstructions(bot.workspacePath);
    const callerPolicy = extras?.aclStore?.resolvePolicy(resolveRunPrincipalId(run));
    const memoryAllowed = !callerPolicy || canAccessBotMemory(callerPolicy, bot.id);
    const isNonOwnerChannel = run.request.origin?.kind === 'channel' && run.request.origin?.isOwner !== true;
    const nonOwnerRun = Boolean((callerPolicy && !isOwnerPolicy(callerPolicy)) || isNonOwnerChannel);
    const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
    const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
    const isOwnerInteractive1on1 = !nonOwnerRun && !isGroupChannel && !isNativeGroupChat;
    const profileAllowed = isOwnerInteractive1on1 && run.request.trigger !== 'follow_up';
    const userProfile = profileAllowed ? extras?.getUserProfile?.() : undefined;
    const activeSelection = run.request.modelOverride ?? bot.selection;
    const windowTokens = resolveContextWindow(store, activeSelection);
    const compaction = historyScope === 'none' ? undefined : latestCompaction(store, bot.id, session.id);
    const sessionMode =
      isSchedule || run.request.trigger === 'follow_up' || run.request.trigger === 'proactive'
        ? 'new_ephemeral'
        : 'resume_owned';
    const localToday = localDateString(attemptTime);
    const essentialPool = memoryAllowed
      ? toPromptMemories(
          bot.id,
          remembered.essentialItems ?? remembered.items.filter((item) => item.tier !== 'searchable'),
          attemptTime,
        )
      : [];
    const searchableCount = remembered.searchableCount ?? 0;

    const compactionKey = compaction?.id ?? 'root';
    // Prefix-cache-friendly memory injection: freeze the segment's initial essential memories,
    // global user profile, and local date in `memory_session_snapshots` for `resume_owned` sessions
    // (strictly scoped by permission bits so non-owner shared-session turns never poison owner snapshots).
    const frozenResult =
      sessionMode === 'resume_owned' && (memoryAllowed || profileAllowed)
        ? getOrFreezeSessionMemorySnapshot({
            store,
            scopeKind: 'bot_chat',
            botId: bot.id,
            sessionId: session.id,
            compactionKey,
            memoryEpoch: remembered.epoch,
            activeEssentials: essentialPool,
            searchableCount,
            windowTokens,
            memoryAllowed,
            profileAllowed,
            userProfile,
            nowMs: attemptTime,
          })
        : undefined;

    const ephemeralFit =
      sessionMode === 'new_ephemeral' && memoryAllowed
        ? fitMemoriesToWindow(essentialPool, windowTokens, localToday)
        : undefined;
    const frozenMemoryBlock =
      sessionMode === 'resume_owned'
        ? (frozenResult?.snapshot.renderedBlock ?? '')
        : ephemeralFit
          ? renderFrozenMemoryBlock(ephemeralFit.selected, searchableCount, ephemeralFit.omittedCount)
          : '';
    const frozenProfileText = profileAllowed
      ? sessionMode === 'resume_owned'
        ? frozenResult?.snapshot.renderedProfile
        : userProfile?.text
      : undefined;
    const selectedMemoryIds =
      sessionMode === 'resume_owned'
        ? (frozenResult?.snapshot.frozenItems.map((item) => item.id) ?? [])
        : (ephemeralFit?.selected.map((item) => item.id) ?? []);

    const handoffSystem = ['You are ' + bot.name + '.', bot.role].join('\n');
    const readGrants = nonOwnerRun
      ? []
      : store
          .list<
            Item & {
              executor?: { kind?: string; id?: string };
              toolName?: string;
              resourcePath?: string;
              revoked?: boolean;
              expiresAt?: number;
            }
          >('grants')
          .filter(
            (grant) =>
              !grant.revoked &&
              (!grant.expiresAt || grant.expiresAt > attemptTime) &&
              grant.executor?.kind === 'bot' &&
              grant.executor?.id === bot.id &&
              grant.toolName === 'read_file' &&
              typeof grant.resourcePath === 'string' &&
              grant.resourcePath.length > 0,
          );
    const uniqueReadGrantDirs =
      readGrants.length > 0 ? [...new Set(readGrants.map((grant) => grant.resourcePath!))] : [];

    const capabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      planMode: session.planMode === true,
      probes: {
        dataRoot: extras?.dataRoot,
        ...(extras?.getCapabilityProbes?.() ?? {}),
      },
    });
    const runtimeEnvLines =
      run.request.trigger !== 'follow_up'
        ? formatRuntimeEnvironmentContext(run, attemptTime, frozenResult?.snapshot.frozenDate)
        : [];
    const workspaceRoster =
      run.request.trigger !== 'follow_up'
        ? formatWorkspaceRosterPrompt(store, bot.id, callerPolicy)
        : { fingerprint: 'follow_up' };
    const handoffNotes = messages.filter((message) => message.kind === 'handoff' && message.text.trim()).slice(-2);
    const watermark = session.syncWatermark;
    const sameCompactionSegmentForDoc = Boolean(watermark && (watermark.compactionId ?? 'root') === compactionKey);
    const frozenWorkspaceDoc = resolveFrozenWorkspaceInstructions({
      store,
      scopeKind: 'bot_chat',
      botId: bot.id,
      sessionId: session.id,
      compactionKey,
      sessionMode,
      hasWatermark: sameCompactionSegmentForDoc,
      watermarkDigest: watermark?.workspaceDocDigest,
      liveDoc: liveWorkspaceDoc,
      nowMs: attemptTime,
    });
    const workspaceDoc = frozenWorkspaceDoc.frozenDoc;
    const recentDelegations =
      historyScope === 'none'
        ? []
        : messages
            .filter(
              (message) =>
                message.kind === 'delegation_result' &&
                message.delegation &&
                message.createdAt <= attemptTime &&
                (!compaction || message.seq > compaction.coveredUntilSeq),
            )
            .slice(-5);
    const recentDelegationLines =
      recentDelegations.length > 0 && !(sessionMode === 'resume_owned' && watermark)
        ? recentDelegations.map((message) => {
            const d = message.delegation!;
            const outcome = d.resultExcerpt || d.error || d.requestSummary;
            return `- ${d.targetBotName} (${d.status}): ${outcome.slice(0, 800)}`;
          })
        : [];

    const assembledSystem = assembleBotSystemContext({
      botName: bot.name,
      botRole: bot.role,
      trigger: run.request.trigger,
      planMode: session.planMode === true,
      snapshot: capabilitySnapshot,
      workspacePath: bot.workspacePath,
      authorizedReadDirs: uniqueReadGrantDirs,
      workspaceDoc,
      runtimeEnvLines,
      workspaceRosterText: workspaceRoster.text,
      openItemText: openItem?.text,
      handoffNotes: handoffNotes.map((message) => message.text),
      recentDelegationLines,
      scheduleRichOutputPrompt: isSchedule ? BOT_SCHEDULE_RICH_OUTPUT_PROMPT : undefined,
      userProfileText: frozenProfileText,
      frozenMemoryBlock: memoryAllowed ? frozenMemoryBlock : undefined,
      memoryAllowed,
      searchableMemoryCount: searchableCount,
    });
    let systemSegments = assembledSystem.segments;

    const turnContextSections: TurnContextSection[] = [];
    if (sessionMode === 'resume_owned' && watermark) {
      const sameCompactionSegment = (watermark.compactionId ?? 'root') === compactionKey;
      if (frozenResult && sameCompactionSegment) {
        const memDelta = computeMemoryTurnDelta({
          store,
          botId: bot.id,
          snapshot: frozenResult.snapshot,
          watermarkEpoch: watermark.memoryEpoch,
          watermarkDate: watermark.memoryDate ?? frozenResult.snapshot.frozenDate,
          currentEpoch: remembered.epoch,
          localToday,
          liveActiveEssentials: essentialPool,
          liveSearchableCount: searchableCount,
          memoryAllowed,
          profileAllowed,
          watermarkProfileVersion: watermark.profileVersion,
          userProfile,
        });
        if (memDelta.lines.length > 0) {
          turnContextSections.push({ kind: 'memory_delta', lines: memDelta.lines });
        }
        // Always refresh `lastUsedAt` on every resumed turn (even with 0 deltas) so active sessions
        // never falsely trigger idle TTL refreeze while KV cache is still warm.
        touchMemorySnapshotDelta(store, frozenResult.snapshot, memDelta.deltaCount, attemptTime);
      }
      if (workspaceRoster.fingerprint !== watermark.rosterFingerprint && workspaceRoster.text) {
        turnContextSections.push({ kind: 'roster_delta', lines: [workspaceRoster.text.slice(0, 1000)] });
      }
      const capDelta = formatCapabilityTurnDelta(capabilitySnapshot, watermark.capabilityFingerprint);
      if (capDelta) {
        turnContextSections.push({ kind: 'capability_delta', lines: [capDelta] });
      }
      if (frozenWorkspaceDoc.deltaLines.length > 0) {
        turnContextSections.push({ kind: 'workspace_instructions_delta', lines: frozenWorkspaceDoc.deltaLines });
      }
      const newDelegations = recentDelegations.filter((m) => m.seq > (watermark.lastDelegationSeq ?? 0));
      if (newDelegations.length > 0) {
        turnContextSections.push({
          kind: 'delegations',
          lines: [
            'New background task results:',
            ...newDelegations.map((message) => {
              const d = message.delegation!;
              const outcome = d.resultExcerpt || d.error || d.requestSummary;
              return `- ${d.targetBotName} (${d.status}): ${outcome.slice(0, 600)}`;
            }),
          ],
        });
      }
    }
    const unreadDigests =
      isOwnerInteractive1on1 && session.purpose === 'chat' && run.request.trigger === 'bot_message'
        ? listUnreadScheduleDigests(bot.id)
        : [];
    if (unreadDigests.length > 0) {
      turnContextSections.push({
        kind: 'schedule_digests',
        lines: [
          'Recent standalone schedule updates since your last turn:',
          ...unreadDigests.map((row) => `- [${row.title}] ${row.summary.slice(0, 600)}`),
        ],
      });
    }
    const mobileClientContext = getEphemeralRunClientContext(run.id);
    if (mobileClientContext) {
      turnContextSections.push({ kind: 'mobile_context', lines: formatMobileTurnContextLines(mobileClientContext) });
    }
    current = prependTurnContext(current, renderTurnContextBlock(turnContextSections));

    const attachmentIds = run.request.inputRefs ?? ownMessage?.attachments?.map((a) => a.id) ?? [];
    const sessionAttachmentIds: string[] = [...attachmentIds];
    const seenSessionAttIds = new Set(sessionAttachmentIds);
    for (let i = messages.length - 1; i >= 0 && sessionAttachmentIds.length < 24; i--) {
      const msgAtts = messages[i]?.attachments;
      if (!msgAtts?.length) continue;
      for (const att of msgAtts) {
        if (att?.id && !seenSessionAttIds.has(att.id)) {
          seenSessionAttIds.add(att.id);
          sessionAttachmentIds.push(att.id);
          if (sessionAttachmentIds.length >= 24) break;
        }
      }
    }
    const resolvedAttachments = attachments
      ? attachments.resolveForPrompt(bot.id, attachmentIds)
      : { parts: [] as PromptPart[], hasImages: false, textSummary: '' };
    const runReadFilePaths = attachments ? attachments.resolveFilePaths(bot.id, sessionAttachmentIds) : [];
    const currentAttachmentIdSet = new Set(attachmentIds);
    const priorSessionAttachmentIds = sessionAttachmentIds.filter((attId) => !currentAttachmentIdSet.has(attId));
    const priorSessionViews =
      attachments && priorSessionAttachmentIds.length
        ? attachments.resolveSessionAttachmentViews(bot.id, priorSessionAttachmentIds.slice(0, 12))
        : [];
    if (priorSessionViews.length > 0) {
      const priorLines = priorSessionViews.map((item) => {
        const isZip = item.name.toLowerCase().endsWith('.zip') || item.mimeType === 'application/zip';
        return isZip
          ? `- ${item.name} (${item.mimeType}, ${item.bytes} bytes, read-only path: ${item.path} — accessible in run_shell e.g. unzip into workspace, or pass to create_skill({ sourcePath }) for skill packages)`
          : `- ${item.name} (${item.mimeType}, ${item.bytes} bytes, read-only path: ${item.path})`;
      });
      current = `${current}\n\nEarlier attachments in this session (read-only paths):\n${priorLines.join('\n')}`;
    }
    if (resolvedAttachments.textSummary) {
      current = `${current}\n\n${resolvedAttachments.textSummary}`;
    }
    const currentParts: PromptPart[] | undefined = resolvedAttachments.parts.length
      ? [{ type: 'text', text: current }, ...resolvedAttachments.parts]
      : undefined;

    const fixedTokens = estimateTokens(renderSystemSegments(systemSegments)) + estimateTokens(current);
    const selectedHistory = selectHistoryWithinBudget(prior, compaction, windowTokens, fixedTokens, maxMessages);
    if (selectedHistory.summary) {
      systemSegments = appendSystemBlocks(systemSegments, 'context', [
        promptBlock('bot:compaction_summary', 'compaction_summary', selectedHistory.summary),
      ]);
    }

    const coalescedHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const message of selectedHistory.history) {
      const role = message.role as 'user' | 'assistant';
      const content = renderMentionDisplayText(message.text);
      const prev = coalescedHistory[coalescedHistory.length - 1];
      if (prev && prev.role === role) {
        prev.content = `${prev.content}\n\n${content}`;
      } else {
        coalescedHistory.push({ role, content });
      }
    }

    const syncSnapshot: SessionSyncWatermark = {
      memoryEpoch: memoryAllowed ? remembered.epoch : watermark?.memoryEpoch,
      memoryDate: memoryAllowed ? localToday : watermark?.memoryDate,
      compactionId: compactionKey,
      rosterFingerprint: workspaceRoster.fingerprint,
      profileVersion: profileAllowed ? (userProfile?.version ?? 0) : watermark?.profileVersion,
      lastDelegationSeq: recentDelegations.at(-1)?.seq ?? watermark?.lastDelegationSeq ?? 0,
      capabilityFingerprint: capabilitySnapshot.fingerprint,
      workspaceDocDigest: frozenWorkspaceDoc.currentDigest,
    };

    return {
      messages: [
        { role: 'system', content: renderSystemSegments(systemSegments) },
        ...coalescedHistory,
        { role: 'user', content: current, ...(currentParts ? { parts: currentParts } : {}) },
      ],
      systemSegments,
      selection: activeSelection,
      sessionMode,
      sessionRef: session.id,
      contextFingerprint: digest({
        botId: bot.id,
        version: bot.version,
        history: bot.historyEpoch,
        compaction: compaction?.id,
        planMode: session.planMode === true,
      }),
      metadata: {
        botId: bot.id,
        botVersion: bot.version,
        historyEpoch: bot.historyEpoch,
        sessionId: session.id,
        handoffSystem,
        userMessageId: ownMessage?.id,
        historyIds: selectedHistory.history.map((message) => message.id),
        memoryIds: selectedMemoryIds,
        memoryEpoch: remembered.epoch,
        syncSnapshot,
        ...(unreadDigests.length > 0 ? { consumedDigestIds: unreadDigests.map((row) => row.id) } : {}),
        ...(session.planMode === true ? { planMode: true } : {}),
        ...(bot.workspacePath ? { workspacePath: bot.workspacePath } : {}),
        ...(workspaceDoc
          ? {
              workspaceDocMeta: {
                fileName: workspaceDoc.fileName,
                ...(workspaceDoc.realPath ? { realPath: workspaceDoc.realPath } : {}),
              },
            }
          : {}),
        permissionPolicy: bot.permissionPolicy ?? 'workspace_auto',
        allowShell: bot.allowShell !== false,
        computerUseEnabled: capabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: capabilitySnapshot.fingerprint,
        ...(nonOwnerRun ? { nonOwner: true } : {}),
        ...(extras?.dataRoot ? { dataRoot: extras.dataRoot } : {}),
        // Web search is a foundational default-on capability for normal BOT runs
        // and disabled only for non-interactive follow-up evaluations.
        ...(run.request.trigger !== 'follow_up' ? { allowWebSearch: true } : {}),
        ...(run.request.trigger === 'bot_message' && activeSelection?.kind === 'direct'
          ? { explicitModelSwitch: true }
          : {}),
        ...(resolvedAttachments.hasImages ? { hasImages: true } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
        ...(compaction ? { compactionId: compaction.id } : {}),
      },
    };
  }

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = active(run.request.executor.id);
    const sessionId = text(run.request.target.sessionId, 'sessionId', 200);
    getSession(bot.id, sessionId, true);
    if (prepared.metadata?.botVersion !== bot.version || prepared.metadata?.historyEpoch !== bot.historyEpoch)
      throw new HostError('BOT_CONTEXT_CHANGED');
  }

  function commitAutoCompaction(
    botId: string,
    sessionId: string,
    uncompacted: Message[],
    beforeTokens: number,
    summaryOverride?: string,
    keepRecent = 2,
    guardMeta?: { windowTokens: number; threshold: number },
  ): void {
    const bot = store.get<Bot>('bots', botId);
    const session = store.get<Session>('bot_sessions', sessionId);
    if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return;
    extras?.onPreCompaction?.(bot.id);
    const compaction = persistCompaction(store, {
      botId: bot.id,
      sessionId: session.id,
      messages: uncompacted,
      beforeTokens,
      keepRecent,
      minReductionRatio: 0.15,
      summaryOverride,
    });
    const freshSession = store.get<Session>('bot_sessions', session.id) ?? session;
    writeMessage(freshSession, 'system', compaction.summary, {
      kind: 'compaction',
      compaction: {
        beforeTokens: compaction.beforeTokens,
        afterTokens: compaction.afterTokens,
        coveredUntilSeq: compaction.coveredUntilSeq,
        auto: true,
      },
    });
    store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });
    if (guardMeta) {
      recordAutoCompactionSuccess(store, session.id, {
        beforeTokens: compaction.beforeTokens,
        afterTokens: compaction.afterTokens,
        windowTokens: guardMeta.windowTokens,
        threshold: guardMeta.threshold,
      });
    } else {
      resetCompactionGuard(store, session.id);
    }
  }

  async function runAutoCompactAsync(
    botId: string,
    sessionId: string,
    options?: {
      completedRun?: Run;
      incomingInputTokens?: number;
      excludeFromSeq?: number;
      selectionOverride?: ModelSelection;
      preExpiry?: boolean;
    },
  ): Promise<void> {
    const existing = inFlightCompactions.get(sessionId);
    if (existing) {
      await existing.catch(() => {});
      return;
    }

    const work = (async () => {
      let lastBreakdown: { usedTokens: number; windowTokens: number } | undefined;
      let lastThreshold = 0.8;
      try {
        const bot = store.get<Bot>('bots', botId);
        const session = store.get<Session>('bot_sessions', sessionId);
        if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return;
        const allMessages = sessionMessages(bot.id, session.id);
        const messages =
          typeof options?.excludeFromSeq === 'number'
            ? allMessages.filter((m) => m.seq < options.excludeFromSeq!)
            : allMessages;
        const remembered = memory(bot.id);
        const reported =
          extractReportedContextTokens(
            options?.completedRun?.usage ?? (options?.completedRun?.result?.usage as Data | undefined),
          ) ?? latestSessionReportedTokens(bot.id, session.id);
        const selectionUsed = options?.selectionOverride ?? bot.selection;
        const breakdown = inspectSessionContext(store, {
          botId: bot.id,
          sessionId: session.id,
          botName: bot.name,
          botRole: bot.role,
          workspacePath: bot.workspacePath,
          selection: selectionUsed,
          memories: remembered.essentialItems ?? remembered.items,
          messages,
          lastReportedContextTokens: reported,
        });
        const threshold = bot.autoCompactThreshold ?? 0.8;
        lastBreakdown = { usedTokens: breakdown.usedTokens, windowTokens: breakdown.windowTokens };
        lastThreshold = threshold;
        if (breakdown.windowTokens <= 0) return;
        const projectedTokens = breakdown.usedTokens + Math.max(0, options?.incomingInputTokens ?? 0);
        const guardCheck = evaluateAutoCompactionGuard(store, session.id, {
          usedTokens: projectedTokens,
          windowTokens: breakdown.windowTokens,
          threshold,
        });
        if (!options?.preExpiry && projectedTokens / breakdown.windowTokens < threshold) return;
        if (!guardCheck.allowed) return;
        if (breakdown.messageCount < 6) return;

        const latest = latestCompaction(store, bot.id, session.id);
        const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
        const eligible = selectEligibleCompactionMessages(uncompacted, 2);
        if (eligible.length < 2) return;
        const beforeHistoryEpoch = bot.historyEpoch;
        const beforeCompactionId = latest?.id;
        const targetMaxSeq = eligible[eligible.length - 1]!.seq;
        const eligibleIds = eligible.map((m) => m.id);

        let summaryOverride: string | undefined;
        const summarizer = extras?.getCompactionSummarizer?.();
        if (summarizer) {
          try {
            summaryOverride = await summarizer({
              botId: bot.id,
              botName: bot.name,
              selection: selectionUsed,
              messages: eligible,
            });
          } catch {
            summaryOverride = undefined;
          }
        }
        store.transaction(() => {
          const freshBot = store.get<Bot>('bots', bot.id);
          const freshSession = store.get<Session>('bot_sessions', session.id);
          if (
            !freshBot ||
            freshBot.archived ||
            !freshSession ||
            freshSession.botId !== bot.id ||
            freshSession.archived
          ) {
            return;
          }
          const latestNow = latestCompaction(store, bot.id, session.id);
          const liveMessages = sessionMessages(bot.id, session.id);
          const liveIds = new Set(liveMessages.map((m) => m.id));
          // Discard stale compaction if rewind, delete, or another compaction changed session history while summarizing.
          if (
            freshBot.historyEpoch !== beforeHistoryEpoch ||
            latestNow?.id !== beforeCompactionId ||
            eligibleIds.some((idVal) => !liveIds.has(idVal))
          ) {
            return;
          }
          const targetMessages = liveMessages.filter(
            (m) => (!latestNow || m.seq > latestNow.coveredUntilSeq) && m.seq <= targetMaxSeq,
          );
          if (targetMessages.length < 2) return;
          commitAutoCompaction(bot.id, session.id, targetMessages, breakdown.usedTokens, summaryOverride, 0, {
            windowTokens: breakdown.windowTokens,
            threshold,
          });
        });
      } catch (error) {
        if (error instanceof HostError && error.code === 'COMPACTION_LOW_YIELD' && lastBreakdown) {
          recordAutoCompactionSuccess(store, sessionId, {
            beforeTokens: lastBreakdown.usedTokens,
            afterTokens: lastBreakdown.usedTokens,
            windowTokens: lastBreakdown.windowTokens,
            threshold: lastThreshold,
          });
        } else {
          recordAutoCompactionFailure(store, sessionId);
        }
      }
    })();

    inFlightCompactions.set(sessionId, work);
    try {
      await work;
    } finally {
      if (inFlightCompactions.get(sessionId) === work) {
        inFlightCompactions.delete(sessionId);
      }
    }
  }

  function maybeAutoCompact(bot: Bot, session: Session, completedRun?: Run) {
    if (extras?.getCompactionSummarizer?.()) {
      queueMicrotask(() => {
        void runAutoCompactAsync(bot.id, session.id, { completedRun });
      });
      return;
    }
    let lastBreakdown: { usedTokens: number; windowTokens: number } | undefined;
    const threshold = bot.autoCompactThreshold ?? 0.8;
    try {
      const messages = sessionMessages(bot.id, session.id);
      const remembered = memory(bot.id);
      const reported =
        extractReportedContextTokens(completedRun?.usage ?? (completedRun?.result?.usage as Data | undefined)) ??
        latestSessionReportedTokens(bot.id, session.id);
      const breakdown = inspectSessionContext(store, {
        botId: bot.id,
        sessionId: session.id,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: bot.selection,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: reported,
      });
      lastBreakdown = { usedTokens: breakdown.usedTokens, windowTokens: breakdown.windowTokens };
      if (breakdown.windowTokens <= 0) return;
      const guardCheck = evaluateAutoCompactionGuard(store, session.id, {
        usedTokens: breakdown.usedTokens,
        windowTokens: breakdown.windowTokens,
        threshold,
      });
      if (breakdown.usedTokens / breakdown.windowTokens < threshold) return;
      if (!guardCheck.allowed) return;
      if (breakdown.messageCount < 6) return;

      const latest = latestCompaction(store, bot.id, session.id);
      const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
      commitAutoCompaction(bot.id, session.id, uncompacted, breakdown.usedTokens, undefined, 2, {
        windowTokens: breakdown.windowTokens,
        threshold,
      });
    } catch (error) {
      if (error instanceof HostError && error.code === 'COMPACTION_LOW_YIELD' && lastBreakdown) {
        recordAutoCompactionSuccess(store, session.id, {
          beforeTokens: lastBreakdown.usedTokens,
          afterTokens: lastBreakdown.usedTokens,
          windowTokens: lastBreakdown.windowTokens,
          threshold,
        });
      } else {
        recordAutoCompactionFailure(store, session.id);
      }
    }
  }

  function settle(run: Run, prepared: PreparedRun | undefined) {
    clearEphemeralRunClientContext(run.id);
    const guardrailNotices = consumeRunGuardrailNotices(store, run.id);
    const hasGuardrailNotice = Boolean(guardrailNotices.unattendedBlocked || guardrailNotices.browserAuthRequired);
    const noUpdateStage = store.get<Item & { reason?: string; nextDigest?: string }>('flow_no_update_stage', run.id);
    if (noUpdateStage) {
      store.remove('flow_no_update_stage', run.id);
    }
    if (hasGuardrailNotice) {
      store.put<Run>('runs', {
        ...run,
        result: {
          ...(run.result ?? {}),
          ...(guardrailNotices.unattendedBlocked ? { unattendedBlocked: guardrailNotices.unattendedBlocked } : {}),
          ...(guardrailNotices.browserAuthRequired
            ? { browserAuthRequired: guardrailNotices.browserAuthRequired }
            : {}),
        },
      });
    } else if (
      noUpdateStage &&
      (run.request.trigger === 'schedule' ||
        run.request.trigger === 'proactive' ||
        run.request.origin?.kind === 'webhook') &&
      run.status === 'succeeded'
    ) {
      run = store.put<Run>('runs', {
        ...run,
        result: {
          ...(run.result ?? {}),
          noUpdate: true,
          ...(noUpdateStage.reason ? { noUpdateReason: noUpdateStage.reason } : {}),
          ...(noUpdateStage.nextDigest ? { nextDigest: noUpdateStage.nextDigest } : {}),
        },
      });
      extras?.onProactiveSettle?.(run);
      return;
    }

    const proactiveOutcome = extras?.onProactiveSettle?.(run);
    if (!hasGuardrailNotice && proactiveOutcome?.suppressChatMessage) {
      store.put<Run>('runs', {
        ...run,
        result: {
          ...(run.result ?? {}),
          ...(proactiveOutcome.deferredToBriefing ? { deferredToBriefing: true } : { noUpdate: true }),
        },
      });
      return;
    }
    if (proactiveOutcome?.feedbackBlock || proactiveOutcome?.urgent) {
      run = store.put<Run>('runs', {
        ...run,
        ...(proactiveOutcome.feedbackBlock
          ? { uiBlocks: [...(run.uiBlocks ?? []), proactiveOutcome.feedbackBlock] }
          : {}),
        result: {
          ...(run.result ?? {}),
          proactiveEmitted: true,
          ...(proactiveOutcome.urgent ? { proactiveUrgent: true } : {}),
        },
      });
    }
    // Update BOT schedule zero-token pre-run guard baseline on successful completion.
    if (
      run.request.trigger === 'schedule' &&
      run.status === 'succeeded' &&
      typeof run.request.origin?.scheduleId === 'string' &&
      typeof run.request.origin?.preRunGuardFingerprint === 'string'
    ) {
      recordGuardBaseline(
        store,
        `schedule:${run.request.origin.scheduleId}`,
        run.request.origin.preRunGuardFingerprint,
      );
    }
    const sessionId = run.request.target.sessionId;
    const session = sessionId ? store.get<Session>('bot_sessions', sessionId) : undefined;
    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    if (
      !session ||
      session.botId !== run.request.executor.id ||
      (!run.text && !run.uiBlocks?.length && !stagedAttachments.length) ||
      store.get('messages', 'run:' + run.id)
    )
      return;
    const messageId = prepared?.metadata?.userMessageId ?? run.request.input?.messageId;
    const isDelegationWakeup = run.request.origin?.delegationWakeup === true;
    const isWaitWake = run.request.origin?.kind === 'wait_wake';
    const completed =
      run.request.trigger === 'bot_message' &&
      run.status === 'succeeded' &&
      (typeof messageId === 'string' || isDelegationWakeup || isWaitWake);
    const shouldMarkSessionUnread =
      (completed ||
        ((run.request.trigger === 'schedule' ||
          run.request.trigger === 'schedule_trial' ||
          run.request.trigger === 'proactive') &&
          (run.status === 'succeeded' || run.status === 'partial') &&
          session.purpose === 'chat')) &&
      run.result?.noUpdate !== true &&
      run.result?.deferredToBriefing !== true;
    const assistantMessageId = 'run:' + run.id;
    if (stagedAttachments.length && attachments) {
      for (const att of stagedAttachments) {
        attachments.updateMetadata(att.id, {
          sessionId: session.id,
          messageId: assistantMessageId,
          origin: att.origin ?? 'deliverable',
        });
      }
    }
    writeMessage(session, 'assistant', run.text, {
      id: assistantMessageId,
      runId: run.id,
      userMessageId: typeof messageId === 'string' ? messageId : undefined,
      completedSeq: completed ? session.completedSeq + 1 : undefined,
      ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
      ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
    });
    if (completed || shouldMarkSessionUnread) {
      const freshSession = store.get<Session>('bot_sessions', session.id) ?? session;
      const syncSnap = completed ? (prepared?.metadata?.syncSnapshot as SessionSyncWatermark | undefined) : undefined;
      store.put<Session>('bot_sessions', {
        ...freshSession,
        lastAssistantMessageAt: Date.now(),
        ...(syncSnap && typeof syncSnap === 'object' ? { syncWatermark: syncSnap } : {}),
      });
      if (completed) {
        const consumedDigestIds = prepared?.metadata?.consumedDigestIds;
        if (Array.isArray(consumedDigestIds) && consumedDigestIds.length > 0) {
          markScheduleDigestsConsumed(consumedDigestIds.filter((v): v is string => typeof v === 'string'));
        }
        const bot = store.get<Bot>('bots', session.botId);
        if (bot && !bot.archived) {
          const observedUsage = run.usage ?? (run.result?.usage as Data | undefined);
          cacheExpiryCompaction.observeUsage(freshSession.id, observedUsage);
          maybeAutoCompact(bot, freshSession, run);
          cacheExpiryCompaction.sessionIdle(bot.id, freshSession.id);
          extras?.onTurnSettled?.(bot.id, freshSession.id);
        }
      }
    }
    const scheduleId = run.request.origin?.scheduleId;
    const openItem = run.result?.openItem;
    if (
      (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') &&
      typeof scheduleId === 'string' &&
      run.status === 'succeeded'
    ) {
      const key = session.id + ':' + scheduleId;
      if (typeof openItem === 'string' && openItem.trim()) {
        store.put('schedule_open_items', { id: key, text: openItem.slice(0, 4000), runId: run.id });
      } else if (openItem === null) store.remove('schedule_open_items', key);
      if (run.request.trigger === 'schedule' && session.purpose === 'schedule' && run.text?.trim()) {
        appendScheduleDigest({
          botId: session.botId,
          scheduleId,
          title: session.title || 'Scheduled run',
          summary: run.text,
          runId: run.id,
        });
      }
    }
  }

  /**
   * Read-only FTS5 history search across a BOT's conversations, strictly enforcing botId isolation,
   * excluding deleted messages and compaction markers, redacting tokens, and capping response bytes.
   */
  function searchSessionHistory(
    botId: string,
    query: string,
    options?: {
      sessionId?: string;
      excludeSessionId?: string;
      after?: string;
      limit?: number;
      principalPolicy?: PrincipalAclPolicy;
    },
  ) {
    get(botId);
    const needle = query.trim().slice(0, 200);
    if (!needle) return { matches: [], hasMore: false };
    const cap = Math.max(1, Math.min(10, Math.trunc(options?.limit ?? 6)));
    const afterMs = parseHistoryAfterBound(options?.after);
    const principalPolicy = options?.principalPolicy;
    const botMode = principalPolicy ? getBotGrantMode(principalPolicy, botId) : 'chat_shared';
    const sessions = new Map(
      store
        .list<Session>('bot_sessions')
        .filter((row) => row.botId === botId && !row.archived)
        .filter((row) => !principalPolicy || canAccessSession(principalPolicy, botMode, row))
        .map((row) => [row.id, row]),
    );
    const hits = lookupText<Message>(store, 'messages', botId, needle, 'text')
      .filter((msg) => {
        if (msg.botId !== botId || msg.kind === 'compaction' || msg.role === 'system') return false;
        if (!sessions.has(msg.sessionId)) return false;
        if (options?.sessionId && msg.sessionId !== options.sessionId) return false;
        if (options?.excludeSessionId && msg.sessionId === options.excludeSessionId) return false;
        if (afterMs !== undefined && msg.createdAt < afterMs) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq);

    const results: Array<{
      sessionId: string;
      sessionTitle: string;
      messageId: string;
      role: 'user' | 'assistant';
      createdAt: number;
      excerpt: string;
    }> = [];
    let hasMore = hits.length > cap;
    const lowerNeedle = needle.toLowerCase();
    for (const msg of hits.slice(0, cap)) {
      const clean = redactSecretTokens(msg.text);
      const pos = clean.toLowerCase().indexOf(lowerNeedle);
      const start = pos >= 0 ? Math.max(0, pos - 120) : 0;
      const excerpt = clean.slice(start, start + 420);
      const item = {
        sessionId: msg.sessionId,
        sessionTitle: sessions.get(msg.sessionId)?.title ?? 'Conversation',
        messageId: msg.id,
        role: msg.role as 'user' | 'assistant',
        createdAt: msg.createdAt,
        excerpt,
      };
      if (Buffer.byteLength(JSON.stringify({ matches: [...results, item], hasMore: true }), 'utf8') > 8_192) {
        hasMore = true;
        break;
      }
      results.push(item);
    }
    return { matches: results, hasMore };
  }

  /**
   * Read-only paginated reader for a specific conversation of this BOT.
   * Enforces botId + SEC-02 principal isolation, redacts secrets, and caps payload at 16 KB.
   */
  function readSessionHistory(
    botId: string,
    sessionId: string,
    options?: {
      aroundMessageId?: string;
      offset?: number;
      limit?: number;
      principalPolicy?: PrincipalAclPolicy;
    },
  ) {
    get(botId);
    const session = store.get<Session>('bot_sessions', sessionId);
    if (!session || session.botId !== botId || session.archived) {
      throw new HostError('SESSION_NOT_FOUND');
    }
    if (options?.principalPolicy) {
      const botMode = getBotGrantMode(options.principalPolicy, botId);
      if (!canAccessSession(options.principalPolicy, botMode, session)) {
        throw new HostError('SESSION_NOT_FOUND');
      }
    }
    const all = sessionMessages(botId, sessionId).filter(
      (msg) => msg.kind !== 'compaction' && (msg.role === 'user' || msg.role === 'assistant'),
    );
    const limit = Math.max(1, Math.min(30, Math.trunc(options?.limit ?? 12)));
    let start = Math.max(0, Math.trunc(options?.offset ?? Math.max(0, all.length - limit)));
    if (options?.aroundMessageId) {
      const idx = all.findIndex((msg) => msg.id === options.aroundMessageId);
      if (idx >= 0) {
        start = Math.max(0, idx - Math.floor(limit / 2));
      }
    }
    const slice = all.slice(start, start + limit);
    const messages: Array<{
      id: string;
      seq: number;
      role: 'user' | 'assistant';
      createdAt: number;
      text: string;
    }> = [];
    let truncated = false;
    for (const msg of slice) {
      const clean = redactSecretTokens(msg.text).slice(0, 4_000);
      const item = {
        id: msg.id,
        seq: msg.seq,
        role: msg.role as 'user' | 'assistant',
        createdAt: msg.createdAt,
        text: clean,
      };
      if (
        Buffer.byteLength(JSON.stringify({ messages: [...messages, item] }), 'utf8') > 16_384 &&
        messages.length > 0
      ) {
        truncated = true;
        break;
      }
      messages.push(item);
    }
    const hasMore = truncated || start + messages.length < all.length;
    return {
      sessionId: session.id,
      sessionTitle: session.title,
      total: all.length,
      offset: start,
      hasMore,
      messages,
    };
  }

  /**
   * Appends a visible steered user message to an active session without creating a duplicate Run.
   */
  function appendSteeredMessage(
    botId: string,
    sessionId: string,
    runId: string,
    body: string,
    attachmentIds?: string[],
  ) {
    return store.transaction(() => {
      active(botId);
      const session = getSession(botId, sessionId, true);
      const boundAttachments =
        attachmentIds?.length && attachments ? attachments.bindToSession(botId, sessionId, attachmentIds) : [];
      return writeMessage(session, 'user', body, {
        runId,
        steered: true,
        ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      });
    });
  }

  /**
   * Appends an idempotent system result card for a settled background BOT delegation
   * into the parent conversation so users see outcomes inline without hunting through Runs.
   */
  function appendDelegationResult(botId: string, sessionId: string, payload: DelegationResultMeta) {
    return store.transaction(() => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) return undefined;
      const session = store.get<Session>('bot_sessions', sessionId);
      if (!session || session.botId !== botId) return undefined;
      const existing = sessionMessages(botId, sessionId).find(
        (msg) => msg.kind === 'delegation_result' && msg.delegation?.taskId === payload.taskId,
      );
      if (existing) return existing;
      const summary = payload.resultExcerpt?.trim() || payload.error?.trim() || payload.requestSummary;
      const body = `[${payload.targetBotName} · ${payload.status}] ${summary}`.slice(0, 1200);
      return writeMessage(session, 'system', body, {
        kind: 'delegation_result',
        delegation: payload,
        runId: payload.childRunId,
      });
    });
  }

  function appendHandoffMessage(botId: string, sessionId: string, summary: string) {
    return store.transaction(() => {
      active(botId);
      const session = getSession(botId, sessionId, true);
      const clean = redactSecretTokens(summary.trim()).slice(0, 2000);
      if (!clean) return undefined;
      return writeMessage(session, 'system', clean, { kind: 'handoff' });
    });
  }

  function close() {
    cacheExpiryCompaction.dispose();
  }

  return {
    handlers,
    get,
    active,
    getSession,
    ensureSession,
    submit,
    submitChannelMessage,
    prepare,
    validatePrepared,
    settle,
    sessionMessages,
    searchSessionHistory,
    readSessionHistory,
    appendSteeredMessage,
    appendDelegationResult,
    appendHandoffMessage,
    listUnreadScheduleDigests,
    close,
  };
}

export type Bots = ReturnType<typeof createBots>;
