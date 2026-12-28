import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createInitialBottomScrollTracker,
  createMobileChatListResetKeyTracker,
  createMobileInitialSettleScheduler,
  createMobileUnreadAnchorCoordinator,
  deriveMobileBotScrollTailState,
  estimateMobileMessageHeight,
} from './features/bots/initialScrollBottom';

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('mobile initial bottom tracker fires on async 0 -> N hydration and settles during measurement window', () => {
  const tracker = createInitialBottomScrollTracker(400);

  // Mount before session resolves.
  assert.equal(tracker.onMessagesChange(undefined, 0, 1000), false);

  // Session resolves before messages arrive.
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 0, 1010), false);
  assert.equal(tracker.isSettling(1010), true);

  // Messages arrive asynchronously: trigger immediate bottom jump.
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 25, 1050), true);
  assert.equal(tracker.isSettling(1200), true);

  // Variable-height items finish measuring inside the settle window.
  assert.equal(tracker.onContentSizeChange(25, 1250), true);

  // Subsequent updates after settle window do not force jump again.
  assert.equal(tracker.onContentSizeChange(25, 1500), false);
  assert.equal(tracker.isSettling(1500), false);
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 26, 1520), false);
});

test('mobile initial bottom tracker yields immediately on user drag and loadOlder, and resets on session switch', () => {
  const tracker = createInitialBottomScrollTracker(400);

  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 20, 2000), true);
  assert.equal(tracker.isSettling(2100), true);

  // User starts dragging upward: immediately stop settling.
  tracker.onUserDrag();
  assert.equal(tracker.isSettling(2120), false);
  assert.equal(tracker.onContentSizeChange(20, 2120), false);

  // Switching to another session resets user drag and pending initial scroll.
  assert.equal(tracker.onMessagesChange('bot-1:sess-2', 0, 2200), false);
  assert.equal(tracker.onMessagesChange('bot-1:sess-2', 14, 2250), true);

  // Loading older history cancels remaining settle window so position is preserved.
  tracker.onLoadOlder();
  assert.equal(tracker.isSettling(2300), false);
  assert.equal(tracker.onContentSizeChange(34, 2300), false);
});

test('mobile tail-update tracker handles cache-to-Relay sync, landing verification, and ignores older prepends', () => {
  const tracker = createInitialBottomScrollTracker(1200);

  // Cached messages render immediately on open.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 20, 'm20', { isNearBottom: true, nowMs: 1000 }), 'initial');
  assert.equal(tracker.needsCorrection(1050), true);

  // LegendList undershoots estimated bottom (offset 1200, content 3000, viewport 700 -> 1100px short).
  tracker.onScrollMetrics({ offsetY: 1200, contentHeight: 3000, viewportHeight: 700 }, 1080);
  assert.equal(tracker.needsCorrection(1100), true);

  // Retry lands within 24px tolerance -> no further blind correction needed.
  tracker.onScrollMetrics({ offsetY: 2290, contentHeight: 3000, viewportHeight: 700 }, 1180);
  assert.equal(tracker.needsCorrection(1200), false);

  // Content shrinking (e.g. collapsing a thinking trace) while already landed must NOT pull back down.
  assert.equal(tracker.onContentSizeChange(20, 1210, 2800), false);

  // Async image expands content height inside settle window -> needsCorrection flips back to true.
  assert.equal(tracker.onContentSizeChange(20, 1400, 3400), true);
  assert.equal(tracker.needsCorrection(1420), true);

  // Once landed and height stays stable for >= 260ms, settle window converges early.
  tracker.onScrollMetrics({ offsetY: 2700, contentHeight: 3400, viewportHeight: 700 }, 1440);
  assert.equal(tracker.isSettling(1500), true);
  assert.equal(tracker.isSettling(1710), false);

  // Fresh Relay sync arrives after convergence with newer tail message while pinned -> tail-append.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 22, 'm22', { isNearBottom: true, nowMs: 2600 }), 'tail-append');
  assert.equal(tracker.isSettling(2800), true);

  // Prepending older history increases count without changing tailKey -> must NOT jump to bottom.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 52, 'm22', { isNearBottom: false, nowMs: 3400 }), 'none');

  // If user scrolled away, incoming tail update must NOT yank back down.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 53, 'm23', { isNearBottom: false, nowMs: 3500 }), 'none');

  // After dragging up earlier in the session, returning near bottom restores tail-append follow.
  tracker.onUserDrag();
  assert.equal(tracker.onTailUpdate('bot-1:s1', 54, 'm24', { isNearBottom: false, nowMs: 3600 }), 'none');
  assert.equal(tracker.onTailUpdate('bot-1:s1', 55, 'm25', { isNearBottom: true, nowMs: 3700 }), 'tail-append');
});

