import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMobileScrollToBottomTracker,
  MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX,
  MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS,
  MOBILE_SCROLL_TO_BOTTOM_KEYBOARD_GUARD_MS,
  MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES,
  MOBILE_SCROLL_TO_BOTTOM_POST_LAND_SETTLE_MS,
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

test('in-flight smooth scroll ignores early content size changes without consuming retries or flashing button', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');
  tracker.onTailUpdate({ tailKey: 'msg-20', isStreaming: true });
  tracker.onScroll({ offsetY: 400, contentHeight: 3600, viewportHeight: 800 }, { nowMs: 2000 });
  assert.equal(tracker.getSnapshot().visible, true);

  // Click jump-to-bottom with 260ms earliest verify delay.
  assert.equal(tracker.onJumpToBottom(2100, { verifyDelayMs: 260 }), true);
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.getSnapshot().hasNewActivity, false);

  // Early content size changes during smooth scroll (at +20ms, +40ms, +60ms) must return 'wait'
  // without consuming retries or clearing the guard.
  for (const offsetMs of [20, 40, 60]) {
    tracker.onContentSizeChange(3640 + offsetMs, 2100 + offsetMs);
    assert.equal(tracker.evaluateJumpVerify(2100 + offsetMs), 'wait');
    assert.equal(tracker.isJumpGuardActive(2100 + offsetMs), true);
  }

  // Mid-flight scroll event at +80ms must not flash the button back.
  tracker.onScroll({ offsetY: 1800, contentHeight: 3700, viewportHeight: 800 }, { nowMs: 2180 });
  assert.equal(tracker.getSnapshot().visible, false);

  // After verifyDelayMs elapses and list is still short of bottom, bounded retries fire up to MAX_VERIFY_RETRIES.
  for (let i = 0; i < MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES; i += 1) {
    assert.equal(tracker.evaluateJumpVerify(2460 + i * 140), 'retry');
  }
  assert.equal(tracker.evaluateJumpVerify(2780), 'done');
  assert.equal(tracker.isJumpGuardActive(2780), false);
});

