import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { ConversationRuntimeSummary, StructuredContextRef } from '@tidehand/composer-kit';
import {
  ACTIVE_RUN_STATUSES,
  deriveMessageTriggerMeta,
  isTerminalRunStatus,
  MOBILE_CONTEXT_CAPABILITY,
  normalizeMemoryReadReceipts,
  normalizeMessageTriggerMeta,
  normalizeMobileLocationSnapshot,
  type FlowStepExecutionState,
  type MemoryReadReceipt,
  type MessageTriggerMeta,
  type MobileClientContext,
  type MobileLocationSnapshot,
  type RemoteRpcClient,
  type SteerFallbackReason,
} from '@tidehand/remote-protocol';
import { normalizeOpenBotResponse, type RawOpenBotPayload } from './bot-chat-helpers';
import { resolveMobileSettingsTarget } from './controlAndInsightsStore';
import { normalizeSteerDeliveryResult, type NormalizedSteerDelivery } from './durableOutbox';
import {
  applyRunEventToStream as reduceRunEventToStream,
  didStepNotesAdvance,
  extractRunTriggerMetadata,
  mergeHydratedActiveRunStream,
  mergeMobileStepNotes,
} from './run-event-reducer';

export interface MobileBotSummary {
  id: string;
  name: string;
  role?: string;
  summary?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  starterPrompts?: string[];
  groupId?: string;
  version?: number;
  updatedAt?: number;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
  allowWebSearch?: boolean;
  allowShell?: boolean;
  autoCompactThreshold?: number;
  allowExtendedContextWindow?: boolean;
  dedicatedPrincipalId?: string;
  archived?: boolean;
  selection?: Record<string, unknown>;
}

export interface MobileConversationItem {
  id: string;
  botId: string;
  title: string;
  visibility?: 'private' | 'shared';
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  purposeRef?: string;
  version?: number;
  updatedAt?: number;
  lastAssistantMessageAt?: number;
  lastReadAt?: number;
  archived?: boolean;
  pinned?: boolean;
  planMode?: boolean;
  modelOverride?: Record<string, unknown>;
  modelOverrideUpdatedAt?: number;
  runtimeSummary?: ConversationRuntimeSummary;
}

export interface MobileChatAttachment {
  id: string;
  name: string;
  mimeType?: string;
  kind?: string;
  bytes?: number;
  width?: number;
  height?: number;
  caption?: string;
  botId?: string;
  owner?: { kind: 'bot' | 'flow'; id: string };
  /** Local cached/picked file URI used for zero-flicker thumbnail previews. */
  localUri?: string;
}

export interface MobileDelegationResultMeta {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  needsVerification?: boolean;
}

export interface MobileAsyncBotTask {
  id: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  targetBotId: string;
  targetBotName: string;
  childRunId: string;
  requestSummary: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  needsVerification?: boolean;
}

export interface MobileCompactionMeta {
  beforeTokens?: number;
  afterTokens?: number;
  auto?: boolean;
}

export interface MobileChatMessage {
  id: string;
  seq?: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: number;
  status?: string;
  pending?: boolean;
  requestId?: string;
  runId?: string;
  attachmentIds?: string[];
  attachments?: MobileChatAttachment[];
  location?: MobileLocationSnapshot;
  uiBlocks?: Array<Record<string, unknown>>;
  kind?: 'compaction' | 'delegation_result';
  compaction?: MobileCompactionMeta;
  delegation?: MobileDelegationResultMeta;
  trigger?: MessageTriggerMeta;
  memoryReads?: MemoryReadReceipt[];
  outboxEntryId?: string;
  outboxStatus?: 'queued_offline' | 'sending' | 'failed';
  outboxError?: string;
  streaming?: boolean;
}

/**
 * Normalizes optional host compaction metadata onto `MobileChatMessage.compaction`,
 * keeping only finite non-negative token counts and explicit `auto` flags.
 */
export function normalizeMobileCompactionMeta(raw: unknown): MobileCompactionMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const beforeTokens =
    typeof obj.beforeTokens === 'number' && Number.isFinite(obj.beforeTokens) && obj.beforeTokens >= 0
      ? obj.beforeTokens
      : undefined;
  const afterTokens =
    typeof obj.afterTokens === 'number' && Number.isFinite(obj.afterTokens) && obj.afterTokens >= 0
      ? obj.afterTokens
      : undefined;
  const auto = typeof obj.auto === 'boolean' ? obj.auto : undefined;
  if (beforeTokens === undefined && afterTokens === undefined && auto === undefined) return undefined;
  return {
    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}),
    ...(auto !== undefined ? { auto } : {}),
  };
}

/**
 * Normalizes an incoming host conversation message so compaction metadata is
 * preserved cleanly without leaking malformed fields.
 */
export function normalizeMobileChatMessage(raw: MobileChatMessage): MobileChatMessage {
  if (!raw || typeof raw !== 'object') return raw;
  const rawRecord = raw as unknown as Record<string, unknown>;
  const compaction = normalizeMobileCompactionMeta(rawRecord.compaction);
  const memoryReads = normalizeMemoryReadReceipts(rawRecord.memoryReads);
  const location =
    rawRecord.location !== undefined ? (normalizeMobileLocationSnapshot(rawRecord.location) ?? undefined) : undefined;
  const compactionChanged = compaction !== raw.compaction;
  const memoryReadsChanged = memoryReads !== undefined || raw.memoryReads !== undefined;
  const locationChanged = location !== raw.location;
  if (!compactionChanged && !memoryReadsChanged && !locationChanged) return raw;
  const next: MobileChatMessage = { ...raw };
  if (compaction !== undefined) next.compaction = compaction;
  else delete next.compaction;
  if (memoryReadsChanged) {
    if (memoryReads !== undefined) next.memoryReads = memoryReads;
    else delete next.memoryReads;
  }
  if (location !== undefined) next.location = location;
  else delete next.location;
  return next;
}

