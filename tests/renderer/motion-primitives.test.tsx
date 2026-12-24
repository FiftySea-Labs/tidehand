import { render } from '@solidjs/web';
import { createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnimatedCopyIcon } from '../../src/renderer/ui/motion/AnimatedCopyIcon';
import { installAmbientMotionGate } from '../../src/renderer/ui/motion/ambient-gate';
import { createPresence } from '../../src/renderer/ui/motion/createPresence';
import { isReducedMotion } from '../../src/renderer/ui/motion/reduced-motion';
import { SkeletonRows } from '../../src/renderer/ui/motion/Skeleton';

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
});
