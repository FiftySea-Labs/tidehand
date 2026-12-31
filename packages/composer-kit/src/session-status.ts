/**
 * Unified 6-state conversation status model and priority arbiter shared by
 * Desktop, Host, and Mobile across 1:1 BOT chats and Multi-BOT Group chats.
 *
 * Strict priority order (a single row always displays at most ONE primary state):
 *   awaiting > error > running > unread_done > draft > idle
 */

export type ConversationRuntimeState = 'awaiting' | 'error' | 'running' | 'unread_done' | 'draft' | 'idle';

export type SessionFilterTab = 'all' | 'active' | 'attention' | 'archived';

export interface ConversationRuntimeSummary {
  state: ConversationRuntimeState;
  queuedCount: number;
  pendingAttentionCount: number;
  unreadDone: boolean;
  /** True whenever the latest assistant/bot reply is newer than the caller's read cursor, even while another run is active. */
  hasUnreadMessage?: boolean;
  /** Caller-scoped persisted read cursor (ms) computed by the host for unread-start anchoring. */
  readCursorAt?: number;
  contextPercent?: number;
  planMode?: boolean;
  pinned?: boolean;
  lastError?: string;
  /** Timestamp (ms) of the latest failed/interrupted run when `hasRecentError` is true. */
  lastErrorAt?: number;
}

export interface ConversationStatusSignals {
  pendingAttentionCount?: number;
  hasRecentError?: boolean;
  isRunning?: boolean;
  unreadDone?: boolean;
  hasLocalDraft?: boolean;
}

export const SESSION_STATUS_PRIORITY: Readonly<Record<ConversationRuntimeState, number>> = {
  awaiting: 5,
  error: 4,
  running: 3,
  unread_done: 2,
  draft: 1,
  idle: 0,
};

/** Resolves the single highest-priority display state for a conversation row. */
export function resolveConversationRuntimeState(signals: ConversationStatusSignals): ConversationRuntimeState {
  if ((signals.pendingAttentionCount ?? 0) > 0) return 'awaiting';
  if (signals.hasRecentError) return 'error';
  if (signals.isRunning) return 'running';
  if (signals.unreadDone) return 'unread_done';
  if (signals.hasLocalDraft) return 'draft';
  return 'idle';
}

/** Merges host-computed runtime summary with client-local unsent draft indicator. */
export function mergeLocalDraftIntoRuntimeState(
  summary: ConversationRuntimeSummary | undefined,
  hasLocalDraft: boolean,
): ConversationRuntimeState {
  const hostState = summary?.state ?? 'idle';
  if (hostState !== 'idle') return hostState;
  return hasLocalDraft ? 'draft' : 'idle';
}

/**
 * Optimistically clears read-acknowledged indicators (`unread_done`, `hasUnreadMessage`,
 * and `error` / `lastError` / `lastErrorAt`) after a session is marked read while
 * preserving active `awaiting` and `running` states.
 */
export function clearSessionRuntimeSummaryOnRead(
  summary: ConversationRuntimeSummary | undefined,
  options?: { isRunning?: boolean; readAt?: number },
): ConversationRuntimeSummary | undefined {
  if (!summary) return summary;
  const nextState: ConversationRuntimeState =
    summary.state === 'unread_done'
      ? 'idle'
      : summary.state === 'error'
        ? options?.isRunning || summary.queuedCount > 0
          ? 'running'
          : 'idle'
        : summary.state;
  const { lastError: _lastError, lastErrorAt: _lastErrorAt, ...rest } = summary;
  const readAt = typeof options?.readAt === 'number' && Number.isFinite(options.readAt) ? options.readAt : undefined;
  const nextReadCursor =
    readAt !== undefined
      ? Math.max(readAt, typeof summary.readCursorAt === 'number' ? summary.readCursorAt : 0)
      : summary.readCursorAt;
  return {
    ...rest,
    ...(nextReadCursor !== undefined ? { readCursorAt: nextReadCursor } : {}),
    unreadDone: false,
    hasUnreadMessage: false,
    state: nextState,
  };
}

export function matchesSessionFilter(
  session: { archived?: boolean; state?: ConversationRuntimeState; runtimeSummary?: ConversationRuntimeSummary },
  filter: SessionFilterTab,
): boolean {
  if (filter === 'archived') return session.archived === true;
  if (session.archived) return false;
  if (filter === 'all') return true;
  const state = session.state ?? session.runtimeSummary?.state ?? 'idle';
  if (filter === 'active') return state === 'running' || state === 'awaiting';
  if (filter === 'attention') return state === 'awaiting' || state === 'error' || state === 'unread_done';
  return true;
}

/** Offline snapshots may describe history but cannot attest to current activity. */
export function offlineProjectSession<T extends { runtimeSummary?: ConversationRuntimeSummary }>(row: T): T {
  const state = row.runtimeSummary?.state;
  if (state !== 'running' && state !== 'awaiting') return row;
  return { ...row, runtimeSummary: undefined };
}
