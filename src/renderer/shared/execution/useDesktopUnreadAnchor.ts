import {
  createSessionUnreadEntryTracker,
  findFirstUnreadMessageId,
  type UnreadAnchorMessageCandidate,
  type UnreadAnchorSessionMeta,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal } from 'solid-js';

/**
 * Shared SolidJS unread-start anchor helper for Desktop 1:1 BOT and Group Chat views.
 *
 * Latches each session visit's pre-`markRead` unread boundary eagerly before foreground
 * auto-`markRead` RPCs advance `lastReadAt`, resolves the first chronological unread
 * assistant/bot message ID, and clears the visit's divider when the user sends a reply.
 */
export function createDesktopSessionUnreadAnchor(options: {
  sessionKey: () => string | undefined;
  session: () => UnreadAnchorSessionMeta | undefined;
  latestReplyAt: () => number | undefined;
  sessionsLoading?: () => boolean;
  candidates: () => readonly UnreadAnchorMessageCandidate[];
}) {
  const tracker = createSessionUnreadEntryTracker();
  const [clearTick, setClearTick] = createSignal(0);

  const entrySnapshot = createMemo(() => {
    clearTick();
    return tracker.observe(options.sessionKey(), options.session(), options.latestReplyAt());
  });

  // Observe session metadata eagerly so the pre-`markRead` cursor is latched before
  // foreground auto-`markRead` fires.
  createEffect(
    () => entrySnapshot(),
    () => {},
  );

  const unreadDividerMessageId = createMemo(() => findFirstUnreadMessageId(options.candidates(), entrySnapshot()));
  const initialReady = createMemo(() => entrySnapshot().settled || !options.sessionsLoading?.());

  return {
    unreadDividerMessageId,
    initialReady,
    clearForActiveSession() {
      tracker.clearForActiveSession();
      setClearTick((n) => n + 1);
    },
  };
}
