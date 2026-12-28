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
    readonly readCursorAt?: number;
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
 * Resolves the caller's persisted read cursor timestamp from session metadata:
 * 1. Prefers host-computed caller-scoped `runtimeSummary.readCursorAt` when present.
 * 2. Falls back cleanly for legacy hosts:
 *    - Owner view (`lastReadAt` or `readByPrincipal.owner` present): reads only the owner's
 *      cursor (`Math.max(lastReadAt, readByPrincipal.owner)`), never mixing in shared members.
 *    - Sanitized non-owner view (no `lastReadAt`, single principal entry in `readByPrincipal`):
 *      uses that sole principal's cursor.
 */
export function resolveClientSessionReadCursor(session: UnreadAnchorSessionMeta | undefined): number | undefined {
  if (!session) return undefined;
  const hostCursor = session.runtimeSummary?.readCursorAt;
  if (typeof hostCursor === 'number' && Number.isFinite(hostCursor)) {
    return hostCursor > 0 ? hostCursor : undefined;
  }
  const hasOwnerLastRead = typeof session.lastReadAt === 'number' && Number.isFinite(session.lastReadAt);
  const ownerMapCursor = session.readByPrincipal?.owner;
  const hasOwnerMapCursor = typeof ownerMapCursor === 'number' && Number.isFinite(ownerMapCursor);
  if (hasOwnerLastRead || hasOwnerMapCursor) {
    const ownerCursor = Math.max(hasOwnerLastRead ? session.lastReadAt! : 0, hasOwnerMapCursor ? ownerMapCursor! : 0);
    return ownerCursor > 0 ? ownerCursor : undefined;
  }
  if (session.readByPrincipal && typeof session.readByPrincipal === 'object') {
    const entries = Object.values(session.readByPrincipal).filter(
      (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0,
    );
    if (entries.length === 1) {
      return entries[0];
    }
  }
  return undefined;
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
const DEFAULT_HYDRATION_PROMOTION_WINDOW_MS = 2_500;

export function createSessionUnreadEntryTracker(options?: {
  now?: () => number;
  promotionWindowMs?: number;
}): SessionUnreadEntryTracker {
  const now = options?.now ?? Date.now;
  const promotionWindowMs = options?.promotionWindowMs ?? DEFAULT_HYDRATION_PROMOTION_WINDOW_MS;
  let activeKey: string | undefined;
  let enteredAtMs = 0;
  let clearedExplicitly = false;
  let lockedNoPromotion = false;
  let snapshot: SessionUnreadEntrySnapshot = UNSETTLED_SNAPSHOT;

  return {
    observe(sessionKey, session, latestReplyAt) {
      if (sessionKey !== activeKey) {
        activeKey = sessionKey;
        enteredAtMs = now();
        clearedExplicitly = false;
        lockedNoPromotion = false;
        snapshot = UNSETTLED_SNAPSHOT;
      }

      if (!activeKey) {
        return UNSETTLED_SNAPSHOT;
      }

      if (session && !clearedExplicitly) {
        const unreadNow = hasClientSessionUnreadMessages(session, latestReplyAt);
        const cursorNow = resolveClientSessionReadCursor(session);
        if (!snapshot.settled) {
          snapshot = {
            settled: true,
            hadUnread: unreadNow,
            readCursor: cursorNow,
          };
        } else if (!snapshot.hadUnread && !lockedNoPromotion) {
          // Lock promotion when foreground auto-markRead advances the read cursor:
          // - If an existing cursor moved forward (`cursorNow > snapshot.readCursor`), always lock.
          // - If starting from `undefined` (cold/never-read), lock ONLY when `unreadNow` is false
          //   (foreground `markRead`), never when SWR hydration reveals both a server cursor and unread replies.
          const cursorAdvanced =
            cursorNow !== undefined &&
            (snapshot.readCursor !== undefined ? cursorNow > snapshot.readCursor : !unreadNow);
          if (cursorAdvanced || now() - enteredAtMs > promotionWindowMs) {
            lockedNoPromotion = true;
          } else if (unreadNow) {
            // Promote stale Frame-1 cache (`hadUnread: false`) when a fresher server snapshot
            // arrives during the initial hydration window (Push Notification / deep-link / SWR),
            // while never popping up a sticky divider for live arrivals later during an active visit.
            snapshot = {
              settled: true,
              hadUnread: true,
              readCursor: cursorNow,
            };
          }
        }
      }

      return snapshot;
    },

    clearForActiveSession() {
      if (!activeKey) return;
      clearedExplicitly = true;
      lockedNoPromotion = true;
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
