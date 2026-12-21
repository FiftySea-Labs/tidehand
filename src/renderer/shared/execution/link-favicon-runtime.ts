import { createLinkFaviconCache } from '@tidehand/composer-kit';

const originCache = createLinkFaviconCache(500);
const failureListeners = new Set<(origin: string) => void>();
let listenersInstalled = false;

export function isFaviconOriginFailed(origin: string): boolean {
  return originCache.isFailed(origin);
}

export function isFaviconOriginLoaded(origin: string): boolean {
  return originCache.isLoaded(origin);
}

export function markFaviconOriginLoaded(origin: string): void {
  originCache.markLoaded(origin);
}

export function markFaviconOriginFailed(origin: string): boolean {
  const added = originCache.markFailed(origin);
  if (added) {
    for (const listener of failureListeners) {
      listener(origin);
    }
  }
  return added;
}

/**
 * Subscribes to newly recorded failed favicon origins so HTML caches can perform
 * targeted eviction of only entries referencing that origin instead of clearing all entries.
 */
export function onFaviconOriginFailed(listener: (origin: string) => void): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

function isFaviconImg(target: EventTarget | null): target is HTMLImageElement {
  return (
    target !== null &&
    typeof target === 'object' &&
    'tagName' in target &&
    (target as Element).tagName === 'IMG' &&
    'classList' in target &&
    (target as Element).classList.contains('md-link-favicon')
  );
}

export function handleLinkFaviconLoadEvent(event: Event): void {
  if (!isFaviconImg(event.target)) return;
  const img = event.target;
  const wrap = img.closest('.md-link-icon-wrap') as HTMLElement | null;
  const origin = wrap?.dataset.faviconOrigin ?? '';

  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
    if (origin) markFaviconOriginLoaded(origin);
    wrap?.classList.add('is-favicon-loaded');
    return;
  }

  // Treat 0×0 images (empty or malformed 200 responses) as failed loads.
  if (origin) markFaviconOriginFailed(origin);
  wrap?.classList.remove('is-favicon-loaded');
  img.remove();
}

export function handleLinkFaviconErrorEvent(event: Event): void {
  if (!isFaviconImg(event.target)) return;
  const img = event.target;
  const wrap = img.closest('.md-link-icon-wrap') as HTMLElement | null;
  const origin = wrap?.dataset.faviconOrigin ?? '';
  if (origin) markFaviconOriginFailed(origin);
  wrap?.classList.remove('is-favicon-loaded');
  img.remove();
}

/**
 * Installs CSP-safe document-level capture listeners for inline link favicon `<img>`
 * elements. Image `load` and `error` events do not bubble, so capture phase is required.
 */
export function ensureLinkFaviconListeners(): void {
  if (listenersInstalled || typeof document === 'undefined') return;
  listenersInstalled = true;
  document.addEventListener('load', handleLinkFaviconLoadEvent, true);
  document.addEventListener('error', handleLinkFaviconErrorEvent, true);
}

export function resetLinkFaviconRuntimeForTests(): void {
  originCache.clear();
  if (listenersInstalled && typeof document !== 'undefined') {
    document.removeEventListener('load', handleLinkFaviconLoadEvent, true);
    document.removeEventListener('error', handleLinkFaviconErrorEvent, true);
  }
  listenersInstalled = false;
}