export function normalizeMobileChatMessages(items: readonly MobileChatMessage[]): MobileChatMessage[] {
  return items.map(normalizeMobileChatMessage);
}

/**
 * Settles stale non-terminal streaming rows (including those on older loaded pages
 * above the newest fetched page) whose `runId` is no longer present in the host's
 * authoritative active run set after reconnect. Preserves exact references for
 * already-settled rows and untouched sessions.
 */
export function settleStaleStreamingRows(
  messagesBySession: Record<string, MobileChatMessage[]>,
  activeRunIds: ReadonlySet<string>,
): Record<string, MobileChatMessage[]> {
  let anySessionChanged = false;
  const nextBySession: Record<string, MobileChatMessage[]> = {};

  for (const [sessionId, rows] of Object.entries(messagesBySession)) {
    let sessionChanged = false;
    const nextRows = rows.map((row) => {
      const isNonTerminalStreaming = row.streaming === true || row.status === 'streaming' || row.status === 'running';
      if (!isNonTerminalStreaming) return row;
      if (row.runId && activeRunIds.has(row.runId)) return row;
      sessionChanged = true;
      return {
        ...row,
        streaming: false,
        ...(row.pending ? { pending: false } : {}),
        ...(row.status === 'streaming' || row.status === 'running' ? { status: 'settled' } : {}),
      };
    });
    if (sessionChanged) {
      anySessionChanged = true;
      nextBySession[sessionId] = nextRows;
    } else {
      nextBySession[sessionId] = rows;
    }
  }

  return anySessionChanged ? nextBySession : messagesBySession;
}

export interface MobileModelPluginCapabilities {
  tools?: boolean;
  permissionGate?: boolean;
  sameTurnSteer?: boolean;
  efforts?: boolean;
  models?: boolean;
  streamingMode?: 'token' | 'step-committed';
}

export interface MobileModelCatalog {
  connections: Array<{
    id: string;
    name: string;
    kind?: string;
    presetId?: string;
    providerKey?: string;
    pluginCapabilities?: MobileModelPluginCapabilities;
    enabled?: boolean;
    removed?: boolean;
    disconnected?: boolean;
    status?: string;
  }>;
  models: Array<{
    id: string;
    modelId?: string;
    connectionId?: string;
    label?: string;
    name?: string;
    modelKey?: string;
    supplierLabel?: string;
    streamingMode?: 'token' | 'step-committed';
    disabled?: boolean;
    hidden?: boolean;
    available?: boolean;
  }>;
  routes: Array<{
    id: string;
    name: string;
    kind?: string;
    enabled?: boolean;
    available?: boolean;
    connectionIds?: string[];
    candidates?: Array<{ connectionId: string; enabled?: boolean }>;
  }>;
  selection?: Record<string, unknown>;
  botSelection?: Record<string, unknown>;
  botInheritsFlow?: boolean;
}

export interface MobileQueuedItem {
  runId: string;
  text: string;
  createdAt: number;
  lockedUntil?: number;
}

export interface MobileRunErrorDetail {
  errRef?: string;
  protocolCode?: string | number;
  protocolMessage?: string;
  reason?: string;
  field?: string;
  stderrTail?: string[];
  [key: string]: unknown;
}

export interface MobileFailedRunSummary {
  runId: string;
  status: 'failed' | 'interrupted';
  error: string;
  errorDetail?: MobileRunErrorDetail;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  modelLabel?: string;
  reasoningText?: string;
  steps?: Array<{ id: string; title: string; status: string; summary?: string }>;
  stepNotes?: MobileRunStepNote[];
  userMessageId?: string;
  /** Structured L1 trigger attribution for automated failed turns (schedules, watchers, wakeups). */
  trigger?: MessageTriggerMeta;
  /** Origin trigger kind (e.g. `bot_message`, `schedule`, `schedule_trial`, `proactive`). */
  triggerKind?: string;
  /** Associated schedule rule ID when the failed run was triggered by a schedule. */
  scheduleId?: string;
  /** False for proactive/scheduled/webhook triggers that cannot be retried via conversations.retry. */
  retryable?: boolean;
  /** Distinguishes real-time failures from hydrated history to prevent spurious haptics on reopen. */
  source?: 'live' | 'hydrated';
}

export interface MobileRunStepNote {
  id: string;
  text: string;
  createdAt: number;
  afterStepCount: number;
}

export interface MobileActiveRunStream {
  runId: string;
  status: string;
  text: string;
  reasoningText: string;
  steps: Array<{
    id: string;
    name?: string;
    title: string;
    status: string;
    summary?: string;
    error?: string;
    errorDetail?: string;
  }>;
  stepNotes?: MobileRunStepNote[];
  stepResults?: Record<string, FlowStepExecutionState>;
  uiBlocks?: Array<Record<string, unknown>>;
  trigger?: MessageTriggerMeta;
  startedAt?: number;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  endedAt?: number;
  lastSeq: number;
}

export interface MobileHydratedActiveRun extends MobileActiveRunStream {
  sessionId?: string;
  restorePaused?: boolean;
  queuedText?: string;
}

import { normalizeActiveBotRuns } from './normalizeActiveBotRuns';
export { normalizeActiveBotRuns };

const ACTIVE_BOT_RUN_STATUSES: ReadonlySet<string> = ACTIVE_RUN_STATUSES;

function asErrorDetail(raw: unknown): MobileRunErrorDetail | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as MobileRunErrorDetail;
}

