import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionUnreadEntryTracker,
  findFirstUnreadMessageId,
  hasClientSessionUnreadMessages,
  resolveClientSessionReadCursor,
} from './unread-anchor';

test('resolveClientSessionReadCursor isolates owner vs shared-member readByPrincipal and prefers host readCursorAt', () => {
  assert.equal(resolveClientSessionReadCursor(undefined), undefined);
  assert.equal(resolveClientSessionReadCursor({}), undefined);
  assert.equal(resolveClientSessionReadCursor({ lastReadAt: 0 }), undefined);
  assert.equal(resolveClientSessionReadCursor({ lastReadAt: 5_000 }), 5_000);
  // Sanitized non-owner single-entry map (legacy host fallback).
  assert.equal(resolveClientSessionReadCursor({ readByPrincipal: { 'member-1': 7_200 } }), 7_200);
  // Owner view MUST NOT mix in a shared member's newer readByPrincipal timestamp.
  assert.equal(
    resolveClientSessionReadCursor({
      lastReadAt: 1_000,
      readByPrincipal: { owner: 1_000, 'member-a': 5_000 },
    }),
    1_000,
  );
  // Owner readByPrincipal.owner takes max with legacy lastReadAt without touching member-a.
  assert.equal(
    resolveClientSessionReadCursor({ lastReadAt: 5_000, readByPrincipal: { owner: 6_100, 'member-a': 9_900 } }),
    6_100,
  );
  // Host-computed caller-scoped runtimeSummary.readCursorAt takes strict precedence.
  assert.equal(
    resolveClientSessionReadCursor({
      lastReadAt: 9_000,
      readByPrincipal: { owner: 9_000, 'member-a': 2_500 },
      runtimeSummary: { readCursorAt: 2_500, hasUnreadMessage: true },
    }),
    2_500,
  );
  // Host readCursorAt = 0 means never read for this caller even if legacy fields exist.
  assert.equal(
    resolveClientSessionReadCursor({
      lastReadAt: 9_000,
      runtimeSummary: { readCursorAt: 0, hasUnreadMessage: true },
    }),
    undefined,
  );
});

test('hasClientSessionUnreadMessages trusts explicit runtimeSummary.hasUnreadMessage and falls back to cursor', () => {
  // Error-only session with explicit hasUnreadMessage=false must NOT trigger unread anchor.
  assert.equal(
    hasClientSessionUnreadMessages(
      { lastReadAt: 1_000, runtimeSummary: { hasUnreadMessage: false, unreadDone: false } },
      5_000,
    ),
    false,
  );
  // Active streaming session that also has earlier unread reply -> true.
  assert.equal(
    hasClientSessionUnreadMessages(
      { lastReadAt: 1_000, runtimeSummary: { hasUnreadMessage: true, unreadDone: false } },
      5_000,
    ),
    true,
  );
  // Fallback without runtimeSummary.
  assert.equal(hasClientSessionUnreadMessages({ lastReadAt: 1_000 }, 2_000), true);
  assert.equal(hasClientSessionUnreadMessages({ lastReadAt: 2_000 }, 2_000), false);
  assert.equal(hasClientSessionUnreadMessages({}, 2_000), true);
  assert.equal(hasClientSessionUnreadMessages({}, undefined), false);
});

