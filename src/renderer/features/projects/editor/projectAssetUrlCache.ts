import { resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { invoke } from '../../../app/host';

interface CachedAssetUrl {
  url: string;
  name: string;
  expiresAt: number;
}

const ASSET_CACHE_MAX = 128;
const ASSET_CACHE_TTL_MS = 15 * 60 * 1000;
const cache = new Map<string, CachedAssetUrl>();
const inflight = new Map<string, Promise<{ url: string; name: string } | null>>();

function makeKey(hostScope: string, projectId: string, resolvedRelPath: string): string {
  return `${hostScope}\u0000${projectId}\u0000${resolvedRelPath}`;
}

function setCached(key: string, entry: CachedAssetUrl): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > ASSET_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

export function clearProjectAssetUrlCache(hostScope?: string): void {
  if (!hostScope) {
    cache.clear();
    return;
  }
  const prefix = `${hostScope}\u0000`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

/**
 * Resolves a project-relative Markdown image href (e.g. `assets/paste.png`, `../img/fig.webp`)
 * into a `tidehand-preview://` URL via `previewProtocol.registerProjectFile` (supported on both
 * Local Desktop and Remote Desktop via `remote-action-bridge`).
 */
export async function resolveProjectMarkdownImageUrl(params: {
  hostScope: string;
  projectId: string;
  currentRelPath: string;
  rawHref: string;
}): Promise<{ url: string; name: string; resolvedRelPath: string } | null> {
  const resolvedRelPath = resolveProjectRelativeHref(params.currentRelPath, params.rawHref);
  if (!resolvedRelPath) return null;

  const key = makeKey(params.hostScope, params.projectId, resolvedRelPath);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    // Refresh LRU order.
    cache.delete(key);
    cache.set(key, cached);
    return { url: cached.url, name: cached.name, resolvedRelPath };
  }

  let pending = inflight.get(key);
  if (!pending) {
    pending = invoke<{ url: string; name?: string }>('previewProtocol.registerProjectFile', {
      projectId: params.projectId,
      relPath: resolvedRelPath,
    })
      .then((res) => {
        if (!res?.url) return null;
        const name = res.name || resolvedRelPath.split('/').pop() || resolvedRelPath;
        setCached(key, { url: res.url, name, expiresAt: Date.now() + ASSET_CACHE_TTL_MS });
        return { url: res.url, name };
      })
      .catch(() => null)
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, pending);
  }

  const res = await pending;
  return res ? { ...res, resolvedRelPath } : null;
}