export function normalizeMobileFailedRunSummary(raw: unknown): MobileFailedRunSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const runId = typeof obj.id === 'string' ? obj.id : typeof obj.runId === 'string' ? obj.runId : '';
  const status = obj.status === 'interrupted' ? 'interrupted' : obj.status === 'failed' ? 'failed' : null;
  const error = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : '';
  if (!runId || !status || !error) return null;
  const actualModel =
    obj.actualModel && typeof obj.actualModel === 'object' && !Array.isArray(obj.actualModel)
      ? (obj.actualModel as Record<string, unknown>)
      : undefined;
  const modelParts = [
    typeof actualModel?.connectionName === 'string' ? actualModel.connectionName : undefined,
    typeof actualModel?.modelId === 'string' ? actualModel.modelId : undefined,
  ].filter(Boolean);
  const modelLabel =
    typeof obj.modelLabel === 'string' ? obj.modelLabel : modelParts.length > 0 ? modelParts.join(' · ') : undefined;
  const timing =
    obj.timing && typeof obj.timing === 'object' && !Array.isArray(obj.timing)
      ? (obj.timing as Record<string, unknown>)
      : undefined;
  const durationMs =
    typeof obj.durationMs === 'number'
      ? obj.durationMs
      : typeof timing?.durationMs === 'number'
        ? timing.durationMs
        : undefined;
  const req =
    obj.request && typeof obj.request === 'object' && !Array.isArray(obj.request)
      ? (obj.request as Record<string, unknown>)
      : undefined;
  const reqInput =
    req?.input && typeof req.input === 'object' && !Array.isArray(req.input)
      ? (req.input as Record<string, unknown>)
      : undefined;
  const userMessageId =
    typeof obj.userMessageId === 'string'
      ? obj.userMessageId
      : typeof reqInput?.messageId === 'string'
        ? reqInput.messageId
        : undefined;
  const reasoningText =
    typeof obj.reasoningText === 'string'
      ? obj.reasoningText
      : typeof obj.reasoning === 'string'
        ? obj.reasoning
        : undefined;
  const steps = Array.isArray(obj.steps)
    ? obj.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
        .map((s, idx) => ({
          id: typeof s.id === 'string' ? s.id : `step-${idx}`,
          title:
            typeof s.title === 'string'
              ? s.title
              : typeof s.label === 'string'
                ? s.label
                : typeof s.name === 'string'
                  ? s.name
                  : 'Step',
          status: typeof s.status === 'string' ? s.status : 'failed',
          summary: typeof s.summary === 'string' ? s.summary : undefined,
        }))
    : undefined;
  const stepNotes: MobileRunStepNote[] = [];
  if (Array.isArray(obj.stepNotes)) {
    for (let i = 0; i < obj.stepNotes.length; i += 1) {
      const n = obj.stepNotes[i];
      if (!n || typeof n !== 'object' || Array.isArray(n)) continue;
      const row = n as Record<string, unknown>;
      const noteText = typeof row.text === 'string' ? row.text.trim() : '';
      if (!noteText) continue;
      stepNotes.push({
        id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `note-${i}`,
        text: noteText,
        createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
        afterStepCount: typeof row.afterStepCount === 'number' ? row.afterStepCount : 0,
      });
    }
  }
  const reqOrigin =
    req?.origin && typeof req.origin === 'object' && !Array.isArray(req.origin)
      ? (req.origin as Record<string, unknown>)
      : undefined;
  const startedAt =
    typeof obj.startedAt === 'number' ? obj.startedAt : typeof obj.createdAt === 'number' ? obj.createdAt : undefined;
  const trigger = normalizeMessageTriggerMeta(obj.trigger) ?? deriveMessageTriggerMeta(obj.request);
  const triggerKind =
    typeof obj.triggerKind === 'string' && obj.triggerKind.trim()
      ? obj.triggerKind.trim()
      : typeof req?.trigger === 'string' && req.trigger.trim()
        ? req.trigger.trim()
        : trigger?.kind;
  const scheduleId =
    typeof obj.scheduleId === 'string' && obj.scheduleId.trim()
      ? obj.scheduleId.trim()
      : typeof reqOrigin?.scheduleId === 'string' && reqOrigin.scheduleId.trim()
        ? reqOrigin.scheduleId.trim()
        : (trigger?.kind === 'schedule' || trigger?.kind === 'schedule_trial') && trigger.sourceId
          ? trigger.sourceId
          : undefined;
  const retryable =
    typeof obj.retryable === 'boolean' ? obj.retryable : triggerKind ? triggerKind === 'bot_message' : true;
  const source = obj.source === 'live' ? 'live' : 'hydrated';
  return {
    runId,
    status,
    error,
    ...(asErrorDetail(obj.errorDetail) ? { errorDetail: asErrorDetail(obj.errorDetail) } : {}),
    ...(typeof startedAt === 'number' ? { startedAt } : {}),
    ...(typeof obj.endedAt === 'number' ? { endedAt: obj.endedAt } : {}),
    ...(typeof durationMs === 'number' ? { durationMs } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(reasoningText ? { reasoningText } : {}),
    ...(steps && steps.length > 0 ? { steps } : {}),
    ...(stepNotes.length > 0 ? { stepNotes } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(trigger ? { trigger } : {}),
    ...(triggerKind ? { triggerKind } : {}),
    ...(scheduleId ? { scheduleId } : {}),
    retryable,
    source,
  };
}

import { parseInlineSpans, type InlineMarkdownSpan } from './inlineMarkdownSpans';
import { parseRichBlocks, type RichContentBlock, type RichListItem } from './richMarkdownBlocks';
export { parseInlineSpans, parseRichBlocks, type InlineMarkdownSpan, type RichContentBlock, type RichListItem };

/**
 * Pure-TS inline Markdown tokenizer supporting bold, italic, strikethrough,
 * inline math (`$...$`), inline code, and safe https/http links without
 * external native dependencies.
 */
export function stripOuterInlineMarkdown(label: string): string {
  let text = label.trim();
  for (let i = 0; i < 3; i += 1) {
    if (text.length >= 2 && text.startsWith('`') && text.endsWith('`') && !text.slice(1, -1).includes('`')) {
      text = text.slice(1, -1).trim();
    } else if (text.length >= 4 && text.startsWith('**') && text.endsWith('**')) {
      text = text.slice(2, -2).trim();
    } else if (text.length >= 4 && text.startsWith('~~') && text.endsWith('~~')) {
      text = text.slice(2, -2).trim();
    } else if (text.length >= 2 && text.startsWith('*') && text.endsWith('*') && !text.startsWith('**')) {
      text = text.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return text;
}

/**
 * Maps a normalized TideHand internal route (`flows/id`, `flows/id/runs/runId`,
 * `bots/id`, `groups/id`, `runs/id`, `settings[/section]`) to an Expo Router href.
 */
export function resolveMobileInternalRouteHref(internalRoute: string): string | null {
  const cleaned = internalRoute
    .trim()
    .replace(/^#?\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) return null;
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;

  if (segments[0] === 'settings') {
    const settingsTarget = resolveMobileSettingsTarget(cleaned);
    if (!settingsTarget) return null;
    return settingsTarget.kind === 'mobile_settings' ? settingsTarget.route : '/(tabs)/settings';
  }
  if (segments[0] === 'bots' && segments.length === 2) {
    return `/bots/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'groups' && segments.length === 2) {
    return `/groups/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'flows' && segments.length === 2) {
    return `/flows/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'flows' && segments.length === 4 && segments[2] === 'runs') {
    return `/flows/${encodeURIComponent(segments[1]!)}/runs/${encodeURIComponent(segments[3]!)}`;
  }
  if (segments[0] === 'runs' && segments.length === 2) {
    return '/(tabs)/flows';
  }
  return null;
}

export interface MobileConversationSearchHit {
  sessionId: string;
  messageId?: string;
  snippet: string;
  title?: string;
}

/**
 * Normalizes both nested host search results (`{ session, message }`) and
 * pre-flattened search hit records into a uniform mobile search hit array.
 */
export function normalizeConversationSearchHits(raw: unknown): MobileConversationSearchHit[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown } | null)?.items)
      ? (raw as { items: unknown[] }).items
      : Array.isArray((raw as { results?: unknown } | null)?.results)
        ? (raw as { results: unknown[] }).results
        : [];

  const hits: MobileConversationSearchHit[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const nestedSession =
      item.session && typeof item.session === 'object' ? (item.session as Record<string, unknown>) : undefined;
    const nestedMessage =
      item.message && typeof item.message === 'object' ? (item.message as Record<string, unknown>) : undefined;

    const sessionId =
      typeof item.sessionId === 'string' && item.sessionId
        ? item.sessionId
        : typeof nestedSession?.id === 'string' && nestedSession.id
          ? nestedSession.id
          : '';
    if (!sessionId) continue;

    const messageId =
      typeof item.messageId === 'string' && item.messageId
        ? item.messageId
        : typeof nestedMessage?.id === 'string' && nestedMessage.id
          ? nestedMessage.id
          : undefined;
    const title =
      typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : typeof nestedSession?.title === 'string' && nestedSession.title.trim()
          ? nestedSession.title.trim()
          : undefined;
    const snippetSource =
      typeof item.snippet === 'string' && item.snippet.trim()
        ? item.snippet.trim()
        : typeof nestedMessage?.text === 'string' && nestedMessage.text.trim()
          ? nestedMessage.text.trim()
          : (title ?? '');

    hits.push({
      sessionId,
      ...(messageId ? { messageId } : {}),
      ...(title ? { title } : {}),
      snippet: snippetSource,
    });
  }
  return hits;
}

const MAX_STEER_OUTBOX_ENTRIES = 64;

const UNCERTAIN_DELIVERY_ERROR_CODES = new Set([
  'TRANSPORT_CLOSED',
  'TRANSPORT_ABORTED',
  'TRANSPORT_DISCONNECTED',
  'SESSION_CLOSED',
  'RPC_TIMEOUT',
  'TIMEOUT',
  'REMOTE_RESULT_UNKNOWN',
  'HOST_OFFLINE',
  'REMOTE_HOST_OFFLINE',
  'REMOTE_OFFLINE',
  'RELAY_UNAVAILABLE',
  'NETWORK_ERROR',
  'SOCKET_CLOSED',
  'CONNECTION_CLOSED',
  'CONNECTION_LOST',
  'DISCONNECTED',
  'RECONNECTING',
  'NOT_CONNECTED',
  'SERVICE_UNAVAILABLE',
  'UNAVAILABLE',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'RELAY_CONNECT_TIMEOUT',
  'CONNECT_TIMEOUT',
  'HANDSHAKE_TIMEOUT',
  'LAN_CONNECT_TIMEOUT',
  'OVERLAY_CONNECT_TIMEOUT',
]);

/**
 * Returns `true` when an RPC failure leaves delivery outcome uncertain (transport
 * drop, timeout, offline, `REMOTE_RESULT_UNKNOWN`, or untyped errors lacking a
 * structured host RPC `code`), and `false` for deterministic host-rejected errors.
 */
export function isUncertainDeliveryError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim()) {
      return UNCERTAIN_DELIVERY_ERROR_CODES.has(rawCode.trim().toUpperCase());
    }
  }
  return true;
}

/**
 * Deterministic idempotent BOT conversation controller for Mobile (M09).
 *
 * Guarantees:
 * - Reuses the exact same `requestId` across weak-network retries (`AC-M09-4`);
 * - Accumulates `run.delta` / `run.step` / `run.settled` in seq order;
 * - Supports live `steerCapability` probe, `steerActive`, `promoteQueuedToSteer`
 *   with explicit `steered` vs `queued` feedback, and 60s `lockQueuedEdit` lock;
 * - Sends `runs.cancel` over the high-priority `control` lane.
 */
export function createBotChatController(
  client: RemoteRpcClient,
  makeId: () => string = () => `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  const outbox = new Map<
    string,
    {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      contextRefs?: StructuredContextRef[];
      requestId: string;
    }
  >();
  const editOutbox = new Map<string, string>();
  const steerOutbox = new Map<string, string>();
  const activeRuns = new Map<string, MobileActiveRunStream>();
  const inFlightCatchUps = new Map<string, Promise<MobileActiveRunStream | undefined>>();
  const listeners = new Set<(caughtUpRunId?: string) => void>();

  const emit = (caughtUpRunId?: string) => {
    for (const fn of listeners) fn(caughtUpRunId);
  };

  function cloneStream(stream: MobileActiveRunStream): MobileActiveRunStream {
    return {
      ...stream,
      steps: [...stream.steps],
      ...(stream.stepNotes ? { stepNotes: [...stream.stepNotes] } : {}),
      ...(stream.uiBlocks ? { uiBlocks: [...stream.uiBlocks] } : {}),
    };
  }

  function applyRunEventToStream(
    current: MobileActiveRunStream,
    seq: number,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    reduceRunEventToStream(current, seq, type, payload, asErrorDetail);
  }

  function isTerminalStatus(status: string | undefined): boolean {
    return isTerminalRunStatus(status);
  }

  function applyAuthoritativeRunSnapshot(
    current: MobileActiveRunStream,
    raw: Record<string, unknown>,
  ): MobileActiveRunStream {
    const next = cloneStream(current);
    if (typeof raw.status === 'string' && raw.status.trim()) {
      next.status = raw.status.trim();
    }
    const incomingLastSeq = typeof raw.lastSeq === 'number' ? raw.lastSeq : undefined;
    const isNewerSnapshot = incomingLastSeq !== undefined && incomingLastSeq > next.lastSeq;
    if (isNewerSnapshot) {
      next.lastSeq = incomingLastSeq;
    }
    let normalizedNotes: MobileRunStepNote[] | undefined;
    if (Array.isArray(raw.stepNotes)) {
      const parsed: MobileRunStepNote[] = [];
      for (let i = 0; i < raw.stepNotes.length; i += 1) {
        const item = raw.stepNotes[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const row = item as Record<string, unknown>;
        const text = typeof row.text === 'string' ? row.text.trim() : '';
        if (!text) continue;
        parsed.push({
          id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `note-${i}`,
          text,
          createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
          afterStepCount: typeof row.afterStepCount === 'number' ? row.afterStepCount : 0,
        });
      }
      if (parsed.length > 0) normalizedNotes = parsed;
    }
    const notesAdvanced = didStepNotesAdvance(next.stepNotes, normalizedNotes);
    if (normalizedNotes && (notesAdvanced || normalizedNotes.length >= (next.stepNotes?.length ?? 0))) {
      next.stepNotes = mergeMobileStepNotes(next.stepNotes, normalizedNotes);
    }
    if (typeof raw.text === 'string' && (raw.text.length >= next.text.length || (isNewerSnapshot && notesAdvanced))) {
      next.text = raw.text;
    }
    if (typeof raw.reasoning === 'string' && raw.reasoning.length >= next.reasoningText.length) {
      next.reasoningText = raw.reasoning;
    }
    if (typeof raw.error === 'string' && raw.error.trim()) {
      next.error = raw.error.trim();
    }
    const detail = asErrorDetail(raw.errorDetail);
    if (detail) {
      next.errorDetail = detail;
    }
    if (raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)) {
      const stepResults = (raw.result as Record<string, unknown>).stepResults;
      if (stepResults && typeof stepResults === 'object' && !Array.isArray(stepResults)) {
        next.stepResults = stepResults as Record<string, FlowStepExecutionState>;
      }
    }
    if (Array.isArray(raw.steps) && raw.steps.length >= next.steps.length) {
      next.steps = raw.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s, idx) => ({
          id: typeof s.id === 'string' ? s.id : `step-${idx}`,
          title:
            typeof s.title === 'string' && s.title.trim()
              ? s.title
              : typeof s.label === 'string' && s.label.trim()
                ? s.label
                : typeof s.name === 'string' && s.name.trim()
                  ? s.name
                  : `Step ${idx + 1}`,
          status: typeof s.status === 'string' ? s.status : 'confirmed',
          summary: typeof s.summary === 'string' ? s.summary : undefined,
        }));
    }
    if (typeof raw.endedAt === 'number') {
      next.endedAt = raw.endedAt;
    } else if (isTerminalStatus(next.status) && next.endedAt === undefined) {
      next.endedAt = Date.now();
    }
    const meta = extractRunTriggerMetadata(raw);
    if (!next.trigger && meta.trigger) next.trigger = meta.trigger;
    if (next.startedAt === undefined && meta.startedAt !== undefined) next.startedAt = meta.startedAt;
    return next;
  }

  async function catchUpRunInternal(runId: string): Promise<MobileActiveRunStream | undefined> {
    const existingPromise = inFlightCatchUps.get(runId);
    if (existingPromise) return existingPromise;
    const task = (async () => {
      const initial = activeRuns.get(runId);
      let cursor = initial?.lastSeq ?? 0;
      await client.subscribe([`run:${runId}`]).catch(() => {});

      const latest = activeRuns.get(runId);
      let current: MobileActiveRunStream = latest
        ? cloneStream(latest)
        : {
            runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: cursor,
          };

      const PAGE_LIMIT = 500;
      const MAX_PAGES = 4;

      for (let page = 0; page < MAX_PAGES; page++) {
        const events = await client.invoke<Array<{ seq?: number; type?: string; payload?: Record<string, unknown> }>>(
          'runs.events',
          { runId, afterSeq: cursor, limit: PAGE_LIMIT },
        );
        if (!Array.isArray(events) || events.length === 0) break;
        let maxSeqInPage = cursor;
        for (const item of events) {
          const seq = typeof item.seq === 'number' ? item.seq : 0;
          if (seq > maxSeqInPage) maxSeqInPage = seq;
          if (seq > 0 && seq <= current.lastSeq) continue;
          applyRunEventToStream(current, seq, item.type ?? '', item.payload ?? {});
        }
        if (isTerminalStatus(current.status)) break;
        if (events.length < PAGE_LIMIT || maxSeqInPage <= cursor) break;
        cursor = maxSeqInPage;
      }

      // Whenever the event catch-up finishes without seeing a terminal event (e.g., 1000+ events
      // exceeding MAX_PAGES, legacy hosts capping at 200 events, or host crash recovery marking
      // `interrupted` without emitting a `settled` event), reconcile against authoritative `runs.get`.
      if (!isTerminalStatus(current.status)) {
        const snapshot = await client.invoke<Record<string, unknown> | null>('runs.get', { runId }).catch(() => null);
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
          current = applyAuthoritativeRunSnapshot(current, snapshot);
        }
      }

      activeRuns.set(runId, current);
      emit(runId);
      return current;
    })();
    inFlightCatchUps.set(runId, task);
    try {
      return await task;
    } finally {
      if (inFlightCatchUps.get(runId) === task) {
        inFlightCatchUps.delete(runId);
      }
    }
  }

  const unsubscribeEvents = client.onTopicEvent((ev) => {
    if (!ev.topic.startsWith('run:')) return;
    if (ev.type === 'run.usage') return;
    const runId = ev.topic.slice(4);
    const existing = activeRuns.get(runId);
    if (existing && ev.seq > 0 && ev.seq <= existing.lastSeq) return;

    // If a coalesced delta frame overlaps with a hydrated snapshot cursor (`fromSeq <= lastSeq < seq`),
    // avoid blind string concatenation and replay exact un-coalesced events after `lastSeq`.
    const isCoalescedDelta =
      ev.type === 'delta' || ev.type === 'run.delta' || ev.type === 'reasoning_delta' || ev.type === 'run.reasoning';
    const fromSeq = typeof ev.payload.fromSeq === 'number' ? ev.payload.fromSeq : undefined;
    if (
      isCoalescedDelta &&
      existing &&
      existing.lastSeq > 0 &&
      fromSeq !== undefined &&
      fromSeq <= existing.lastSeq &&
      ev.seq > existing.lastSeq
    ) {
      void catchUpRunInternal(runId).catch(() => {});
      return;
    }

    const current: MobileActiveRunStream = existing
      ? cloneStream(existing)
      : {
          runId,
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 0,
        };
    applyRunEventToStream(current, ev.seq, ev.type, ev.payload);
    activeRuns.set(runId, current);
    emit();
  });

  return {
    subscribe(listener: (caughtUpRunId?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    getActiveRun(runId: string): MobileActiveRunStream | undefined {
      return activeRuns.get(runId);
    },

    /**
     * Seeds or merges a host-hydrated active run snapshot without rewinding a newer local
     * stream cursor (`lastSeq`), mutating prior snapshots, or resurrecting settled runs.
     */
    seedActiveRun(snapshot: MobileActiveRunStream): MobileActiveRunStream {
      const { merged, changed } = mergeHydratedActiveRunStream(activeRuns.get(snapshot.runId), snapshot, cloneStream);
      if (changed) {
        activeRuns.set(snapshot.runId, merged);
        emit();
      }
      return merged;
    },

    listActiveRunIds(): string[] {
      return [...activeRuns.values()].filter((run) => ACTIVE_BOT_RUN_STATUSES.has(run.status)).map((run) => run.runId);
    },

    /**
     * Replays missed run events after a reconnect or coalesced overlap using the
     * persisted `lastSeq` cursor (`AC-M15-1`), keeping order strict and avoiding duplicates.
     */
    async catchUpRun(runId: string): Promise<MobileActiveRunStream | undefined> {
      return catchUpRunInternal(runId);
    },

    /**
     * Reconciles a run's cached stream state with an authoritative host snapshot (e.g. from
     * `runs.get` or `flows.history`), ensuring already-terminal runs never linger in `running`.
     */
    reconcileRunSnapshot(runId: string, raw: Record<string, unknown>): MobileActiveRunStream {
      const existing = activeRuns.get(runId) ?? {
        runId,
        status: 'running',
        text: '',
        reasoningText: '',
        steps: [],
        lastSeq: 0,
      };
      const merged = applyAuthoritativeRunSnapshot(existing, raw);
      activeRuns.set(runId, merged);
      emit(runId);
      return merged;
    },

    async listBots(): Promise<MobileBotSummary[]> {
      return client.invoke<MobileBotSummary[]>('bots.list', { includeArchived: false });
    },

    async listConversations(botId: string, options?: { subscribe?: boolean }): Promise<MobileConversationItem[]> {
      if (options?.subscribe !== false) {
        await client.subscribe([`bot:${botId}:sessions`]);
      }
      return client.invoke<MobileConversationItem[]>('conversations.list', { botId });
    },

    async createConversation(
      botId: string,
      title?: string,
      options?: { modelOverride?: Record<string, unknown> },
    ): Promise<MobileConversationItem> {
      return client.invoke<MobileConversationItem>('conversations.create', {
        botId,
        ...(title ? { title } : {}),
        ...(options?.modelOverride ? { modelOverride: options.modelOverride } : {}),
      });
    },

    async listModels(): Promise<MobileModelCatalog> {
      const raw = await client.invoke<Partial<MobileModelCatalog>>('models.list', {});
      return {
        connections: Array.isArray(raw?.connections) ? raw.connections : [],
        models: Array.isArray(raw?.models) ? raw.models : [],
        routes: Array.isArray(raw?.routes) ? raw.routes : [],
        selection: raw?.selection,
        botSelection: raw?.botSelection,
        botInheritsFlow: raw?.botInheritsFlow,
      };
    },

    async loadPage(
      botId: string,
      sessionId: string,
      beforeSeq?: number,
      limit = 30,
      ifNoneMatch?: string,
    ): Promise<{
      messages: MobileChatMessage[];
      nextBeforeSeq?: number;
      hasMore: boolean;
      etag?: string;
      unchanged?: boolean;
    }> {
      const raw = await client.invoke<{
        unchanged?: boolean;
        etag?: string;
        items?: MobileChatMessage[];
        messages?: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore?: boolean;
      }>('conversations.page', {
        botId,
        sessionId,
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(beforeSeq === undefined && ifNoneMatch ? { ifNoneMatch } : {}),
      });
      if (raw?.unchanged === true) {
        return {
          messages: [],
          hasMore: false,
          etag: raw.etag ?? ifNoneMatch,
          unchanged: true,
        };
      }
      const rawMessages = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.messages) ? raw.messages : [];
      const messages = normalizeMobileChatMessages(rawMessages);
      const nextBeforeSeq = typeof raw?.nextBeforeSeq === 'number' ? raw.nextBeforeSeq : undefined;
      return {
        messages,
        nextBeforeSeq,
        hasMore: Boolean(raw?.hasMore || nextBeforeSeq !== undefined),
        ...(typeof raw?.etag === 'string' ? { etag: raw.etag } : {}),
      };
    },

    /**
     * Opens a BOT in a single composite RPC (`conversations.openBot` under `delta-sync-v1`),
     * falling back to `conversations.list` + `conversations.page` on older hosts.
     */
    async openBot(
      botId: string,
      sessionId?: string,
      limit = 30,
      options?: { ifNoneMatch?: string; ifNoneMatchSessionId?: string },
    ): Promise<{
      sessions: MobileConversationItem[];
      activeSessionId?: string;
      activeRuns?: MobileHydratedActiveRun[];
      latestFailedRun?: MobileFailedRunSummary | null;
      pageUnchanged?: boolean;
      etag?: string;
      page?: {
        messages: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore: boolean;
        etag?: string;
      };
    }> {
      if (client.hasNegotiatedCapability('delta-sync-v1')) {
        try {
          const raw = await client.invoke<RawOpenBotPayload<MobileConversationItem, MobileChatMessage>>(
            'conversations.openBot',
            {
              botId,
              ...(sessionId ? { sessionId } : {}),
              limit,
              ...(options?.ifNoneMatch ? { ifNoneMatch: options.ifNoneMatch } : {}),
              ...(options?.ifNoneMatch && options?.ifNoneMatchSessionId
                ? { ifNoneMatchSessionId: options.ifNoneMatchSessionId }
                : {}),
            },
          );
          const normalized = normalizeOpenBotResponse(
            raw,
            options?.ifNoneMatch,
            normalizeActiveBotRuns,
            normalizeMobileFailedRunSummary,
          );
          if (normalized.page) {
            normalized.page = {
              ...normalized.page,
              messages: normalizeMobileChatMessages(normalized.page.messages),
            };
          }
          return normalized;
        } catch {
          // Graceful fallback to legacy 2-step load below.
        }
      }

      const sessions = await this.listConversations(botId);
      const target =
        (sessionId ? sessions.find((c) => c.id === sessionId) : undefined) ??
        (sessionId ? { id: sessionId, botId, title: 'Session' } : sessions[0]);
      if (!target) return { sessions };
      const page = await this.loadPage(botId, target.id, undefined, limit);
      return {
        sessions,
        activeSessionId: target.id,
        page,
      };
    },

    /**
     * Sends a message with deterministic `requestId`. Passing `draftKey` lets
     * retries after dropped RPC responses reuse the exact same `requestId`.
     */
    async sendMessage(params: {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      clientContext?: MobileClientContext;
      contextRefs?: StructuredContextRef[];
      draftKey?: string;
      requestId?: string;
    }): Promise<{ runId?: string; messageId?: string; requestId: string; resolvedAttentionId?: string }> {
      const key = params.requestId ?? params.draftKey ?? `${params.botId}:${params.sessionId}:${params.text}`;
      let entry = outbox.get(key);
      if (!entry) {
        entry = {
          botId: params.botId,
          sessionId: params.sessionId,
          text: params.text,
          attachmentIds: params.attachmentIds,
          contextRefs: params.contextRefs,
          requestId: params.requestId ?? makeId(),
        };
        outbox.set(key, entry);
      }

      const includeClientContext = Boolean(
        params.clientContext && client.hasNegotiatedCapability(MOBILE_CONTEXT_CAPABILITY),
      );
      const result = await client.invoke<{ runId?: string; messageId?: string; resolvedAttentionId?: string }>(
        'conversations.send',
        {
          botId: entry.botId,
          sessionId: entry.sessionId,
          text: entry.text,
          requestId: entry.requestId,
          ...(entry.attachmentIds?.length ? { attachmentIds: entry.attachmentIds } : {}),
          ...(includeClientContext ? { clientContext: params.clientContext } : {}),
          ...(entry.contextRefs?.length ? { contextRefs: entry.contextRefs } : {}),
        },
      );

      outbox.delete(key);
      if (result?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${result.runId}`]).catch(() => {});
      }
      return { ...result, requestId: entry.requestId };
    },

    async cancelRun(runId: string): Promise<unknown> {
      return client.invoke('runs.cancel', { runId });
    },

    async lockQueuedEdit(runId: string, locked: boolean): Promise<unknown> {
      return client.invoke('runs.lockQueuedEdit', { runId, locked });
    },

    async updateQueued(runId: string, text: string): Promise<unknown> {
      return client.invoke('runs.updateQueued', { runId, text });
    },

    async reorderQueued(botId: string, sessionId: string, runIds: string[]): Promise<unknown> {
      return client.invoke('runs.reorderQueued', { botId, sessionId, runIds });
    },

    async promoteQueuedToSteer(runId: string): Promise<unknown> {
      return client.invoke('runs.promoteQueuedToSteer', { runId });
    },

    async resumePausedQueue(runId: string): Promise<unknown> {
      return client.invoke('runs.resumePausedQueue', { runId });
    },

    async renameConversation(
      botId: string,
      sessionId: string,
      title: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.rename', {
        botId,
        sessionId,
        title,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async archiveConversation(
      botId: string,
      sessionId: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.archive', {
        botId,
        sessionId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async setConversationPinned(
      botId: string,
      sessionId: string,
      pinned: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPinned', {
        botId,
        sessionId,
        pinned,
      });
    },

    async markConversationRead(
      botId: string,
      sessionId: string,
    ): Promise<{ lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined> {
      return client.invoke<{ lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined>(
        'conversations.markRead',
        { botId, sessionId },
      );
    },

    async setConversationPlanMode(
      botId: string,
      sessionId: string,
      enabled: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPlanMode', {
        botId,
        sessionId,
        enabled,
      });
    },

    async setConversationModelOverride(
      botId: string,
      sessionId: string,
      selection: Record<string, unknown> | null,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setModelOverride', {
        botId,
        sessionId,
        selection,
      });
    },

    async exportConversationMarkdown(
      botId: string,
      sessionId: string,
    ): Promise<{ fileName: string; markdown: string }> {
      return client.invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
        botId,
        sessionId,
        includeSteps: true,
      });
    },

    async deleteConversationPreview(
      botId: string,
      sessionId: string,
    ): Promise<{
      version?: number;
      messages?: number;
      messageCount?: number;
      runCount?: number;
      activeRunCount?: number;
    }> {
      return client.invoke('conversations.deletePreview', { botId, sessionId });
    },

    async deleteConversation(botId: string, sessionId: string, expectedVersion?: number): Promise<void> {
      let resolvedVersion = expectedVersion;
      if (resolvedVersion === undefined) {
        const preview = await client.invoke<{ version?: number }>('conversations.deletePreview', {
          botId,
          sessionId,
        });
        resolvedVersion = preview?.version;
      }
      await client.invoke('conversations.delete', {
        botId,
        sessionId,
        ...(resolvedVersion !== undefined ? { expectedVersion: resolvedVersion } : {}),
        confirmed: true,
        confirmedHighRisk: true,
      });
    },

    async searchConversations(
      botId: string,
      query: string,
    ): Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>> {
      const raw = await client.invoke<unknown>('conversations.search', { botId, query });
      return normalizeConversationSearchHits(raw);
    },

    async retryMessage(
      botId: string,
      sessionId: string,
      messageId?: string,
      runId?: string,
    ): Promise<{ runId?: string }> {
      const res = await client.invoke<{ runId?: string }>('conversations.retry', {
        botId,
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(runId ? { runId } : {}),
        requestId: makeId(),
      });
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {});
      }
      return res ?? {};
    },

    async editAndResend(
      botId: string,
      sessionId: string,
      messageId: string,
      text: string,
    ): Promise<{ runId?: string }> {
      const outboxKey = `${botId}:${sessionId}:${messageId}:${text}`;
      let reqId = editOutbox.get(outboxKey);
      if (!reqId) {
        reqId = makeId();
        editOutbox.set(outboxKey, reqId);
      }
      const res = await client.invoke<{ runId?: string }>('conversations.editAndResend', {
        botId,
        sessionId,
        messageId,
        text,
        requestId: reqId,
      });
      editOutbox.delete(outboxKey);
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {});
      }
      return res ?? {};
    },

    async steerOrQueue(params: {
      botId: string;
      sessionId: string;
      runId?: string;
      text: string;
      requestId?: string;
    }): Promise<NormalizedSteerDelivery<SteerFallbackReason | string> & { messageId?: string }> {
      const cap = await client
        .invoke<{ mode?: string; supported?: boolean }>('runs.steerCapability', {
          botId: params.botId,
          sessionId: params.sessionId,
        })
        .catch(() => ({ mode: 'queue-only', supported: false }));

      if (cap?.mode === 'native' || cap?.mode === 'reported' || cap?.supported === true) {
        const steerKey = params.requestId ?? `${params.botId}:${params.sessionId}:${params.text}`;
        let reqId = params.requestId ?? steerOutbox.get(steerKey);
        if (!reqId) {
          reqId = makeId();
          if (steerOutbox.size >= MAX_STEER_OUTBOX_ENTRIES) {
            const oldestKey = steerOutbox.keys().next().value;
            if (oldestKey !== undefined) steerOutbox.delete(oldestKey);
          }
          steerOutbox.set(steerKey, reqId);
        }
        let res:
          | {
              delivery?: string;
              runId?: string;
              messageId?: string;
              resolvedAttentionId?: string;
              reason?: SteerFallbackReason | string;
            }
          | undefined;
        try {
          res = await client.invoke<
            | {
                delivery?: string;
                runId?: string;
                messageId?: string;
                resolvedAttentionId?: string;
                reason?: SteerFallbackReason | string;
              }
            | undefined
          >('runs.steerActive', {
            botId: params.botId,
            sessionId: params.sessionId,
            ...(params.runId ? { runId: params.runId } : {}),
            text: params.text,
            requestId: reqId,
          });
        } catch (err) {
          if (!isUncertainDeliveryError(err)) {
            steerOutbox.delete(steerKey);
          }
          throw err;
        }
        steerOutbox.delete(steerKey);
        if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
          void client.subscribe([`run:${res.runId}`]).catch(() => {});
        }
        const normalized = normalizeSteerDeliveryResult(res);
        return typeof res?.messageId === 'string' ? { ...normalized, messageId: res.messageId } : normalized;
      }

      const sent = await this.sendMessage({
        botId: params.botId,
        sessionId: params.sessionId,
        text: params.text,
        ...(params.requestId ? { requestId: params.requestId } : {}),
      });
      const normalized = normalizeSteerDeliveryResult({
        delivery: 'queued',
        runId: sent.runId,
        resolvedAttentionId: sent.resolvedAttentionId,
      });
      return typeof sent.messageId === 'string' ? { ...normalized, messageId: sent.messageId } : normalized;
    },

    async selectModel(botId: string, selection: Record<string, unknown>, expectedVersion?: number) {
      return client.invoke('remote.botSelectModel', {
        botId,
        selection,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },

    dispose() {
      unsubscribeEvents();
      listeners.clear();
    },
  };
}
