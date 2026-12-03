export const TABLET_SHORTEST_SIDE_DP = 600;

/**
 * Pure helper resolving a human-readable fallback device name based on platform and form factor.
 */
export function resolveFallbackDeviceName(platform: 'ios' | 'android', isPad: boolean, shortestSideDp: number): string {
  if (platform === 'ios') {
    return isPad ? 'iPad' : 'iPhone';
  }
  return Number.isFinite(shortestSideDp) && shortestSideDp >= TABLET_SHORTEST_SIDE_DP
    ? 'Android Tablet'
    : 'Android Phone';
}