test('post-landing tail expansion recomputes distance and triggers bounded retry, while user drag cancels immediately', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');
  tracker.onScroll({ offsetY: 500, contentHeight: 3000, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(tracker.getSnapshot().visible, true);

  // Jump to bottom and reach the estimated end (offsetY = 2200, distance = 0).
  tracker.onJumpToBottom(1100, { verifyDelayMs: 260 });
  tracker.onScroll(
    { offsetY: 2200 - MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX, contentHeight: 3000, viewportHeight: 800 },
    { nowMs: 1250 },
  );
  // Guard stays quietly active during the brief post-landing settle window.
  assert.equal(tracker.isJumpGuardActive(1300), true);
  assert.equal(tracker.evaluateJumpVerify(1300), 'wait');

  // A tall tail code block / image expands contentHeight from 3000 -> 3900 right after landing.
  tracker.onContentSizeChange(3900, 1320);
  assert.equal(tracker.isJumpGuardActive(1320), true);
  assert.equal(tracker.evaluateJumpVerify(1320), 'retry');

  // After retry reaches the true bottom (offsetY = 3100) and settles past POST_LAND_SETTLE_MS, guard clears.
  tracker.onScroll({ offsetY: 3100, contentHeight: 3900, viewportHeight: 800 }, { nowMs: 1360 });
  assert.equal(tracker.evaluateJumpVerify(1360 + MOBILE_SCROLL_TO_BOTTOM_POST_LAND_SETTLE_MS), 'done');
  assert.equal(tracker.isJumpGuardActive(1360 + MOBILE_SCROLL_TO_BOTTOM_POST_LAND_SETTLE_MS), false);

  // User drag mid-flight immediately cancels guard and retries.
  tracker.onScroll({ offsetY: 500, contentHeight: 3900, viewportHeight: 800 }, { nowMs: 3000 });
  tracker.onJumpToBottom(3100, { verifyDelayMs: 260 });
  tracker.onUserDragStart();
  assert.equal(tracker.isJumpGuardActive(3120), false);
  assert.equal(tracker.evaluateJumpVerify(3120), 'done');

  // Programmatic nav jump away also cancels guard.
  tracker.onScroll({ offsetY: 500, contentHeight: 3900, viewportHeight: 800 }, { nowMs: 3500 });
  tracker.onJumpToBottom(3600, { verifyDelayMs: 260 });
  tracker.onProgrammaticJumpAway();
  assert.equal(tracker.isJumpGuardActive(3620), false);

  // Guard expires after JUMP_GUARD_MS even if scroll never lands.
  tracker.onScroll({ offsetY: 500, contentHeight: 3900, viewportHeight: 800 }, { nowMs: 5000 });
  tracker.onJumpToBottom(5100, { verifyDelayMs: 260 });
  assert.equal(tracker.isJumpGuardActive(5100 + MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS + 1), false);
});

test('keyboard open follow guard prevents transient viewport-shrink flash and yields to user drag', () => {
  const tracker = createMobileScrollToBottomTracker({ nearBottomThresholdPx: 120 });
  tracker.onSessionChange('group-1:sess-1');

  // User is resting at bottom (distance = 0).
  tracker.onScroll({ offsetY: 2000, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(tracker.getSnapshot().visible, false);

  // Keyboard rises and shrinks viewportHeight from 800 -> 464 before 90ms scrollToEnd fires.
  tracker.onKeyboardOpenFollow(1010);
  const shrink = tracker.onScroll({ offsetY: 2000, contentHeight: 2800, viewportHeight: 464 }, { nowMs: 1030 });
  assert.equal(shrink.nearBottom, true);
  assert.equal(tracker.getSnapshot().visible, false);

  // If the user drags upward while the keyboard guard is active, guard clears immediately.
  tracker.onUserDragStart();
  const dragged = tracker.onScroll({ offsetY: 1600, contentHeight: 2800, viewportHeight: 464 }, { nowMs: 1060 });
  assert.equal(dragged.nearBottom, false);
  assert.equal(tracker.getSnapshot().visible, true);

  // Keyboard guard also expires cleanly after KEYBOARD_GUARD_MS.
  tracker.onScroll({ offsetY: 2336, contentHeight: 2800, viewportHeight: 464 }, { nowMs: 2000 });
  tracker.onKeyboardOpenFollow(2010);
  const afterExpire = tracker.onScroll(
    { offsetY: 1800, contentHeight: 2800, viewportHeight: 464 },
    { nowMs: 2010 + MOBILE_SCROLL_TO_BOTTOM_KEYBOARD_GUARD_MS + 10 },
  );
  assert.equal(afterExpire.nearBottom, false);
  assert.equal(tracker.getSnapshot().visible, true);
});

test('shouldScrollOnUserSend handles both >200px away and 72-200px dead zone without arming idle guard at bottom', () => {
  const tracker = createMobileScrollToBottomTracker();
  tracker.onSessionChange('bot-1:sess-1');

  // At bottom (distance = 20px <= 72px): no jump needed.
  tracker.onScroll({ offsetY: 1980, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1000 });
  assert.equal(tracker.shouldScrollOnUserSend(), false);

  // Inside 72-200px dead zone (distance = 150px): button is still hidden, but sending should settle to bottom.
  tracker.onScroll({ offsetY: 1850, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1100 });
  assert.equal(tracker.getSnapshot().visible, false);
  assert.equal(tracker.shouldScrollOnUserSend(), true);

  // Above 200px (distance = 300px): button visible and sending scrolls to bottom.
  tracker.onScroll({ offsetY: 1700, contentHeight: 2800, viewportHeight: 800 }, { nowMs: 1200 });
  assert.equal(tracker.getSnapshot().visible, true);
  assert.equal(tracker.shouldScrollOnUserSend(), true);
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
