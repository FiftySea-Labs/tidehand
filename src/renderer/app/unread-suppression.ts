import { createEffect } from 'solid-js';
import { invoke, refreshHostScopes } from './host';
import { getQueryCacheHostScope } from './query-cache';

export type UnreadSuppressionEntityKind = 'bot' | 'group';

interface SuppressionRecord {
  /** Timestamp (`lastAssistantMessageAt` / `lastBotMessageAt`) at the time the user marked unread, if known. */
  suppressedReplyAt?: number;
}

const viewedSessions = new Map<string, Set<string>>();
const suppressedSessions = new Map<string, SuppressionRecord>();
const pendingEntitySuppressions = new Map<string, number>();
const inFlightMarkReadKeys = new Set<string>();

function entityKey(kind: UnreadSuppressionEntityKind, entityId: string): string {
  return `${kind}:${entityId}`;
}

function sessionKey(kind: UnreadSuppressionEntityKind, entityId: string, sessionId: string): string {
  return `${kind}:${entityId}:${sessionId}`;
}

/**
 * Registers the currently open conversation session so manual `markUnread` only
 * suppresses foreground auto-`markRead` for sessions actively open on screen.
 * Returns a cleanup function that unregisters the session and clears its latch
 * when the user navigates away or the view unmounts.
 */
export function registerActiveViewedSession(
  kind: UnreadSuppressionEntityKind,
  entityId: string,
  sessionId: string,
): () => void {
  const eKey = entityKey(kind, entityId);
  const sKey = sessionKey(kind, entityId, sessionId);
  let set = viewedSessions.get(eKey);
  if (!set) {
    set = new Set();
    viewedSessions.set(eKey, set);
  }
  set.add(sessionId);

  return () => {
    const current = viewedSessions.get(eKey);
    if (current) {
      current.delete(sessionId);
      if (current.size === 0) viewedSessions.delete(eKey);
    }
    suppressedSessions.delete(sKey);
    if (!viewedSessions.has(eKey)) {
      pendingEntitySuppressions.delete(eKey);
    }
  };
}

/**
 * Begins suppressing automatic foreground `markRead` for a manual `markUnread` request
 * on a currently open session (either by explicit `sessionId` or by entity when omitted).
 * Returns a rollback/resolve handle so callers can finalize the exact session & reply timestamp
 * once the RPC responds, or clear pending state if the RPC fails.
 */
export function beginManualMarkUnreadSuppression(
  kind: UnreadSuppressionEntityKind,
  entityId: string,
  explicitSessionId?: string,
): {
  confirm: (resolvedSessionId?: string, latestReplyAt?: number) => void;
  rollback: () => void;
} {
  const eKey = entityKey(kind, entityId);
  const openIds = viewedSessions.get(eKey);
  if (!openIds || openIds.size === 0) {
    return { confirm: () => {}, rollback: () => {} };
  }

  if (explicitSessionId) {
    if (!openIds.has(explicitSessionId)) {
      return { confirm: () => {}, rollback: () => {} };
    }
    const sKey = sessionKey(kind, entityId, explicitSessionId);
    suppressedSessions.set(sKey, {});
    return {
      confirm: (resolvedSessionId, latestReplyAt) => {
        const sid = resolvedSessionId ?? explicitSessionId;
        if (!viewedSessions.get(eKey)?.has(sid)) {
          suppressedSessions.delete(sKey);
          return;
        }
        suppressedSessions.set(sessionKey(kind, entityId, sid), {
          ...(typeof latestReplyAt === 'number' ? { suppressedReplyAt: latestReplyAt } : {}),
        });
      },
      rollback: () => {
        suppressedSessions.delete(sKey);
      },
    };
  }

  const nextCount = (pendingEntitySuppressions.get(eKey) ?? 0) + 1;
  pendingEntitySuppressions.set(eKey, nextCount);
  const decrementPending = () => {
    const cur = pendingEntitySuppressions.get(eKey) ?? 0;
    if (cur <= 1) pendingEntitySuppressions.delete(eKey);
    else pendingEntitySuppressions.set(eKey, cur - 1);
  };

  return {
    confirm: (resolvedSessionId, latestReplyAt) => {
      decrementPending();
      if (!resolvedSessionId) return;
      if (!viewedSessions.get(eKey)?.has(resolvedSessionId)) return;
      suppressedSessions.set(sessionKey(kind, entityId, resolvedSessionId), {
        ...(typeof latestReplyAt === 'number' ? { suppressedReplyAt: latestReplyAt } : {}),
      });
    },
    rollback: () => {
      decrementPending();
    },
  };
}

/**
 * Returns true when automatic foreground `markRead` should be skipped for `(kind, entityId, sessionId)`
 * because the user manually marked this open session as unread and neither navigated away nor
 * received a newer reply (`latestReplyAt > suppressedReplyAt`).
 */