test('createSessionUnreadEntryTracker latches pre-markRead state once per session visit and clears on send', () => {
  const tracker = createSessionUnreadEntryTracker();

  // Before session metadata loads, tracker remains unsettled.
  assert.deepEqual(tracker.observe('bot-1:s-1', undefined, undefined), {
    settled: false,
    hadUnread: false,
    readCursor: undefined,
  });

  // First loaded session snapshot latches unread=true and readCursor=1000.
  const first = tracker.observe('bot-1:s-1', { lastReadAt: 1_000, runtimeSummary: { hasUnreadMessage: true } }, 3_000);
  assert.deepEqual(first, { settled: true, hadUnread: true, readCursor: 1_000 });

  // Subsequent markRead mutation on the same visit MUST NOT overwrite the latched unread boundary.
  const afterMarkRead = tracker.observe(
    'bot-1:s-1',
    { lastReadAt: 9_999, runtimeSummary: { hasUnreadMessage: false } },
    3_000,
  );
  assert.deepEqual(afterMarkRead, { settled: true, hadUnread: true, readCursor: 1_000 });

  // Sending a reply clears the visit's unread divider.
  tracker.clearForActiveSession();
  assert.equal(tracker.getSnapshot().hadUnread, false);

  // Switching to a new session resets the latch cleanly.
  const nextSession = tracker.observe(
    'bot-1:s-2',
    { lastReadAt: 4_000, runtimeSummary: { hasUnreadMessage: false } },
    4_000,
  );
  assert.deepEqual(nextSession, { settled: true, hadUnread: false, readCursor: 4_000 });

  // Returning to s-1 after it was read observes read state.
  const revisit = tracker.observe(
    'bot-1:s-1',
    { lastReadAt: 9_999, runtimeSummary: { hasUnreadMessage: false } },
    3_000,
  );
  assert.deepEqual(revisit, { settled: true, hadUnread: false, readCursor: 9_999 });

  // Stale Frame-1 cache (`hadUnread: false`) promotes to unread if a fresh server sync arrives
  // before user interaction (e.g., Push Notification or SWR re-entry).
  const promoted = tracker.observe(
    'bot-1:s-1',
    { lastReadAt: 9_999, runtimeSummary: { hasUnreadMessage: true, readCursorAt: 9_999 } },
    12_000,
  );
  assert.deepEqual(promoted, { settled: true, hadUnread: true, readCursor: 9_999 });

  // Once explicitly cleared (e.g., user sent a reply), later snapshots never resurrect the divider.
  tracker.clearForActiveSession();
  const afterClear = tracker.observe(
    'bot-1:s-1',
    { lastReadAt: 9_999, runtimeSummary: { hasUnreadMessage: true, readCursorAt: 9_999 } },
    12_000,
  );
  assert.deepEqual(afterClear, { settled: true, hadUnread: false, readCursor: 9_999 });

  // Live arrivals AFTER the initial hydration window on an actively viewed already-read session
  // must NEVER pop up a sticky unread divider.
  let clock = 100_000;
  const timedTracker = createSessionUnreadEntryTracker({ now: () => clock, promotionWindowMs: 2_500 });
  const initialRead = timedTracker.observe(
    'bot-1:s-live',
    { lastReadAt: 1_000, runtimeSummary: { hasUnreadMessage: false, readCursorAt: 1_000 } },
    1_000,
  );
  assert.deepEqual(initialRead, { settled: true, hadUnread: false, readCursor: 1_000 });
  clock += 5_000;
  const liveArrival = timedTracker.observe(
    'bot-1:s-live',
    { lastReadAt: 1_000, runtimeSummary: { hasUnreadMessage: true, readCursorAt: 1_000 } },
    5_000,
  );
  assert.deepEqual(liveArrival, { settled: true, hadUnread: false, readCursor: 1_000 });
});

test('findFirstUnreadMessageId skips user/system/compaction rows and handles never-read sessions', () => {
  const messages = [
    { id: 'u1', createdAt: 1_000, isUnreadCandidate: false },
    { id: 'a1', createdAt: 1_500, isUnreadCandidate: true },
    { id: 'c1', createdAt: 2_100, isUnreadCandidate: false },
    { id: 'u2', createdAt: 2_200, isUnreadCandidate: false },
    { id: 'a2', createdAt: 2_500, isUnreadCandidate: true },
    { id: 'a3', createdAt: 3_500, isUnreadCandidate: true },
  ];

  // Read up to 2_000 -> skips compaction c1 and user u2, lands on first unread assistant a2.
  assert.equal(findFirstUnreadMessageId(messages, { settled: true, hadUnread: true, readCursor: 2_000 }), 'a2');

  // Never-read session (readCursor: undefined) -> lands on very first assistant a1.
  assert.equal(findFirstUnreadMessageId(messages, { settled: true, hadUnread: true, readCursor: undefined }), 'a1');

  // Manual markUnread rewinds readCursor to latestReplyAt - 1 -> lands on a3.
  assert.equal(findFirstUnreadMessageId(messages, { settled: true, hadUnread: true, readCursor: 3_499 }), 'a3');

  // Already read -> undefined.
  assert.equal(findFirstUnreadMessageId(messages, { settled: true, hadUnread: false, readCursor: 1_000 }), undefined);

  // Cursor ahead of all loaded messages -> graceful undefined fallback.
  assert.equal(findFirstUnreadMessageId(messages, { settled: true, hadUnread: true, readCursor: 9_000 }), undefined);
});
