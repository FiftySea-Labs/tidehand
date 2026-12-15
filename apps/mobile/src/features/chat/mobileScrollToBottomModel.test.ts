import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMobileScrollToBottomTracker,
  MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX,
  MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS,
  MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES,
  MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX,
  MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX,
} from './mobileScrollToBottomModel';

test('scroll-to-bottom tracker stays hidden on short conversations regardless of offset', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');

  // maxScrollable = 180 <= SHOW_THRESHOLD_PX (200)
  const res = tracker.onScroll({ offsetY: 0, contentHeight: 980, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(res.nearBottom, true);
  assert.deepEqual(tracker.getSnapshot(), {
    visible: false,
    hasNewActivity: false,
    awayFromBottom: false,
  });
});

test('scroll-to-bottom tracker applies hysteresis thresholds without flickering at boundary', () => {
  const tracker = createMobileScrollToBottomTracker({ nearBottomThresholdPx: 96 });
  tracker.onSessionChange('bot-1:sess-1');

  // maxScrollable = 2000 (content 2800, viewport 800)
  // 1. Scroll up 150px (< 200): stays hidden.
  tracker.onScroll({ offsetY: 1850, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(tracker.getSnapshot().visible, false);

  // 2. Scroll up 220px (> 200): becomes visible.
  const shown = tracker.onScroll({ offsetY: 1780, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1100 });
  assert.equal(shown.changed, true);
  assert.equal(shown.nearBottom, false);
  assert.equal(tracker.getSnapshot().visible, true);
  assert.equal(tracker.getSnapshot().awayFromBottom, true);

  // 3. Scroll back down into hysteresis band (distance = 110px, between 72 and 200): stays visible with stable snapshot reference.
  const snapBefore = tracker.getSnapshot();
  const mid = tracker.onScroll({ offsetY: 1890, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1200 });
  assert.equal(mid.changed, false);
  assert.equal(tracker.getSnapshot(), snapBefore);

  // 4. Scroll within hide threshold (distance = 68px <= 72): hides cleanly.
  const hidden = tracker.onScroll({ offsetY: 1932, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1300 });
  assert.equal(hidden.changed, true);
  assert.equal(hidden.nearBottom, true);
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.getSnapshot().awayFromBottom, false);
});

test('scroll-to-bottom tracker honors custom group chat nearBottomThresholdPx and guards invalid metrics', () => {
  const tracker = createMobileScrollToBottomTracker({ nearBottomThresholdPx: 120 });
  tracker.onSessionChange('group-1:sess-1');

  // Invalid / unmeasured metrics are safely ignored without crashing or flipping state.
  const invalid = tracker.onScroll({ offsetY: Number.NaN, contentHeight: 0, viewportHeight: 0 }, { nowMs: 1000 });
  assert.equal(invalid.changed, false);
  assert.equal(invalid.nearBottom, true);

  // At distance 110px: still nearBottom under Group chat's 120px threshold, and below 200px show threshold.
  const nearGroup = tracker.onScroll({ offsetY: 1890, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1050 });
  assert.equal(nearGroup.nearBottom, true);
  assert.equal(tracker.getSnapshot().visible, false);

  // Overscroll bounce at top (negative offsetY) clamps to 0 cleanly.
  const topBounce = tracker.onScroll({ offsetY: -40, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1100 });
  assert.equal(topBounce.nearBottom, false);
  assert.equal(tracker.getSnapshot().visible, true);

  // Overscroll bounce past bottom (offsetY > maxScrollable) clamps distance to 0 and hides cleanly.
  const bottomBounce = tracker.onScroll({ offsetY: 2048, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1150 });
  assert.equal(bottomBounce.nearBottom, true);
  assert.equal(tracker.getSnapshot().visible, false);
});

test('scroll-to-bottom tracker stays quiet during initial session bottom settlement', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');

  const settling = tracker.onScroll(
    { offsetY: 100, contentHeight: 3200, viewportHeight: 800 },
    { isInitialSettling: true, nowMs: 1000 },
  );
  assert.equal(settling.nearBottom, true);
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.getSnapshot().awayFromBottom, false);
});

test('new activity dot triggers on tail append or live streaming while away, never on prepending older history', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');
  tracker.onTailUpdate({ tailKey: 'msg-10', isStreaming: false });

  // Scroll away from bottom.
  tracker.onScroll({ offsetY: 1000, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(tracker.getSnapshot().visible, true);
  assert.equal(tracker.getSnapshot().hasNewActivity, false);

  // Prepending older history keeps tailKey === 'msg-10': must NOT trigger new activity dot.
  assert.equal(tracker.onTailUpdate({ tailKey: 'msg-10', isStreaming: false }), false);
  assert.equal(tracker.getSnapshot().hasNewActivity, false);

  // Appending a new tail message while away lights up the activity dot.
  assert.equal(tracker.onTailUpdate({ tailKey: 'msg-11', isStreaming: false }), true);
  assert.equal(tracker.getSnapshot().hasNewActivity, true);

  // Returning within hide threshold clears both visibility and activity dot.
  tracker.onScroll({ offsetY: 1960, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1200 });
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.getSnapshot().hasNewActivity, false);

  // Scrolling away while a reply is actively streaming immediately sets hasNewActivity.
  tracker.onTailUpdate({ tailKey: 'msg-11', isStreaming: true });
  assert.equal(tracker.getSnapshot().hasNewActivity, false);
  tracker.onScroll({ offsetY: 1100, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1400 });
  assert.equal(tracker.getSnapshot().visible, true);
  assert.equal(tracker.getSnapshot().hasNewActivity, true);
});

