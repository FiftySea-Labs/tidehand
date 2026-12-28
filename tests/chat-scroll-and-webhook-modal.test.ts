import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createChatScrollState } from '../src/renderer/shared/execution/chat-scroll.ts';

test('desktop chat scroll settles to bottom after async empty-to-populated hydration', () => {
  const state = createChatScrollState();

  // Mount before session resolves.
  assert.equal(state.onUpdate({ sessionKey: undefined, count: 0, tailKey: undefined }), 'none');

  // Session resolves while transcript query is still loading (0 messages).
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 0, tailKey: 'interim:0:' }), 'none');
  assert.equal(state.isPendingInitial(), true);

  // Transcript finishes loading asynchronously (30 messages).
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 30, tailKey: 'm30:30:0:' }), 'initial-settle');
  assert.equal(state.isPendingInitial(), false);
  assert.equal(state.isPinned(), true);

  // Prepending older messages changes count without changing tailKey: must NOT jump to bottom.
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 60, tailKey: 'm30:30:0:' }), 'none');
});

test('desktop chat scroll respects user scroll-up and resets cleanly on session switch', () => {
  const state = createChatScrollState(144);

  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 12, tailKey: 'm12:12:0:' }), 'initial-settle');

  // Streaming chunk while pinned near bottom follows tail.
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 13, tailKey: 'm12:12:42:run1' }), 'follow-tail');

  // User scrolls up to read earlier messages: must NOT yank back down.
  state.onUserScrollPosition(420);
  assert.equal(state.isPinned(), false);
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 13, tailKey: 'm12:12:96:run1' }), 'none');

  // Explicit pin (e.g. sending a message) re-enables tail following.
  state.pinToBottom();
  assert.equal(state.isPinned(), true);
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 14, tailKey: 'm14:14:0:' }), 'follow-tail');

  // Switching to another session resets initial-bottom latch even if previously unpinned.
  state.onUserScrollPosition(600);
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-2', count: 0, tailKey: 'interim:0:' }), 'none');
  assert.equal(state.isPendingInitial(), true);
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-2', count: 18, tailKey: 's2-m18:18:0:' }), 'initial-settle');
});

test('desktop chat scroll cancels pending initial settle when user interrupts manually', () => {
  const state = createChatScrollState();

  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 0, tailKey: 'interim:0:' }), 'none');
  state.onUserInterrupt();
  assert.equal(state.isPendingInitial(), false);
  state.onUserScrollPosition(300);
  assert.equal(state.onUpdate({ sessionKey: 'bot-1:sess-1', count: 20, tailKey: 'm20:20:0:' }), 'none');
});

test('desktop chat scroll anchors to first unread message when initialAnchorMessageId is set and waits for initialReady', () => {
  const state = createChatScrollState();

  // Messages arrive while session metadata is still loading -> stay pending until initialReady flips true.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-unread',
      count: 15,
      tailKey: 'm15:15:0:',
      initialReady: false,
      initialAnchorMessageId: undefined,
    }),
    'none',
  );
  assert.equal(state.isPendingInitial(), true);

  // Session metadata resolves with unread start at m11 -> return 'initial-anchor' and do not pin to bottom.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-unread',
      count: 15,
      tailKey: 'm15:15:0:',
      initialReady: true,
      initialAnchorMessageId: 'm11',
    }),
    'initial-anchor',
  );
  assert.equal(state.isPendingInitial(), false);
  assert.equal(state.isPinned(), false);
  assert.equal(state.getInitialAnchorMessageId(), 'm11');

  // Sending a reply pins back to bottom and clears initialAnchorMessageId.
  state.pinToBottom();
  assert.equal(state.isPinned(), true);
  assert.equal(state.getInitialAnchorMessageId(), undefined);
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-unread',
      count: 16,
      tailKey: 'm16:16:0:',
      initialReady: true,
    }),
    'follow-tail',
  );

  // Switching to an already-read session (no initialAnchorMessageId) settles to bottom.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-read',
      count: 8,
      tailKey: 'r8:8:0:',
      initialReady: true,
      initialAnchorMessageId: undefined,
    }),
    'initial-settle',
  );
  assert.equal(state.isPinned(), true);
  assert.equal(state.getInitialAnchorMessageId(), undefined);
});

test('desktop chat scroll promotes stale SWR cache initial-settle to initial-anchor when unread replies arrive', () => {
  const state = createChatScrollState();

  // Frame 0: SWR cache renders yesterday's read messages [m1..m10] -> no unread ID yet.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-swr',
      count: 10,
      tailKey: 'm10:10:0:',
      initialReady: true,
      initialAnchorMessageId: undefined,
    }),
    'initial-settle',
  );

  // Frame 1: fresh page arrives with today's unread replies [m11, m12] before any user scroll.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-swr',
      count: 12,
      tailKey: 'm12:12:0:',
      initialReady: true,
      initialAnchorMessageId: 'm11',
    }),
    'initial-anchor',
  );
  assert.equal(state.isPinned(), false);
  assert.equal(state.getInitialAnchorMessageId(), 'm11');

  // Subsequent updates while reading unread messages must NOT re-trigger initial-anchor.
  assert.equal(
    state.onUpdate({
      sessionKey: 'bot-1:sess-swr',
      count: 13,
      tailKey: 'm13:13:0:',
      initialReady: true,
      initialAnchorMessageId: 'm11',
    }),
    'none',
  );

  // If the user interrupted before the fresh page arrived, SWR promotion must NOT yank them.
  const interrupted = createChatScrollState();
  assert.equal(
    interrupted.onUpdate({
      sessionKey: 'bot-1:sess-swr-2',
      count: 10,
      tailKey: 'm10:10:0:',
      initialReady: true,
      initialAnchorMessageId: undefined,
    }),
    'initial-settle',
  );
  interrupted.onUserInterrupt();
  interrupted.onUserScrollPosition(300);
  assert.equal(
    interrupted.onUpdate({
      sessionKey: 'bot-1:sess-swr-2',
      count: 12,
      tailKey: 'm12:12:0:',
      initialReady: true,
      initialAnchorMessageId: 'm11',
    }),
    'none',
  );
});

