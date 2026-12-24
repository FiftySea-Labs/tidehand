import { render } from '@solidjs/web';
import { createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSidebarPeek } from '../../src/renderer/app/useSidebarPeek';
import { InspectorTabs } from '../../src/renderer/shared/inspector/InspectorTabs';
import { AnimatedCopyIcon } from '../../src/renderer/ui/motion/AnimatedCopyIcon';
import { installAmbientMotionGate } from '../../src/renderer/ui/motion/ambient-gate';
import { CelebrationMark } from '../../src/renderer/ui/motion/CelebrationMark';
import { createPresence } from '../../src/renderer/ui/motion/createPresence';
import { GlidingHighlight } from '../../src/renderer/ui/motion/GlidingHighlight';
import { isReducedMotion } from '../../src/renderer/ui/motion/reduced-motion';
import { SkeletonRows } from '../../src/renderer/ui/motion/Skeleton';
import { SwapNumber } from '../../src/renderer/ui/motion/SwapNumber';

describe('Kinetic Stone renderer motion primitives', () => {
  afterEach(() => {
    delete document.documentElement.dataset.motion;
    delete document.documentElement.dataset.ambientPaused;
    delete document.documentElement.dataset.gpuFallback;
    vi.useRealTimers();
  });

  it('respects data-motion="reduce" in isReducedMotion', () => {
    expect(isReducedMotion()).toBe(false);
    document.documentElement.dataset.motion = 'reduce';
    expect(isReducedMotion()).toBe(true);
  });

  it('holds DOM mounted in exiting state until exit timer settles and cancels cleanly on reopen', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [open, setOpen] = createSignal(false);
    let captured: ReturnType<typeof createPresence> | undefined;

    const dispose = render(() => {
      captured = createPresence(open, { exitMs: 140, forceAnimate: true });
      return <div data-state={captured.state()} data-mounted={captured.mounted() ? 'true' : 'false'} />;
    }, container);

    try {
      expect(captured?.mounted()).toBe(false);
      expect(captured?.state()).toBe('closed');

      setOpen(true);
      flush();
      expect(captured?.mounted()).toBe(true);
      expect(['entering', 'open']).toContain(captured?.state());

      setOpen(false);
      flush();
      expect(captured?.mounted()).toBe(true);
      expect(captured?.state()).toBe('exiting');
      expect(captured?.isExiting()).toBe(true);

      // Reopen mid-exit cancels unmount cleanly
      setOpen(true);
      flush();
      vi.advanceTimersByTime(220);
      flush();
      expect(captured?.mounted()).toBe(true);
      expect(captured?.isExiting()).toBe(false);

      // Close again and allow fallback timer to finish
      setOpen(false);
      flush();
      expect(captured?.state()).toBe('exiting');
      vi.advanceTimersByTime(200);
      flush();
      expect(captured?.mounted()).toBe(false);
      expect(captured?.state()).toBe('closed');
    } finally {
      dispose();
      container.remove();
    }
  });

  it('unmounts createPresence synchronously under Reduce Motion', () => {
    document.documentElement.dataset.motion = 'reduce';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [open, setOpen] = createSignal(true);
    let captured: ReturnType<typeof createPresence> | undefined;

    const dispose = render(() => {
      captured = createPresence(open, { exitMs: 140, forceAnimate: true });
      return <div />;
    }, container);

    try {
      expect(captured?.mounted()).toBe(true);
      setOpen(false);
      flush();
      expect(captured?.mounted()).toBe(false);
      expect(captured?.state()).toBe('closed');
    } finally {
      dispose();
      container.remove();
    }
  });

  it('renders AnimatedCopyIcon with copied state class and SkeletonRows cleanly', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [copied, setCopied] = createSignal(false);

    const dispose = render(
      () => (
        <div>
          <AnimatedCopyIcon copied={copied()} size="md" />
          <SkeletonRows count={2} avatar />
        </div>
      ),
      container,
    );

    try {
      const morph = container.querySelector('.ui-copy-morph');
      expect(morph).not.toBeNull();
      expect(morph?.classList.contains('is-copied')).toBe(false);

      setCopied(true);
      flush();
      expect(morph?.classList.contains('is-copied')).toBe(true);
      expect(container.querySelectorAll('.ui-skeleton-row').length).toBe(2);
      expect(container.querySelectorAll('.ui-skeleton-avatar').length).toBe(2);
    } finally {
      dispose();
      container.remove();
    }
  });

  it('toggles data-ambient-paused when window loses focus and pointer leaves viewport', () => {
    const dispose = installAmbientMotionGate();
    try {
      window.dispatchEvent(new Event('focus'));
      expect(document.documentElement.dataset.ambientPaused).toBeUndefined();

      window.dispatchEvent(new Event('blur'));
      document.documentElement.dispatchEvent(new Event('pointerleave'));
      expect(document.documentElement.dataset.ambientPaused).toBe('true');

      document.documentElement.dispatchEvent(new Event('pointerenter'));
      expect(document.documentElement.dataset.ambientPaused).toBeUndefined();
    } finally {
      dispose();
    }
  });

  it('renders SwapNumber updates and GlidingHighlight instant pointer flag', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [count, setCount] = createSignal(1);
    const [activeIdx, setActiveIdx] = createSignal(0);
    const [instant, setInstant] = createSignal(false);
    let listEl: HTMLDivElement | undefined;

    const dispose = render(
      () => (
        <div>
          <SwapNumber value={count()} />
          <div ref={listEl}>
            <GlidingHighlight container={() => listEl} activeSelector={() => `#opt-${activeIdx()}`} instant={instant} />
            <button id="opt-0" type="button">
              One
            </button>
            <button id="opt-1" type="button">
              Two
            </button>
          </div>
        </div>
      ),
      container,
    );

    try {
      expect(container.querySelector('.ui-swap-num-inner')?.textContent).toBe('1');
      setCount(2);
      flush();
      expect(container.querySelector('.ui-swap-num-inner')?.textContent).toBe('2');

      const opt1 = container.querySelector<HTMLElement>('#opt-1')!;
      Object.defineProperty(opt1, 'offsetTop', { value: 36, configurable: true });
      Object.defineProperty(opt1, 'offsetHeight', { value: 32, configurable: true });
      setInstant(true);
      setActiveIdx(1);
      flush();
      const glider = container.querySelector<HTMLElement>('.ui-gliding-highlight');
      expect(glider).not.toBeNull();
      expect(glider?.getAttribute('data-instant')).toBe('true');
      expect(glider?.style.transform).toMatch(/translate3d\(0(?:px)?,\s*36px,\s*0(?:px)?\)/);
    } finally {
      dispose();
      container.remove();
    }
  });

  it('renders CelebrationMark, InspectorTabs gliding bar, and useSidebarPeek dwell timers', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [tab, setTab] = createSignal<'a' | 'b'>('a');
    const [peekEnabled, setPeekEnabled] = createSignal(true);
    let peekApi: ReturnType<typeof useSidebarPeek> | undefined;

    const dispose = render(() => {
      peekApi = useSidebarPeek(peekEnabled);
      return (
        <div>
          <CelebrationMark size={46} />
          <InspectorTabs
            label="Inspector"
            items={[
              { value: 'a', label: 'Overview' },
              { value: 'b', label: 'Memory' },
            ]}
            value={tab()}
            onChange={setTab}
          />
        </div>
      );
    }, container);

    try {
      expect(container.querySelector('.ui-celebration-check')).not.toBeNull();
      const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      expect(tabs.length).toBe(2);
      Object.defineProperty(tabs[1]!, 'offsetLeft', { value: 72, configurable: true });
      Object.defineProperty(tabs[1]!, 'offsetWidth', { value: 56, configurable: true });
      setTab('b');
      flush();
      const glider = container.querySelector<HTMLElement>('.inspector-tabs-glider');
      expect(glider).not.toBeNull();
      expect(glider?.style.width).toBe('56px');

      // Sidebar hover-peek dwell & close
      peekApi?.onEdgeEnter();
      vi.advanceTimersByTime(100);
      flush();
      expect(peekApi?.peeking()).toBe(false);
      vi.advanceTimersByTime(100);
      flush();
      expect(peekApi?.peeking()).toBe(true);

      setPeekEnabled(false);
      flush();
      expect(peekApi?.peeking()).toBe(false);
    } finally {
      dispose();
      container.remove();
    }
  });
});
