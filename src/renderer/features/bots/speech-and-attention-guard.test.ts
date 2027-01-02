import assert from 'node:assert/strict';
import test from 'node:test';
import { ATTENTION_SWAP_GUARD_MS, createAttentionSwapGuardTracker } from '../../shared/execution/attention-swap-guard';
import {
  createOpenAttentionScrollAnchor,
  createVirtualRowMeasureRef,
  POST_JUMP_REMEASURE_FRAMES,
  schedulePostJumpRemeasure,
} from '../../shared/execution/chat-virtual-jump';
import { createSpeechWebAudioSession, SPEECH_AUDIO_IDLE_SUSPEND_MS } from './speech-audio-player';

interface FakeBufferSource {
  buffer: AudioBuffer | null;
  playbackRate: { value: number };
  onended: (() => void) | null;
  started: boolean;
  stopped: boolean;
  connect: () => void;
  disconnect: () => void;
  start: () => void;
  stop: () => void;
}

function createFakeAudioContext() {
  const sources: FakeBufferSource[] = [];
  let state: AudioContextState = 'running';
  let suspendCalls = 0;
  let resumeCalls = 0;
  let closeCalls = 0;

  const ctx = {
    get state() {
      return state;
    },
    destination: {} as AudioDestinationNode,
    createBufferSource(): AudioBufferSourceNode {
      const src: FakeBufferSource = {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        started: false,
        stopped: false,
        connect() {},
        disconnect() {},
        start() {
          src.started = true;
        },
        stop() {
          src.stopped = true;
        },
      };
      sources.push(src);
      return src as unknown as AudioBufferSourceNode;
    },
    async suspend() {
      suspendCalls += 1;
      state = 'suspended';
    },
    async resume() {
      resumeCalls += 1;
      state = 'running';
    },
    async close() {
      closeCalls += 1;
      state = 'closed';
    },
  } as unknown as AudioContext;

  return {
    ctx,
    sources,
    getStats: () => ({ state, suspendCalls, resumeCalls, closeCalls }),
  };
}

test('createSpeechWebAudioSession suspends idle AudioContext after 10s and seamlessly resumes on next playBuffer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = createFakeAudioContext();
  const session = createSpeechWebAudioSession(fake.ctx);
  const dummyBuffer = {} as AudioBuffer;

  let endedCount = 0;
  session.playBuffer(dummyBuffer, 1.0, () => {
    endedCount += 1;
  });
  assert.equal(fake.sources.length, 1);

  // Utterance finishes -> 10_000ms idle timer arms.
  fake.sources[0]!.onended?.();
  assert.equal(endedCount, 1);
  t.mock.timers.tick(SPEECH_AUDIO_IDLE_SUSPEND_MS - 1);
  assert.equal(fake.getStats().suspendCalls, 0);

  t.mock.timers.tick(1);
  assert.equal(fake.getStats().suspendCalls, 1);
  assert.equal(fake.getStats().state, 'suspended');

  // Next utterance automatically resumes suspended context and cancels any stale idle timer.
  session.playBuffer(dummyBuffer, 1.25, () => {
    endedCount += 1;
  });
  assert.equal(fake.getStats().resumeCalls, 1);
  assert.equal(fake.getStats().state, 'running');

  // stop() also arms 10s idle suspend; dispose() cancels pending timer cleanly without extra suspend().
  session.stop();
  t.mock.timers.tick(5_000);
  session.dispose();
  t.mock.timers.tick(SPEECH_AUDIO_IDLE_SUSPEND_MS);
  assert.equal(fake.getStats().suspendCalls, 1);
  assert.equal(fake.getStats().closeCalls, 1);
});

test('500ms attention card-swap guard allows instant first click on single card while blocking rapid card-replacement taps', () => {
  let now = 10_000;
  const tracker = createAttentionSwapGuardTracker({
    now: () => now,
  });

  // 1. Fresh single card mount: zero delay so initial click is instant.
  const cardA = tracker.createCardScope();
  assert.equal(cardA.observeItem('att-1', true), 0);
  assert.equal(cardA.isBlockedNow(), false);

  // 2. Submitting decision on att-1 arms 500ms guard across both same-instance swap and newly mounted card instances.
  tracker.recordDecisionSubmitted();
  assert.equal(cardA.isBlockedNow(), true);

  now += 40;
  // Same component instance swaps to att-2:
  const remSameInstance = cardA.observeItem('att-2', true);
  assert.equal(remSameInstance, ATTENTION_SWAP_GUARD_MS);
  assert.equal(cardA.isBlockedNow(), true);

  // Separate newly mounted component instance for att-2 40ms after decision:
  const freshCardB = tracker.createCardScope();
  assert.equal(freshCardB.observeItem('att-2', true), ATTENTION_SWAP_GUARD_MS - 40);
  assert.equal(freshCardB.isBlockedNow(), true);

  // Advance past 500ms window -> unblocked.
  now += ATTENTION_SWAP_GUARD_MS + 1;
  assert.equal(cardA.observeItem('att-2', true), 0);
  assert.equal(cardA.isBlockedNow(), false);
  assert.equal(freshCardB.observeItem('att-2', true), 0);
  assert.equal(freshCardB.isBlockedNow(), false);

  // 3. Queue navigation swap (att-2 -> att-3) without a prior decision also arms 500ms guard.
  const remNavSwap = cardA.observeItem('att-3', true);
  assert.equal(remNavSwap, ATTENTION_SWAP_GUARD_MS);
  assert.equal(cardA.isBlockedNow(), true);
  now += ATTENTION_SWAP_GUARD_MS;
  assert.equal(cardA.observeItem('att-3', true), 0);
  assert.equal(cardA.isBlockedNow(), false);
});