test('mobile initial tracker prevents early onContentSizeChange from stealing initial burst and yields on iPad wheel scroll-up', () => {
  const tracker = createInitialBottomScrollTracker(1800);

  // Session opens with 0 messages, then layout fires onContentSizeChange before passive useEffect onTailUpdate.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 0, undefined, { isNearBottom: true, nowMs: 1000 }), 'none');
  assert.equal(tracker.onContentSizeChange(20, 1020, 2400), true);
  // Passive effect still receives full 'initial' (not downgraded to 'tail-append').
  assert.equal(tracker.onTailUpdate('bot-1:s1', 20, 'm20', { isNearBottom: true, nowMs: 1030 }), 'initial');

  // Lands at bottom, then iPad trackpad wheel scrolls decisively upward after initial clamp floor.
  tracker.onScrollMetrics({ offsetY: 1700, contentHeight: 2400, viewportHeight: 700 }, 1060);
  // Early bounce inside 550ms LegendList clamp window must NOT falsely cancel settlement.
  tracker.onScrollMetrics({ offsetY: 1620, contentHeight: 2400, viewportHeight: 700 }, 1120);
  assert.equal(tracker.isSettling(1150), true);
  // Re-lands at bottom, then user scrolls decisively up with trackpad after 550ms floor -> cancels settle.
  tracker.onScrollMetrics({ offsetY: 1700, contentHeight: 2400, viewportHeight: 700 }, 1500);
  tracker.onScrollMetrics({ offsetY: 1580, contentHeight: 2400, viewportHeight: 700 }, 1620);
  assert.equal(tracker.isSettling(1620), false);
  assert.equal(tracker.needsCorrection(1620), false);
});

