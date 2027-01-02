import { createRoot, createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeHostInvalidation } from '../../src/renderer/app/host';
import { inferWatchedScopes, shouldRefreshForScopes } from '../../src/renderer/app/query-stabilizer';
import { resetUnreadSuppressionState, useForegroundAutoMarkRead } from '../../src/renderer/app/unread-suppression';
import { createChatScrollController } from '../../src/renderer/shared/execution/chat-scroll';
import {
  createChatVirtualizer,
  VIRTUALIZATION_ENABLE_THRESHOLD,
} from '../../src/renderer/shared/execution/createChatVirtualizer';
import {
  installAmbientMotionGate,
  isAmbientMotionPaused,
  subscribeAmbientMotionPaused,
  UNFOCUSED_DWELL_PAUSE_MS,
} from '../../src/renderer/ui/motion/ambient-gate';
import { flushUi } from './render-helper';

describe('Unread conversation open performance, ResizeObserver loop prevention, and Cmd+Tab ambient gate', () => {
  afterEach(() => {
    resetUnreadSuppressionState();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('useForegroundAutoMarkRead deduplicates in-flight markRead and emits scoped invalidation instead of global refreshHostViews', async () => {
    const prevTidehand = window.tidehand;
    const invoked: Array<{ action: string; input: unknown }> = [];
    let resolveMarkRead!: () => void;

    window.tidehand = {
      invoke: (action: string, input?: unknown) => {
        invoked.push({ action, input });
        if (action === 'conversations.markRead') {
          return new Promise((resolve) => {
            resolveMarkRead = () => resolve({ ok: true, value: { id: 'sess-1', lastReadAt: 5_000 } });
          });
        }
        return Promise.resolve({ ok: true, value: null });
      },
      subscribe: () => () => {},
    } as unknown as typeof window.tidehand;

    const invalidationEvents: Array<readonly string[] | undefined> = [];
    const unsub = subscribeHostInvalidation((scopes) => {
      invalidationEvents.push(scopes);
    });

    const [tick, setTick] = createSignal(0);
    let dispose!: () => void;
    try {
      createRoot((d) => {
        dispose = d;
        useForegroundAutoMarkRead({
          kind: 'bot',
          entityId: () => 'bot-1',
          sessionId: () => 'sess-1',
          unread: () => {
            tick();
            return true;
          },
          latestReplyAt: () => 5_000,
          windowFocused: () => true,
        });
      });

      flush();
      // Trigger another reactive evaluation while markRead is still in flight -> must not send a second RPC.
      setTick(1);
      flush();
      expect(invoked.filter((c) => c.action === 'conversations.markRead')).toHaveLength(1);

      resolveMarkRead();
      await flushUi();

      expect(invalidationEvents).toHaveLength(1);
      expect(invalidationEvents[0]).toEqual(['bot_sessions', 'inbox_triage']);

      // Verify `conversations.page`, `projects.list`, `runs.list`, and `models.list` are NOT invalidated by `markRead` scopes!
      const markReadEvent = { scopes: invalidationEvents[0] };
      expect(shouldRefreshForScopes(inferWatchedScopes('conversations.page'), markReadEvent)).toBe(false);
      expect(
        shouldRefreshForScopes(inferWatchedScopes('groupChats.messages.page'), {
          scopes: ['group_sessions', 'inbox_triage'],
        }),
      ).toBe(false);
      expect(shouldRefreshForScopes(inferWatchedScopes('projects.list'), markReadEvent)).toBe(false);
      expect(shouldRefreshForScopes(inferWatchedScopes('runs.list'), markReadEvent)).toBe(false);
      expect(shouldRefreshForScopes(inferWatchedScopes('models.list'), markReadEvent)).toBe(false);
      // While sidebar / session list / inbox DO refresh as expected:
      expect(shouldRefreshForScopes(inferWatchedScopes('conversations.list'), markReadEvent)).toBe(true);
      expect(shouldRefreshForScopes(inferWatchedScopes('bots.list'), markReadEvent)).toBe(true);
      expect(shouldRefreshForScopes(inferWatchedScopes('inbox.snapshot'), markReadEvent)).toBe(true);
    } finally {
      dispose?.();
      unsub();
      window.tidehand = prevTidehand;
    }
  });

  it('defers unread-anchor ResizeObserver realignment to a single coalesced rAF instead of mutating synchronously inside ResizeObserver', () => {
    let roCallback: (() => void) | undefined;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(performance.now()));
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    try {
      const scroller = document.createElement('div');
      Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
      Object.defineProperty(scroller, 'scrollHeight', { value: 4_800, configurable: true });

      let anchorCalls = 0;
      const controller = createChatScrollController({
        anchorToMessage: () => {
          anchorCalls += 1;
          scroller.scrollTop = 1_240;
          return true;
        },
      });
      controller.attach(scroller);
      controller.update({
        sessionKey: 'bot-1:sess-unread',
        count: 64,
        tailKey: 'm64:64:0:',
        initialReady: true,
        initialAnchorMessageId: 'm58',
      });

      // Initial synchronous align + 1 scheduled settle rAF.
      expect(anchorCalls).toBe(1);
      rafQueue.length = 0;

      // Fire 5 rapid ResizeObserver notifications in the same frame:
      // 0 synchronous anchorToMessage calls inside ResizeObserver, coalesced into 1 rAF!
      for (let i = 0; i < 5; i += 1) {
        roCallback?.();
      }
      expect(anchorCalls).toBe(1);
      expect(rafQueue).toHaveLength(1);

      rafQueue.shift()!();
      expect(anchorCalls).toBe(2);
      controller.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('pre-positions scrollTop to initialTargetIndex synchronously on virtualized session switch without mounting row 0', () => {
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'clientHeight', { value: 640, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 12_000, configurable: true });
    scroller.scrollTop = 0;

    const [sessionKey, setSessionKey] = createSignal('bot-1:short-sess');
    const [count, setCount] = createSignal(10);
    const [targetIdx, setTargetIdx] = createSignal<number | undefined>(undefined);

    let virtualizer!: ReturnType<typeof createChatVirtualizer>;
    let dispose!: () => void;

    createRoot((d) => {
      dispose = d;
      virtualizer = createChatVirtualizer({
        count,
        sessionKey,
        initialTargetIndex: targetIdx,
        getScrollElement: () => scroller,
        estimateSize: () => 140,
        getItemKey: (idx) => `${sessionKey()}:msg-${idx}`,
      });
    });

    try {
      expect(virtualizer.isVirtualized()).toBe(false);

      // Switch to a 64-message session with first unread reply at index 56:
      setSessionKey('bot-1:long-unread-sess');
      setCount(VIRTUALIZATION_ENABLE_THRESHOLD + 28); // 64
      setTargetIdx(56);
      flush();

      expect(virtualizer.isVirtualized()).toBe(true);
      // Scroll element must already be pre-positioned near index 56 (> 7,000px), never left at 0!
      expect(scroller.scrollTop).toBeGreaterThan(7_000);

      // Two-stage hydration (CR P1-3): switching to another unread session that starts with 1 streaming stub
      // (`count = 1`, `!isVirt`) before 64 persisted messages arrive must NOT drop pre-positioning!
      scroller.scrollTop = 0;
      setSessionKey('bot-1:two-stage-unread-sess');
      setCount(1);
      setTargetIdx(undefined);
      flush();
      expect(virtualizer.isVirtualized()).toBe(false);

      setCount(VIRTUALIZATION_ENABLE_THRESHOLD + 28); // 64
      setTargetIdx(50);
      flush();
      expect(virtualizer.isVirtualized()).toBe(true);
      expect(scroller.scrollTop).toBeGreaterThan(6_000);
    } finally {
      dispose();
    }
  });

  it('pauses ambient motion after Cmd+Tab blur even when Chromium never fires pointerleave', () => {
    vi.useFakeTimers();
    const events: boolean[] = [];
    const unsub = subscribeAmbientMotionPaused((paused) => events.push(paused));
    const dispose = installAmbientMotionGate();

    try {
      window.dispatchEvent(new Event('focus'));
      document.documentElement.dispatchEvent(new Event('pointerenter'));
      expect(isAmbientMotionPaused()).toBe(false);

      // Simulate Cmd+Tab: window loses focus while cursor stays stationary inside window bounds (no pointerleave).
      window.dispatchEvent(new Event('blur'));
      expect(isAmbientMotionPaused()).toBe(false);

      vi.advanceTimersByTime(UNFOCUSED_DWELL_PAUSE_MS + 50);
      expect(document.documentElement.dataset.ambientPaused).toBe('true');
      expect(isAmbientMotionPaused()).toBe(true);
      expect(events).toContain(true);

      // Moving pointer across the unfocused window temporarily wakes ambient motion, then re-pauses after dwell.
      document.documentElement.dispatchEvent(new Event('pointermove'));
      expect(isAmbientMotionPaused()).toBe(false);

      vi.advanceTimersByTime(UNFOCUSED_DWELL_PAUSE_MS + 50);
      expect(isAmbientMotionPaused()).toBe(true);

      // Focusing window resumes immediately and stays active.
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(UNFOCUSED_DWELL_PAUSE_MS * 3);
      expect(isAmbientMotionPaused()).toBe(false);
    } finally {
      unsub();
      dispose();
    }
  });
});