export function isAutoMarkReadSuppressed(
  kind: UnreadSuppressionEntityKind,
  entityId: string,
  sessionId: string,
  latestReplyAt?: number,
): boolean {
  const eKey = entityKey(kind, entityId);
  if ((pendingEntitySuppressions.get(eKey) ?? 0) > 0) {
    return true;
  }
  const sKey = sessionKey(kind, entityId, sessionId);
  const record = suppressedSessions.get(sKey);
  if (!record) return false;
  if (
    typeof record.suppressedReplyAt === 'number' &&
    typeof latestReplyAt === 'number' &&
    latestReplyAt > record.suppressedReplyAt
  ) {
    suppressedSessions.delete(sKey);
    return false;
  }
  if (record.suppressedReplyAt === undefined && typeof latestReplyAt === 'number') {
    record.suppressedReplyAt = latestReplyAt;
  }
  return true;
}

/**
 * Explicitly clears manual-unread suppression for a session (for example when the user
 * sends a new message in that session).
 */
export function clearManualMarkUnreadSuppression(
  kind: UnreadSuppressionEntityKind,
  entityId: string,
  sessionId: string,
): void {
  suppressedSessions.delete(sessionKey(kind, entityId, sessionId));
}

/** Test-only reset helper for deterministic unit test isolation. */
export function resetUnreadSuppressionState(): void {
  viewedSessions.clear();
  suppressedSessions.clear();
  pendingEntitySuppressions.clear();
  inFlightMarkReadKeys.clear();
}

export function resolveSessionUnreadFlag(
  session:
    | {
        lastReadAt?: number;
        runtimeSummary?: { state?: string; hasUnreadMessage?: boolean; unreadDone?: boolean };
      }
    | undefined,
  latestReplyAt: number | undefined,
): boolean {
  if (session?.runtimeSummary?.state === 'error') return true;
  const hasUnread = Boolean(latestReplyAt && (!session?.lastReadAt || latestReplyAt > session.lastReadAt));
  return typeof session?.runtimeSummary?.hasUnreadMessage === 'boolean'
    ? session.runtimeSummary.hasUnreadMessage
    : Boolean(session?.runtimeSummary?.unreadDone) || hasUnread;
}

export function resolveSessionLatestReadActivityAt(
  session: { runtimeSummary?: { lastErrorAt?: number } } | undefined,
  latestReplyAt: number | undefined,
): number | undefined {
  const errAt = typeof session?.runtimeSummary?.lastErrorAt === 'number' ? session.runtimeSummary.lastErrorAt : 0;
  const replyAt = typeof latestReplyAt === 'number' ? latestReplyAt : 0;
  const maxAt = Math.max(replyAt, errAt);
  return maxAt > 0 ? maxAt : undefined;
}

/**
 * Shared SolidJS reactive hook for BOT and Group Chat views that:
 * 1. Registers the active viewed session (clearing its manual-unread suppression latch on leave/unmount), and
 * 2. Automatically marks unread completed conversations read while the window is visible & focused,
 *    respecting in-place manual "Mark as unread" suppression until navigation or a newer reply.
 */
export function useForegroundAutoMarkRead(options: {
  kind: UnreadSuppressionEntityKind;
  entityId: () => string;
  sessionId: () => string | undefined;
  unread: () => boolean;
  latestReplyAt: () => number | undefined;
  windowFocused: () => boolean;
}): void {
  createEffect(
    () => ({ entityId: options.entityId(), sid: options.sessionId() }),
    ({ entityId, sid }) => {
      if (!sid) return;
      return registerActiveViewedSession(options.kind, entityId, sid);
    },
  );

  createEffect(
    () => ({
      entityId: options.entityId(),
      sid: options.sessionId(),
      unread: options.unread(),
      active: options.windowFocused(),
      latestReplyAt: options.latestReplyAt(),
    }),
    ({ entityId, sid, unread, active, latestReplyAt }) => {
      if (!sid || !unread || !active) return;
      if (isAutoMarkReadSuppressed(options.kind, entityId, sid, latestReplyAt)) return;
      const hostScope = getQueryCacheHostScope();
      const inFlightKey = `${hostScope}\u0000${options.kind}:${entityId}:${sid}:${latestReplyAt ?? 0}`;
      if (inFlightMarkReadKeys.has(inFlightKey)) return;
      inFlightMarkReadKeys.add(inFlightKey);
      const rpc = options.kind === 'bot' ? 'conversations.markRead' : 'groupChats.sessions.markRead';
      const payload =
        options.kind === 'bot' ? { botId: entityId, sessionId: sid } : { groupChatId: entityId, groupSessionId: sid };
      const scopes =
        options.kind === 'bot'
          ? (['bot_sessions', 'inbox_triage'] as const)
          : (['group_sessions', 'inbox_triage'] as const);
      void invoke(rpc, payload)
        .then(() => refreshHostScopes(scopes))
        .catch(() => {})
        .finally(() => {
          inFlightMarkReadKeys.delete(inFlightKey);
        });
    },
  );
}
