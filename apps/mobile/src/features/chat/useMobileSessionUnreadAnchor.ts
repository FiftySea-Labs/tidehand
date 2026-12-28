import { useCallback, useMemo, useRef, useState } from 'react';
import {
  createSessionUnreadEntryTracker,
  findFirstUnreadMessageId,
  type SessionUnreadEntryTracker,
  type UnreadAnchorMessageCandidate,
  type UnreadAnchorSessionMeta,
} from '@tidehand/composer-kit';

export interface UseMobileSessionUnreadAnchorOptions {
  readonly sessionKey: string | undefined;
  readonly session: UnreadAnchorSessionMeta | undefined;
  readonly latestReplyAt: number | undefined;
  readonly candidates: readonly UnreadAnchorMessageCandidate[];
}

export interface MobileSessionUnreadAnchorResult {
  readonly unreadDividerMessageId: string | undefined;
  readonly unreadAnchorIndex: number | undefined;
  readonly clearForActiveSession: () => void;
}

/**
 * Shared React hook for Mobile 1:1 BOT and Group Chat screens.
 *
 * Latches the persisted read cursor synchronously during render — strictly before
 * `useAutoMarkSessionRead`'s passive `useEffect` applies its optimistic `lastReadAt`
 * update — and exposes both the first unread message ID (for `<MobileUnreadDivider>`)
 * and its index inside `displayMessages` (for `LegendList` initial top-anchoring).
 */
export function useMobileSessionUnreadAnchor(
  options: UseMobileSessionUnreadAnchorOptions,
): MobileSessionUnreadAnchorResult {
  const { sessionKey, session, latestReplyAt, candidates } = options;

  const trackerRef = useRef<SessionUnreadEntryTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = createSessionUnreadEntryTracker();
  }

  const [clearTick, setClearTick] = useState(0);
  // Observe synchronously during render so the pre-`markRead` cursor is captured
  // before passive `useEffect` hooks mutate Zustand `lastReadAt`.
  const entrySnapshot = trackerRef.current.observe(sessionKey, session, latestReplyAt);

  const unreadDividerMessageId = useMemo(() => {
    void clearTick;
    return findFirstUnreadMessageId(candidates, entrySnapshot);
  }, [candidates, clearTick, entrySnapshot]);

  const unreadAnchorIndex = useMemo(() => {
    if (!unreadDividerMessageId) return undefined;
    const idx = candidates.findIndex((item) => item.id === unreadDividerMessageId);
    return idx >= 0 ? idx : undefined;
  }, [candidates, unreadDividerMessageId]);

  const clearForActiveSession = useCallback(() => {
    trackerRef.current?.clearForActiveSession();
    setClearTick((n) => n + 1);
  }, []);

  return useMemo(
    () => ({
      unreadDividerMessageId,
      unreadAnchorIndex,
      clearForActiveSession,
    }),
    [clearForActiveSession, unreadAnchorIndex, unreadDividerMessageId],
  );
}
