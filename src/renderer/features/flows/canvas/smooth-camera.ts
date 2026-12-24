import type { FlowViewport } from '../../../../shared/flow-graph';
import { isReducedMotion } from '../../../ui/motion/reduced-motion';

export interface SmoothCameraAnimator {
  animateTo(target: FlowViewport, durationMs?: number): void;
  cancel(): void;
}

/**
 * Interruptible cubic ease-out rAF camera interpolator for FlowCanvas programmatic
 * zoom, reset, Fit-to-View, and Tidy transitions. Degrades to instant jumps under
 * Reduce Motion or non-browser runtimes.
 */
export function createSmoothCameraAnimator(
  getViewport: () => FlowViewport,
  setViewport: (next: FlowViewport) => void,
): SmoothCameraAnimator {
  let frameId: number | undefined;

  function cancel(): void {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
  }

  function animateTo(target: FlowViewport, durationMs = 260): void {
    cancel();
    if (isReducedMotion() || typeof requestAnimationFrame !== 'function' || durationMs <= 0) {
      setViewport(target);
      return;
    }
    const startVp = getViewport();
    if (
      Math.abs(startVp.x - target.x) < 0.5 &&
      Math.abs(startVp.y - target.y) < 0.5 &&
      Math.abs(startVp.scale - target.scale) < 0.002
    ) {
      setViewport(target);
      return;
    }
    const startTime = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / durationMs);
      const eased = 1 - (1 - progress) ** 3;
      setViewport({
        x: startVp.x + (target.x - startVp.x) * eased,
        y: startVp.y + (target.y - startVp.y) * eased,
        scale: startVp.scale + (target.scale - startVp.scale) * eased,
      });
      if (progress < 1) {
        frameId = requestAnimationFrame(tick);
      } else {
        frameId = undefined;
      }
    };
    frameId = requestAnimationFrame(tick);
  }

  return { animateTo, cancel };
}
