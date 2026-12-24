import type { FlowViewport } from '../../../../shared/flow-graph';
import { isReducedMotion } from '../../../ui/motion/reduced-motion';

export interface SmoothCameraAnimator {
  animateTo(target: FlowViewport, durationMs?: number): void;
  getTargetViewport(): FlowViewport;
  cancel(): void;
}

/**
 * Interruptible cubic ease-out rAF camera interpolator for FlowCanvas programmatic
 * zoom, reset, Fit-to-View, and Tidy transitions. Tracks the latest target viewport
 * so rapid zoom button clicks accumulate smoothly without losing increments.
 */
export function createSmoothCameraAnimator(
  getViewport: () => FlowViewport,
  setViewport: (next: FlowViewport) => void,
): SmoothCameraAnimator {
  let frameId: number | undefined;
  let activeTarget: FlowViewport | undefined;

  function cancel(): void {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
    activeTarget = undefined;
  }

  function getTargetViewport(): FlowViewport {
    return activeTarget ?? getViewport();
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
    activeTarget = target;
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
        activeTarget = undefined;
      }
    };
    frameId = requestAnimationFrame(tick);
  }

  return { animateTo, getTargetViewport, cancel };
}