test('desktop chat scroll controller guards virtualizer scrollToIndex against onScroll self-cancellation', async () => {
  const { createChatScrollController } = await import('../src/renderer/shared/execution/chat-scroll.ts');
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let scrollTop = 0;
  const fakeEl = {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v: number) {
      scrollTop = v;
    },
    scrollHeight: 4000,
    clientHeight: 600,
    children: [],
    addEventListener(type: string, cb: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
  } as unknown as HTMLElement;

  const rafQueue: Array<() => void> = [];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(() => cb(performance.now()));
    return rafQueue.length;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  try {
    let alignCalls = 0;
    const ctrl = createChatScrollController({
      anchorToMessage: () => {
        alignCalls += 1;
        // Simulate virtualizer.scrollToIndex mutating scrollTop and dispatching a native scroll event.
        fakeEl.scrollTop = 1800;
        for (const cb of listeners.get('scroll') ?? []) cb({});
        return true;
      },
    });
    ctrl.attach(fakeEl);
    ctrl.update({
      sessionKey: 'bot-1:sess-virt',
      count: 50,
      tailKey: 'm50:50:0:',
      initialReady: true,
      initialAnchorMessageId: 'm41',
    });

    assert.equal(alignCalls, 1);
    assert.equal(rafQueue.length, 1);
    // Run raf1 -> MUST NOT have been cancelled by the scroll event emitted inside anchorToMessage!
    rafQueue.shift()!();
    assert.equal(alignCalls, 2);
    assert.equal(fakeEl.scrollTop, 1800);
    ctrl.dispose();
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('webhook and group modals use canonical live-form and footer layout without unstyled form classes', () => {
  const files = [
    'src/renderer/features/operations/EntityAutomationSection.tsx',
    'src/renderer/features/groups/GroupManageModal.tsx',
    'src/renderer/features/groups/GroupCreateModal.tsx',
  ];
  for (const rel of files) {
    const source = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(source, /class="form(\s|")/, `${rel} must not use unstyled .form class`);
    assert.doesNotMatch(source, /class="form-actions"/, `${rel} must not use unstyled .form-actions class`);
    assert.match(source, /class="live-form/, `${rel} must use canonical .live-form container`);
    assert.match(source, /<footer>/, `${rel} must use canonical modal <footer> actions`);
  }
});

test('sidebar removes inline star pin buttons and uses dual-state Thumbtack pin icon inside unified entity menu', () => {
  const sidebarSrc = readFileSync(join(process.cwd(), 'src/renderer/app/Sidebar.tsx'), 'utf8');
  const menuSrc = readFileSync(join(process.cwd(), 'src/renderer/app/EntityActionMenu.tsx'), 'utf8');
  const iconsSrc = readFileSync(join(process.cwd(), 'src/renderer/ui/icons.tsx'), 'utf8');

  assert.doesNotMatch(sidebarSrc, /sidebar-pin-btn/, 'Sidebar rows must not render inline pin star buttons');
  assert.doesNotMatch(sidebarSrc, /<Icon name="star"/, 'Sidebar must not use legacy blobby star icon for pin');
  assert.match(sidebarSrc, /<EntityActionMenu\b/);
  assert.match(menuSrc, /<Icon name="pin"[^>]*filled=\{isPinned\(\)\}/);
  assert.match(iconsSrc, /import Thumbtack from 'reicon\/icons\/Thumbtack';/);
  assert.match(iconsSrc, /weight: filled \? 'Filled' : 'Outline'/);
});

test('modal forms and group pickers lock grid track width to prevent horizontal overflow from long subtitles', () => {
  const liveCss = readFileSync(join(process.cwd(), 'src/renderer/ui/live.css'), 'utf8');
  const baseCss = readFileSync(join(process.cwd(), 'src/renderer/ui/base.css'), 'utf8');
  const groupsCss = readFileSync(join(process.cwd(), 'src/renderer/features/groups/groups.css'), 'utf8');

  assert.match(liveCss, /\.live-form,\s*\.live-stack\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
  assert.match(baseCss, /\.dialog-body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
  assert.match(groupsCss, /\.group-picker-block\s*\{[^}]*min-width:\s*0;/s);
  assert.match(groupsCss, /\.group-picker-row\s*\{[^}]*min-width:\s*0;/s);
});
