import { isReducedMotion } from './reduced-motion';

/**
 * Lightweight FLIP vertical position animator for stacked overlays (e.g., ToastHost).
 * Captures element top offsets by key before a DOM mutation and smoothly interpolates
 * any vertical delta using compositor-only WAAPI transforms.
 */
export function captureVerticalPositions(
  container: HTMLElement | undefined,
  selector: string,
  keyAttr: string,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!container) return map;
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    const key = el.getAttribute(keyAttr);
    if (!key) continue;
    map.set(key, el.getBoundingClientRect().top);
  }
  return map;
}

export function playVerticalFlip(
  container: HTMLElement | undefined,
  selector: string,
  keyAttr: string,
  prevTops: ReadonlyMap<string, number>,
  durationMs = 200,
): void {
  if (!container || prevTops.size === 0 || isReducedMotion()) return;
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '')) return;

  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    const key = el.getAttribute(keyAttr);
    if (!key) continue;
    const prevTop = prevTops.get(key);
    if (prevTop === undefined) continue;
    const nextTop = el.getBoundingClientRect().top;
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
}
