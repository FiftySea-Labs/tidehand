import { isReducedMotion } from './reduced-motion';

/**
 * Lightweight FLIP vertical position animator for stacked overlays (e.g., ToastHost).
 * Uses layout `offsetTop` (unaffected by active CSS enter/exit `transform` animations),
 * captures all settled coordinates BEFORE invoking WAAPI `animate()`, and returns the
 * settled coordinate map for the next update.
 */
export function playVerticalFlip(
  container: HTMLElement | undefined,
  selector: string,
  keyAttr: string,
  prevTops: ReadonlyMap<string, number>,
  durationMs = 200,
): Map<string, number> {
  const nextTops = new Map<string, number>();
  if (!container) return nextTops;

  const elements = [...container.querySelectorAll<HTMLElement>(selector)];
  for (const el of elements) {
    const key = el.getAttribute(keyAttr);
    if (!key) continue;
    nextTops.set(key, el.offsetTop);
  }

  if (prevTops.size === 0 || isReducedMotion()) return nextTops;
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '')) return nextTops;

  for (const el of elements) {
    const key = el.getAttribute(keyAttr);
    if (!key) continue;
    const prevTop = prevTops.get(key);
    const nextTop = nextTops.get(key);
    if (prevTop === undefined || nextTop === undefined) continue;
    const deltaY = prevTop - nextTop;
    if (Math.abs(deltaY) < 1) continue;
    if (typeof el.animate !== 'function') continue;
    try {
      el.animate([{ transform: `translate3d(0, ${deltaY}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], {
        duration: durationMs,
        easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
      });
    } catch {
      // Ignore WAAPI errors in restricted runtimes.
    }
  }
  return nextTops;
}