test('mobile settle scheduler keeps in-flight timers alive across same-session updates and cancels on session switch or drag', () => {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { runAt: number; cb: () => void }>();
  const rafs = new Map<number, () => void>();
  let scrollCalls = 0;

  const advanceTo = (targetMs: number) => {
    nowMs = targetMs;
    for (const [id, cb] of [...rafs.entries()]) {
      rafs.delete(id);
      cb();
    }
    for (const [id, entry] of [...timers.entries()].sort((a, b) => a[1].runAt - b[1].runAt)) {
      if (entry.runAt <= nowMs) {
        timers.delete(id);
        entry.cb();
      }
    }
  };

  const tracker = createInitialBottomScrollTracker(1800);
  const scheduler = createMobileInitialSettleScheduler({
    tracker,
    onMarkNearBottom: () => {},
    scrollToEnd: () => {
      scrollCalls += 1;
    },
    env: {
      requestAnimationFrame: (cb) => {
        const id = nextTimerId++;
        rafs.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafs.delete(id);
      },
      setTimeout: (cb, delayMs) => {
        const id = nextTimerId++;
        timers.set(id, { runAt: nowMs + delayMs, cb });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
      now: () => nowMs,
    },
  });

  // Initial cached hydration schedules full burst; undershooting metrics require late retries.
  assert.equal(tracker.onTailUpdate('bot-1:s1', 20, 'm20', { isNearBottom: true, nowMs }), 'initial');
  scheduler.schedule('initial');
  tracker.onScrollMetrics({ offsetY: 1000, contentHeight: 3000, viewportHeight: 700 }, 1020);

  // Same-session count update at t=50ms with identical tailKey (e.g. metadata refresh) must NOT cancel timers.
  nowMs = 1050;
  assert.equal(tracker.onTailUpdate('bot-1:s1', 20, 'm20', { isNearBottom: true, nowMs }), 'none');
  advanceTo(1400);
  // rAF + 60ms + 180ms + 380ms all fired because timers survived.
  assert.ok(scrollCalls >= 4);

  // User drag cancels remaining 750ms/1250ms checkpoints immediately.
  const beforeDrag = scrollCalls;
  scheduler.cancel();
  tracker.onUserDrag();
  advanceTo(2600);
  assert.equal(scrollCalls, beforeDrag);
});

test('mobile chat list reset key keeps first-message draft stable and resets on concrete session or entity switch', () => {
  const tracker = createMobileChatListResetKeyTracker();

  const k0 = tracker.resolve('bot-1', undefined);
  // First message binds concrete session ID on fresh draft: must keep identical key (no remount flash).
  assert.equal(tracker.resolve('bot-1', 'sess-1'), k0);
  assert.equal(tracker.resolve('bot-1', 'sess-1'), k0);

  // Switching to a different concrete session rotates the key to reset LegendList cleanly.
  const k1 = tracker.resolve('bot-1', 'sess-2');
  assert.notEqual(k1, k0);
  assert.equal(tracker.resolve('bot-1', 'sess-2'), k1);

  // Switching to a new empty draft session rotates the key.
  const k2 = tracker.resolve('bot-1', undefined);
  assert.notEqual(k2, k1);

  // Switching entity (e.g. tablet split-view bot switch) rotates the key.
  const k3 = tracker.resolve('bot-2', 'sess-9');
  assert.notEqual(k3, k2);
});

test('mobile message height estimator differentiates short prompts, long markdown/code replies, media, and A2UI blocks', () => {
  const systemH = estimateMobileMessageHeight({ role: 'system', kind: 'compaction', text: 'Compacted' });
  const shortUserH = estimateMobileMessageHeight({ role: 'user', text: 'Hi' });
  const longAssistantH = estimateMobileMessageHeight({
    role: 'assistant',
    text: `${'Detailed analysis line.\n'.repeat(80)}\`\`\`ts\nconst x = 1;\n\`\`\``,
  });
  const mediaUserH = estimateMobileMessageHeight({
    role: 'user',
    text: 'Check this',
    attachments: [{ kind: 'image', mimeType: 'image/png' }],
  });
  const a2uiAssistantH = estimateMobileMessageHeight({
    role: 'assistant',
    text: 'Please choose:',
    uiBlocks: [{ kind: 'a2ui' }],
  });

  assert.ok(systemH < shortUserH);
  assert.ok(longAssistantH > 500);
  assert.ok(mediaUserH > shortUserH + 150);
  assert.ok(a2uiAssistantH > 300);
});

test('mobile BOT scroll tail state includes unpersisted streaming row, failed run card, and inline attentions', () => {
  const withLive = deriveMobileBotScrollTailState({
    messages: [{ id: 'm1', role: 'user' }],
    activeStreamRunId: 'run-9',
    hasActiveStreamRow: true,
    failedRunId: undefined,
    isStreaming: true,
    inlineAttentionIds: [],
  });
  assert.equal(withLive.displayCount, 2);
  assert.equal(withLive.tailActivityKey, 'run:run-9');

  const withFailed = deriveMobileBotScrollTailState({
    messages: [{ id: 'm1', role: 'user' }],
    activeStreamRunId: undefined,
    hasActiveStreamRow: false,
    failedRunId: 'run-fail-1',
    isStreaming: false,
    inlineAttentionIds: ['att-1'],
  });
  assert.equal(withFailed.displayCount, 1);
  assert.equal(withFailed.tailActivityKey, 'm1|err:run-fail-1|att:att-1');
});

test('mobile BOT and group chat screens wire list reset keys, display-count initialScrollIndex, estimated sizes, and non-cancelling settle hook', () => {
  const streamSrc = readFileSync(join(mobileRoot, 'src/components/BotChatStreamView.tsx'), 'utf8');
  const botScreenSrc = [
    'src/features/bots/EmbeddedBotChatView.tsx',
    'src/features/bots/useEmbeddedBotChatNavigation.ts',
    'src/features/chat/useMobileInitialBottomScroll.ts',
  ]
    .map((rel) => readFileSync(join(mobileRoot, rel), 'utf8'))
    .join('\n');
  const groupCombinedSrc = [
    'src/features/groups/EmbeddedGroupChatView.tsx',
    'src/components/group-chat/GroupChatMessageList.tsx',
  ]
    .map((rel) => readFileSync(join(mobileRoot, rel), 'utf8'))
    .join('\n');

  assert.match(streamSrc, /key=\{props\.listInstanceKey\}/);
  assert.match(streamSrc, /getEstimatedItemSize=\{estimateBotMessageItemSize\}/);
  assert.match(streamSrc, /initialScrollIndex=\{effectiveInitialScrollIndex\}/);
  assert.match(streamSrc, /maintainScrollAtEnd=\{shouldMaintainScrollAtEnd\}/);
  assert.match(streamSrc, /MobileUnreadDivider/);
  assert.match(streamSrc, /onScrollBeginDrag=\{props\.onScrollBeginDrag\}/);
  assert.match(streamSrc, /onContentSizeChange=\{props\.onContentSizeChange\}/);

  assert.match(botScreenSrc, /useMobileInitialBottomScroll\(/);
  assert.match(botScreenSrc, /useMobileSessionUnreadAnchor\(/);
  assert.match(botScreenSrc, /listInstanceKey=\{listInstanceKey\}/);
  assert.match(botScreenSrc, /initialScrollIndex=\{initialScrollIndex\}/);
  assert.match(botScreenSrc, /maintainScrollAtEnd=\{maintainScrollAtEnd\}/);
  assert.match(botScreenSrc, /unreadDividerMessageId=\{unreadDividerMessageId\}/);
  assert.match(botScreenSrc, /initialAnchorIndex:\s*unreadAnchor\.unreadAnchorIndex/);
  assert.match(botScreenSrc, /onBeforeJumpToBottom:\s*initialBottom\.onBeforeNavigate/);
  assert.match(botScreenSrc, /scrollToEnd\(\{ animated: false \}\)/);
  assert.match(botScreenSrc, /createMobileInitialSettleScheduler/);

  assert.match(groupCombinedSrc, /useMobileInitialBottomScroll\(/);
  assert.match(groupCombinedSrc, /useMobileSessionUnreadAnchor\(/);
  assert.match(groupCombinedSrc, /onBeforeJumpToBottom:\s*initialBottom\.onBeforeNavigate/);
  assert.match(groupCombinedSrc, /listInstanceKey=\{initialBottom\.listInstanceKey\}/);
  assert.match(groupCombinedSrc, /key=\{listInstanceKey\}/);
  assert.match(groupCombinedSrc, /getEstimatedItemSize=\{estimateGroupMessageItemSize\}/);
  assert.match(groupCombinedSrc, /initialScrollIndex=\{initialBottom\.initialScrollIndex\}/);
  assert.match(groupCombinedSrc, /maintainScrollAtEnd=\{initialBottom\.maintainScrollAtEnd\}/);
  assert.match(groupCombinedSrc, /unreadDividerMessageId=\{groupUnreadAnchor\.unreadDividerMessageId\}/);
  assert.match(groupCombinedSrc, /MobileUnreadDivider/);
});

test('mobile unread anchor coordinator handles late-arriving session metadata, jump-to-bottom cancel, and session switches', () => {
  const coordinator = createMobileUnreadAnchorCoordinator();

  // Frame 0: cached messages render before session metadata resolves -> no anchor yet.
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s1', displayCount: 20, initialAnchorIndex: undefined }), {
    action: 'none',
  });

  // Frame 1: session metadata resolves with first unread at index 14 -> anchors once even when tail didn't change.
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s1', displayCount: 20, initialAnchorIndex: 14 }), {
    action: 'anchor',
    index: 14,
  });
  assert.equal(coordinator.isSettledOrInterrupted(), true);

  // Subsequent re-renders on the same session must NOT re-trigger anchor.
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s1', displayCount: 21, initialAnchorIndex: 14 }), {
    action: 'none',
  });

  // Switching to a second session resets latch; tapping Jump-to-Bottom or dragging before metadata arrives blocks anchoring.
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s2', displayCount: 15, initialAnchorIndex: undefined }), {
    action: 'none',
  });
  coordinator.onInterrupt();
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s2', displayCount: 15, initialAnchorIndex: 9 }), {
    action: 'none',
  });

  // Switching to a third session with immediate unread messages anchors cleanly.
  assert.deepEqual(coordinator.evaluate({ sessionKey: 'bot-1:s3', displayCount: 30, initialAnchorIndex: 22 }), {
    action: 'anchor',
    index: 22,
  });
});
