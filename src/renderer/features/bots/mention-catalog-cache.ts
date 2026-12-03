import type { MentionCandidate } from '@tidehand/composer-kit';
import { createSignal } from 'solid-js';
import { desktopBridge } from '../../app/host';

export type MentionCatalogResponse = {
  hasWorkspace: boolean;
  truncatedFiles: boolean;
  items: MentionCandidate[];
};

export const MENTION_CATALOG_TTL_MS = 60_000;

const catalogCache = new Map<string, { fetchedAt: number; data: MentionCatalogResponse }>();
const [catalogEpoch, setCatalogEpoch] = createSignal(0);
let hostContextSubscribed = false;

function ensureHostContextSubscription(): void {
  if (hostContextSubscribed) return;
  const bridge = desktopBridge();
  if (!bridge) return;
  hostContextSubscribed = true;
  bridge.subscribe((event) => {
    if ('hostContextChanged' in event && event.hostContextChanged) {
      invalidateMentionCatalogCache();
    }
  });
}

/**
 * Clears cached `@` mention catalogs and bumps the reactive epoch so any open
 * composer re-fetches candidates for the newly active host (local or remote).
 */
export function invalidateMentionCatalogCache(): void {
  catalogCache.clear();
  setCatalogEpoch((current) => current + 1);
}

/** Reactive epoch incremented whenever the active Desktop Host context changes. */
export function useMentionCatalogEpoch(): number {
  ensureHostContextSubscription();
  return catalogEpoch();
}

export function getCachedMentionCatalog(key: string, now = Date.now()): MentionCatalogResponse | undefined {
  const cached = catalogCache.get(key);
  if (!cached) return undefined;
  if (now - cached.fetchedAt >= MENTION_CATALOG_TTL_MS) {
    catalogCache.delete(key);
    return undefined;
  }
  return cached.data;
}

export function setCachedMentionCatalog(key: string, data: MentionCatalogResponse, now = Date.now()): void {
  catalogCache.set(key, { fetchedAt: now, data });
}
