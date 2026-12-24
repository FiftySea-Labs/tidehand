/**
 * Authoritative reduced-motion detector for the desktop renderer.
 * Checks both the explicit TideHand `data-motion="reduce"` preference attribute
 * and the OS `prefers-reduced-motion: reduce` media query.
 */
export function isReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }
  return false;
}
