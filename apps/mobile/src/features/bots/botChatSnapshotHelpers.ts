import {
  deriveMessageTriggerMeta,
  isTerminalRunStatus,
  normalizeMessageTriggerMeta,
  type FlowStepExecutionState,
} from '@tidehand/remote-protocol';
import type {
  MobileActiveRunStream,
  MobileChatMessage,
  MobileConversationSearchHit,
  MobileFailedRunSummary,
  MobileRunErrorDetail,
} from './botChatTypes';
import { resolveMobileSettingsTarget } from './controlAndInsightsStore';
import { normalizeMobileChatMessage } from './normalizeMobileChatMessage';
import { extractMobileSubagentMeta } from './subagentStepMeta';
import {
  didStepNotesAdvance,
  extractRunTriggerMetadata,
  mergeMobileStepNotes,
  parseMobileStepNotes,
  resolveMobileSnapshotToolPreparing,
} from './run-event-reducer';

export function asMobileRunErrorDetail(raw: unknown): MobileRunErrorDetail | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as MobileRunErrorDetail;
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
        .map((s, idx) => {
          const subagent = extractMobileSubagentMeta(s.subagent);
          const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : undefined;
          const error = typeof s.error === 'string' && s.error.trim() ? s.error.trim() : undefined;
          const errorDetail =
            typeof s.errorDetail === 'string' && s.errorDetail.trim() ? s.errorDetail.trim() : undefined;
          return {
            id: typeof s.id === 'string' ? s.id : `step-${idx}`,
            ...(name ? { name } : {}),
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
            ...(error ? { error } : {}),
            ...(errorDetail ? { errorDetail } : {}),
            ...(subagent ? { subagent } : {}),
          };
        })
    : undefined;
  const stepNotes = parseMobileStepNotes(obj.stepNotes) ?? [];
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
    reqOrigin?.delegationWakeup !== true &&
    (typeof obj.retryable === 'boolean' ? obj.retryable : triggerKind ? triggerKind === 'bot_message' : true);
  const source = obj.source === 'live' ? 'live' : 'hydrated';
  const errorDetail = asMobileRunErrorDetail(obj.errorDetail);
  return {
    runId,
    status,
    error,
    errorDismissed: obj.errorDismissed === true,
    ...(errorDetail ? { errorDetail } : {}),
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

/**
 * Pure-TS inline Markdown tokenizer helper stripping symmetric outer emphasis/code markers.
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

export function cloneActiveRunStream(stream: MobileActiveRunStream): MobileActiveRunStream {
  return {
    ...stream,
    steps: [...stream.steps],
    ...(stream.stepNotes ? { stepNotes: [...stream.stepNotes] } : {}),
    ...(stream.toolPreparing ? { toolPreparing: { ...stream.toolPreparing } } : {}),
    ...(stream.uiBlocks ? { uiBlocks: [...stream.uiBlocks] } : {}),
    ...(stream.steeredInputs ? { steeredInputs: [...stream.steeredInputs] } : {}),
  };
}

export function applyAuthoritativeRunSnapshot(
  current: MobileActiveRunStream,
  raw: Record<string, unknown>,
): MobileActiveRunStream {
  const next = cloneActiveRunStream(current);
  const incomingLastSeq = typeof raw.lastSeq === 'number' ? raw.lastSeq : undefined;
  const meta = extractRunTriggerMetadata(raw);

  // Match mergeHydratedActiveRunStream: never let a stale lower-seq snapshot overwrite
  // newer text, reasoning, status, steps, stepNotes, or uiBlocks; only backfill missing metadata.
  if (incomingLastSeq !== undefined && next.lastSeq !== undefined && incomingLastSeq < next.lastSeq) {
    if (!next.trigger && meta.trigger) next.trigger = meta.trigger;
    if (next.startedAt === undefined && meta.startedAt !== undefined) next.startedAt = meta.startedAt;
    return next;
  }

  const isNewerSnapshot = incomingLastSeq !== undefined && incomingLastSeq > next.lastSeq;
  const isSettledCurrent = next.endedAt !== undefined || isTerminalRunStatus(next.status);
  const textProtectedByReplacement =
    next.textReplacedSeq !== undefined && (incomingLastSeq === undefined || incomingLastSeq <= next.textReplacedSeq);

  if (typeof raw.status === 'string' && raw.status.trim()) {
    const candidateStatus = raw.status.trim();
    if (!isTerminalRunStatus(next.status) || isTerminalRunStatus(candidateStatus)) {
      next.status = candidateStatus;
    }
  }
  if (isNewerSnapshot) {
    next.lastSeq = incomingLastSeq;
  }
  const normalizedNotes = parseMobileStepNotes(raw.stepNotes);
  const notesAdvanced = didStepNotesAdvance(next.stepNotes, normalizedNotes);
  if (normalizedNotes && (notesAdvanced || normalizedNotes.length >= (next.stepNotes?.length ?? 0))) {
    next.stepNotes = mergeMobileStepNotes(next.stepNotes, normalizedNotes);
  }
  if (
    typeof raw.text === 'string' &&
    !textProtectedByReplacement &&
    !(isSettledCurrent && !isNewerSnapshot) &&
    (isNewerSnapshot || raw.text.length >= next.text.length)
  ) {
    next.text = raw.text;
  }
  if (
    typeof raw.reasoning === 'string' &&
    !textProtectedByReplacement &&
    !(isSettledCurrent && !isNewerSnapshot) &&
    (isNewerSnapshot || raw.reasoning.length >= next.reasoningText.length)
  ) {
    next.reasoningText = raw.reasoning;
  }
  if (typeof raw.error === 'string' && raw.error.trim()) {
    next.error = raw.error.trim();
  }
  const detail = asMobileRunErrorDetail(raw.errorDetail);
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
      .map((s, idx) => {
        const subagent = extractMobileSubagentMeta(s.subagent);
        const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : undefined;
        const error = typeof s.error === 'string' && s.error.trim() ? s.error.trim() : undefined;
        const errorDetail =
          typeof s.errorDetail === 'string' && s.errorDetail.trim() ? s.errorDetail.trim() : undefined;
        return {
          id: typeof s.id === 'string' ? s.id : `step-${idx}`,
          ...(name ? { name } : {}),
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
          ...(error ? { error } : {}),
          ...(errorDetail ? { errorDetail } : {}),
          ...(subagent ? { subagent } : {}),
        };
      });
  }
  if (typeof raw.endedAt === 'number') {
    next.endedAt = raw.endedAt;
  } else if (isTerminalRunStatus(next.status) && next.endedAt === undefined) {
    next.endedAt = Date.now();
  }
  next.toolPreparing = resolveMobileSnapshotToolPreparing({
    status: next.status,
    endedAt: next.endedAt,
    rawToolPreparing: raw.toolPreparing,
    existingToolPreparing: next.toolPreparing,
    currentLastSeq: current.lastSeq,
    incomingLastSeq,
    isNewerSnapshot,
  });
  if (!next.trigger && meta.trigger) next.trigger = meta.trigger;
  if (next.startedAt === undefined && meta.startedAt !== undefined) next.startedAt = meta.startedAt;
  return next;
}
