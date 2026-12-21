import { createLinkFaviconCache } from '@tidehand/composer-kit';

const mobileFaviconOriginCache = createLinkFaviconCache(500);

export interface MobileFaviconLoadState {
  url: string;
  status: 'loading' | 'loaded' | 'failed';
}

export interface MobileFaviconRenderFlags {
  shouldRenderImage: boolean;
  isLoaded: boolean;
}

export function isMobileFaviconFailed(origin: string): boolean {
  return mobileFaviconOriginCache.isFailed(origin);
}

export function isMobileFaviconLoaded(origin: string): boolean {
  return mobileFaviconOriginCache.isLoaded(origin);
}

export function markMobileFaviconLoaded(origin: string): void {
  mobileFaviconOriginCache.markLoaded(origin);
}

export function markMobileFaviconFailed(origin: string): void {
  mobileFaviconOriginCache.markFailed(origin);
}

export function resetMobileFaviconCacheForTests(): void {
  mobileFaviconOriginCache.clear();
}

/**
 * Pure render-flag derivation for `InlineLinkFavicon`:
 * - Never hides the fallback icon before the currently mounted image instance confirms `loaded`
 *   for the exact `faviconUrl` (preventing blank holes when offline or disk cache is evicted).
 * - Automatically resets local failure/loaded state whenever `faviconUrl` changes across
 *   recycled cells or updated links (`A -> B -> A`).
 */
export function resolveMobileFaviconRenderState(params: {
  origin: string | null;
  faviconUrl: string | null;
  loadState: MobileFaviconLoadState | null;
}): MobileFaviconRenderFlags {
  const { origin, faviconUrl, loadState } = params;
  if (!origin || !faviconUrl) {
    return { shouldRenderImage: false, isLoaded: false };
  }
  const matchesCurrent = loadState !== null && loadState.url === faviconUrl;
  const failedForCurrent = (matchesCurrent && loadState.status === 'failed') || isMobileFaviconFailed(origin);
  if (failedForCurrent) {
    return { shouldRenderImage: false, isLoaded: false };
  }
  return {
    shouldRenderImage: true,
    isLoaded: matchesCurrent && loadState.status === 'loaded',
  };
}

/**
 * Applies an `onLoad` callback for a specific `(origin, url)` snapshot, rejecting `0×0`
 * responses and ignoring stale callbacks whose URL no longer matches `activeUrl`.
 */
export function applyMobileFaviconLoadResult(params: {
  prev: MobileFaviconLoadState | null;
  activeUrl: string | null;
  callbackOrigin: string;
  callbackUrl: string;
  width?: number;
  height?: number;
}): MobileFaviconLoadState | null {
  const { prev, activeUrl, callbackOrigin, callbackUrl, width, height } = params;
  if (activeUrl !== callbackUrl) return prev;
  if (width !== undefined && height !== undefined && (width <= 0 || height <= 0)) {
    markMobileFaviconFailed(callbackOrigin);
    return { url: callbackUrl, status: 'failed' };
  }
  markMobileFaviconLoaded(callbackOrigin);
  return { url: callbackUrl, status: 'loaded' };
}

/**
 * Applies an `onError` callback for a specific `(origin, url)` snapshot, ignoring stale
 * errors from a previously mounted URL so a recycled cell never poisons the new origin.
 */
export function applyMobileFaviconError(params: {
  prev: MobileFaviconLoadState | null;
  activeUrl: string | null;
  callbackOrigin: string;
  callbackUrl: string;
}): MobileFaviconLoadState | null {
  const { prev, activeUrl, callbackOrigin, callbackUrl } = params;
  if (activeUrl !== callbackUrl) return prev;
  markMobileFaviconFailed(callbackOrigin);
  return { url: callbackUrl, status: 'failed' };
}
