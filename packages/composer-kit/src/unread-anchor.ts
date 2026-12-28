/**
 * Shared pure unread-start anchoring logic for TideHand Desktop and Mobile chat views.
 *
 * Ensures that:
 * 1. Opening a conversation with unread replies snapshots the persisted read cursor
 *    synchronously before foreground auto-`markRead` advances it.
 * 2. The first chronological unread assistant/bot message (excluding user prompts,
 *    system notices, and compaction markers) is resolved deterministically across
 *    owner (`lastReadAt`) and shared-member (`readByPrincipal`) sessions.
 * 3. Error-only sessions with no unread messages and already-read conversations
 *    continue opening cleanly at the bottom.
 */

export interface UnreadAnchorSessionMeta {
  readonly lastReadAt?: number;
  readonly readByPrincipal?: Readonly<Record<string, number>>;
  readonly runtimeSummary?: {
    readonly hasUnreadMessage?: boolean;
    readonly unreadDone?: boolean;
  };
}

export interface SessionUnreadEntrySnapshot {
  /** True once a concrete session metadata object was observed for the active visit. */
  readonly settled: boolean;
  /** True when the session had unread replies at the moment of entry. */
  readonly hadUnread: boolean;
  /** Persisted read cursor prior to foreground `markRead`, or undefined if never read. */
  readonly readCursor: number | undefined;
}

export interface UnreadAnchorMessageCandidate {
  readonly id: string;
  readonly createdAt?: number;
  /** True for assistant/bot replies that qualify as unread targets (excludes user/system/compaction). */
  readonly isUnreadCandidate: boolean;
}

export interface SessionUnreadEntryTracker {
  /**
   * Observes the active `(sessionKey, session, latestReplyAt)` synchronously during render/memo.
   * Latches the pre-`markRead` unread snapshot once per `sessionKey` visit.
   */
  observe(
    sessionKey: string | undefined,
    session: UnreadAnchorSessionMeta | undefined,
    latestReplyAt: number | undefined,
  ): SessionUnreadEntrySnapshot;
  /** Clears the active visit's unread divider (e.g. after the user sends a reply). */
  clearForActiveSession(): void;
  /** Returns the current visit's snapshot without mutating state. */
  getSnapshot(): SessionUnreadEntrySnapshot;
}

const UNSETTLED_SNAPSHOT: SessionUnreadEntrySnapshot = {
  settled: false,
  hadUnread: false,
  readCursor: undefined,
};

/**
 * Resolves the caller's persisted read cursor timestamp from session metadata,
 * covering both owner (`lastReadAt`) and shared-member (`readByPrincipal`) principals.
 */
export function resolveClientSessionReadCursor(session: UnreadAnchorSessionMeta | undefined): number | undefined {
  if (!session) return undefined;
  let maxCursor = 0;
  if (typeof session.lastReadAt === 'number' && Number.isFinite(session.lastReadAt) && session.lastReadAt > 0) {
    maxCursor = Math.max(maxCursor, session.lastReadAt);
  }
  if (session.readByPrincipal && typeof session.readByPrincipal === 'object') {
    for (const ts of Object.values(session.readByPrincipal)) {
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        maxCursor = Math.max(maxCursor, ts);
      }
    }
  }
  return maxCursor > 0 ? maxCursor : undefined;
}

/**
 * Returns true when a session currently has unread assistant/bot messages.
 * Deliberately ignores error-only sessions (`hasUnreadMessage === false`) so
 * failed-turn error cards remain visible at the bottom on open.
 */
export function hasClientSessionUnreadMessages(
  session: UnreadAnchorSessionMeta | undefined,
  latestReplyAt: number | undefined,
): boolean {
  if (!session) return false;
  if (typeof session.runtimeSummary?.hasUnreadMessage === 'boolean') {
    return session.runtimeSummary.hasUnreadMessage;
  }
  if (typeof session.runtimeSummary?.unreadDone === 'boolean' && session.runtimeSummary.unreadDone) {
    return true;
  }
  if (typeof latestReplyAt !== 'number' || !Number.isFinite(latestReplyAt) || latestReplyAt <= 0) {
    return false;
  }
  const cursor = resolveClientSessionReadCursor(session);
  return cursor === undefined || latestReplyAt > cursor;
}

/**
 * Stateful per-visit latch that captures the unread boundary once per `sessionKey`
 * before foreground auto-`markRead` updates `lastReadAt`.
 */
export function createSessionUnreadEntryTracker(): SessionUnreadEntryTracker {
  let activeKey: string | undefined;
  let snapshot: SessionUnreadEntrySnapshot = UNSETTLED_SNAPSHOT;

  return {
    observe(sessionKey, session, latestReplyAt) {
      if (sessionKey !== activeKey) {
        activeKey = sessionKey;
        snapshot = UNSETTLED_SNAPSHOT;
      }

      if (!activeKey) {
        return UNSETTLED_SNAPSHOT;
      }

      if (!snapshot.settled && session) {
        snapshot = {
          settled: true,
          hadUnread: hasClientSessionUnreadMessages(session, latestReplyAt),
          readCursor: resolveClientSessionReadCursor(session),
        };
      }

      return snapshot;
    },

    clearForActiveSession() {
      if (!activeKey) return;
      snapshot = {
        settled: true,
        hadUnread: false,
        readCursor: snapshot.readCursor,
      };
    },

    getSnapshot() {
      return snapshot;
    },
  };
}

/**
 * Finds the first chronological unread assistant/bot message ID for a latched
 * session entry snapshot. Returns `undefined` when the session had no unread
 * messages or no loaded candidate strictly follows `readCursor`.
 */
export function findFirstUnreadMessageId(
  messages: readonly UnreadAnchorMessageCandidate[],
  entrySnapshot: SessionUnreadEntrySnapshot,
): string | undefined {
  if (!entrySnapshot.settled || !entrySnapshot.hadUnread || messages.length === 0) {
    return undefined;
  }
  const cursor = entrySnapshot.readCursor;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (!msg.isUnreadCandidate) continue;
    if (cursor === undefined) {
      return msg.id;
    }
    const ts = typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) ? msg.createdAt : 0;
    if (ts > cursor) {
      return msg.id;
    }
  }
  return undefined;
}