test('createVirtualRowMeasureRef detaches unmounted rows via coalesced measureElement(null) microtask without ref-scope onCleanup', async () => {
  const calls: Array<HTMLElement | null> = [];
  const cleanups: Array<() => void> = [];
  const controller = createVirtualRowMeasureRef<HTMLElement>((el) => calls.push(el));

  const row1 = { id: 'r1' } as unknown as HTMLElement;
  const row2 = { id: 'r2' } as unknown as HTMLElement;
  controller.registerRowCleanup((fn) => cleanups.push(fn));
  controller.ref(row1);
  controller.registerRowCleanup((fn) => cleanups.push(fn));
  controller.ref(row2);
  assert.deepEqual(calls, [row1, row2]);
  assert.equal(cleanups.length, 2);

  // Both rows unmount in the same synchronous Solid disposal batch -> single coalesced measureElement(null).
  cleanups[0]!();
  cleanups[1]!();
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assert.deepEqual(calls, [row1, row2, null]);
});

test('schedulePostJumpRemeasure runs 4-rAF post-settle pass and remeasures drifted virtual rows', () => {
  const rafQueue: FrameRequestCallback[] = [];
  let liveRowHeight = 140;
  const fakeRow = {
    isConnected: true,
    offsetHeight: 140,
    getAttribute: (attr: string) => (attr === 'data-index' ? '12' : null),
    getBoundingClientRect: () => ({ height: liveRowHeight }) as DOMRect,
  } as unknown as HTMLElement;

  const fakeScroller = {
    querySelectorAll: () => [fakeRow],
  } as unknown as HTMLElement;

  const measuredElements: Array<HTMLElement | null> = [];
  let measureCalls = 0;

  schedulePostJumpRemeasure({
    scroller: fakeScroller,
    measureElement: (el) => measuredElements.push(el),
    measure: () => {
      measureCalls += 1;
    },
    getExpectedSize: () => 140,
    raf: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelRaf: () => {},
  });

  // Frame 1: height matches expected 140 -> no redundant remeasure.
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()!(16);
  assert.equal(measureCalls, 0);

  // Frame 2: tall code block finishes layout and expands to 460px -> remeasured!
  liveRowHeight = 460;
  rafQueue.shift()!(32);
  assert.equal(measureCalls, 1);
  assert.deepEqual(measuredElements, [fakeRow]);

  // Frame 3 & Frame 4: stable at 460px -> completes 4-frame budget and stops queuing rAFs.
  rafQueue.shift()!(48);
  rafQueue.shift()!(64);
  assert.equal(rafQueue.length, 0);
  assert.equal(POST_JUMP_REMEASURE_FRAMES, 4);
  assert.equal(measureCalls, 1);
});

test('createOpenAttentionScrollAnchor compensates scrollTop when upstream insertion pushes a hovered/focused approval card downward', () => {
  const listeners = new Map<string, EventListener>();
  let scrollTop = 200;
  let scrollHeight = 1_200;
  let cardLayoutOffsetTop = 520;

  const fakeCard = {
    isConnected: true,
    contains(node: Node | null) {
      return (node as unknown) === fakeCard;
    },
    matches: () => false,
    getBoundingClientRect: () =>
      ({
        top: cardLayoutOffsetTop - scrollTop,
        bottom: cardLayoutOffsetTop - scrollTop + 180,
      }) as DOMRect,
  } as unknown as HTMLElement;

  const fakeScroller = {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(next: number) {
      scrollTop = next;
    },
    get scrollHeight() {
      return scrollHeight;
    },
    clientHeight: 600,
    contains: () => true,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }) as DOMRect,
    querySelectorAll: () => [fakeCard],
    addEventListener: (type: string, cb: EventListener) => {
      listeners.set(type, cb);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
  } as unknown as HTMLElement;

  const prevNodeCtor = (globalThis as { Node?: unknown }).Node;
  class FakeNode {}
  Object.setPrototypeOf(fakeCard, FakeNode.prototype);
  (globalThis as { Node?: unknown }).Node = FakeNode;

  try {
    const anchor = createOpenAttentionScrollAnchor({
      getScrollElement: () => fakeScroller,
      adjustScrollTop: (compute) => {
        scrollTop = compute(fakeScroller);
      },
    });
    anchor.attach(fakeScroller);

    // Without hover/focus, upstream growth does not touch scrollTop.
    cardLayoutOffsetTop += 80;
    assert.equal(anchor.reconcileAfterUpstreamGrowth(), 0);
    assert.equal(scrollTop, 200);

    // Pointer hovers the inline approval card (card sits at viewportTop = 600 - 200 = 400).
    listeners.get('pointerover')?.({ target: fakeCard } as unknown as Event);

    // Upstream message inserts +150px above the card -> scrollTop compensates by +150 so viewportTop stays 400!
    cardLayoutOffsetTop += 150;
    scrollHeight += 150;
    const applied = anchor.reconcileAfterUpstreamGrowth();
    assert.equal(applied, 150);
    assert.equal(scrollTop, 350);
    assert.equal(fakeCard.getBoundingClientRect().top, 400);

    anchor.dispose();
  } finally {
    (globalThis as { Node?: unknown }).Node = prevNodeCtor;
  }
});