test('jump-to-bottom guard suppresses mid-animation flicker, verifies landing, and yields to user drag or nav jump', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');
  tracker.onTailUpdate({ tailKey: 'msg-20', isStreaming: true });
  tracker.onScroll({ offsetY: 600, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 2000 });
  assert.equal(tracker.getSnapshot().visible, true);
  assert.equal(tracker.getSnapshot().hasNewActivity, true);

  // Click jump-to-bottom: hides immediately and arms guard.
  assert.equal(tracker.onJumpToBottom(2100), true);
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.getSnapshot().hasNewActivity, false);
  assert.equal(tracker.isJumpGuardActive(2200), true);

  // Intermediate scroll event while smooth scroll is in flight does not flash button back.
  tracker.onScroll({ offsetY: 1800, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 2250 });
  assert.equal(tracker.getSnapshot().visible, false);

  // Bounded post-jump verification retries up to MAX_VERIFY_RETRIES when still short of bottom.
  for (let i = 0; i < MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES; i += 1) {
    assert.equal(tracker.evaluateJumpVerify(2400 + i * 50), 'retry');
  }
  assert.equal(tracker.evaluateJumpVerify(2600), 'done');
  assert.equal(tracker.isJumpGuardActive(2600), false);

  // Trigger another jump, then user starts dragging upward mid-flight: guard cancels immediately.
  tracker.onScroll({ offsetY: 500, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 3000 });
  assert.equal(tracker.getSnapshot().visible, true);
  tracker.onJumpToBottom(3100);
  assert.equal(tracker.isJumpGuardActive(3150), true);
  tracker.onUserDragStart();
  assert.equal(tracker.isJumpGuardActive(3160), false);
  assert.equal(tracker.evaluateJumpVerify(3160), 'done');

  // Programmatic navigation jump away also cancels any in-flight bottom guard cleanly.
  tracker.onScroll({ offsetY: 500, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 3500 });
  tracker.onJumpToBottom(3600);
  assert.equal(tracker.isJumpGuardActive(3650), true);
  tracker.onProgrammaticJumpAway();
  assert.equal(tracker.isJumpGuardActive(3660), false);

  // Trigger another jump and arrive within settle tolerance: guard clears early.
  tracker.onScroll({ offsetY: 500, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 4000 });
  tracker.onJumpToBottom(4100);
  tracker.onScroll(
    { offsetY: 2800 - MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX, contentHeight: 3600, viewportHeight: 800 },
    { nowMs: 4200 },
  );
  assert.equal(tracker.isJumpGuardActive(4200), false);
  assert.equal(tracker.evaluateJumpVerify(4200), 'done');

  // Guard also expires automatically after JUMP_GUARD_MS.
  tracker.onScroll({ offsetY: 500, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 5000 });
  tracker.onJumpToBottom(5100);
  assert.equal(tracker.isJumpGuardActive(5100 + MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS + 1), false);
});

test('temporary overlay suppression preserves away-from-bottom and activity state across dismiss', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');
  tracker.onTailUpdate({ tailKey: 'msg-1', isStreaming: false });
  tracker.onScroll({ offsetY: 400, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1000 });
  tracker.onTailUpdate({ tailKey: 'msg-2', isStreaming: false });

  assert.deepEqual(tracker.getSnapshot(), {
    visible: true,
    hasNewActivity: true,
    awayFromBottom: true,
  });

  // Open mention palette / modal / share select: button hides but logical state remains.
  assert.equal(tracker.setSuppressed(true), true);
  assert.deepEqual(tracker.getSnapshot(), {
    visible: false,
    hasNewActivity: true,
    awayFromBottom: true,
  });

  // Dismiss overlay while still scrolled up: button and dot restore cleanly.
  assert.equal(tracker.setSuppressed(false), true);
  assert.deepEqual(tracker.getSnapshot(), {
    visible: true,
    hasNewActivity: true,
    awayFromBottom: true,
  });

  // Switching sessions resets all state cleanly.
  assert.equal(tracker.onSessionChange('bot-1:sess-2'), true);
  assert.deepEqual(tracker.getSnapshot(), {
    visible: false,
    hasNewActivity: false,
    awayFromBottom: false,
  });
});

test('default threshold constants preserve a wide hysteresis band', () => {
  assert.equal(MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX, 200);
  assert.equal(MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX, 72);
  assert.ok(MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX - MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX >= 100);
});
