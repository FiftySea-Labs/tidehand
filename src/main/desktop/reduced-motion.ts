/**
 * Detects the operating system's "Reduce Motion" accessibility preference.
 */

export interface ReducedMotionProbeDeps {
  platform?: NodeJS.Platform;
  getUserDefault?: (key: string, type: 'boolean') => boolean;
}

/**
 * Reads the host OS reduced-motion setting safely (macOS `com.apple.universalaccess`
 * / `reduceMotion` user default). Falls back to `false` when unavailable; the renderer
 * also layers CSS `prefers-reduced-motion: reduce` media queries on top.
 */
export function readSystemReducedMotion(deps: ReducedMotionProbeDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' || typeof deps.getUserDefault !== 'function') {
    return false;
  }
  try {
    return Boolean(deps.getUserDefault('reduceMotion', 'boolean'));
  } catch {
    return false;
  }
}
