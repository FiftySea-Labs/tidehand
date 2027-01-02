/**
 * Host/principal/ACL-fenced LRU cache and single-flight deduplicator for Remote Desktop
 * on-demand `tidehand-artifact://` HTML subresource downloads.
 *
 * Uses monotonic per-host and global generations so an in-flight download started before
 * host switch, disconnect, revocation, or `acl.updated` can never resurrect stale entries
 * back into the cache upon completion.
 */

export const MAX_REMOTE_ARTIFACT_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_ARTIFACT_CACHE_ENTRIES = 128;

export interface CachedRemoteArtifactAsset {
  bytes: Buffer;
  mimeType: string;
}

interface CacheEntry extends CachedRemoteArtifactAsset {
  hostScope: string;
  size: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<CachedRemoteArtifactAsset>>();
const hostGenerations = new Map<string, number>();
let globalGeneration = 0;
let totalCachedBytes = 0;

function extractHostId(hostScope: string): string {
  const idx = hostScope.indexOf(':');
  return idx === -1 ? hostScope : hostScope.slice(0, idx);
}

function getHostGeneration(hostId: string): number {
  return hostGenerations.get(hostId) ?? 0;
}

function makeKey(hostScope: string, sha256: string): string {
  return `${hostScope}\u0000${sha256.toLowerCase()}`;
}

function evictIfNeeded(incomingBytes: number): void {
  while (
    cache.size >= MAX_REMOTE_ARTIFACT_CACHE_ENTRIES ||
    totalCachedBytes + incomingBytes > MAX_REMOTE_ARTIFACT_CACHE_BYTES
  ) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    if (removed) totalCachedBytes = Math.max(0, totalCachedBytes - removed.size);
  }
}

export function getCachedRemoteArtifactAsset(hostScope: string, sha256: string): CachedRemoteArtifactAsset | undefined {
  if (!hostScope || !sha256) return undefined;
  const key = makeKey(hostScope, sha256);
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return { bytes: hit.bytes, mimeType: hit.mimeType };
}

export function setCachedRemoteArtifactAsset(hostScope: string, sha256: string, bytes: Buffer, mimeType: string): void {
  if (!hostScope || !sha256 || bytes.byteLength <= 0 || bytes.byteLength > MAX_REMOTE_ARTIFACT_CACHE_BYTES / 2) {
    return;
  }
  const key = makeKey(hostScope, sha256);
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.size);
  }
  evictIfNeeded(bytes.byteLength);
  cache.set(key, { hostScope, bytes, mimeType, size: bytes.byteLength });
  totalCachedBytes += bytes.byteLength;
}

export async function getOrFetchRemoteArtifactAsset(params: {
  hostScope: string;
  sha256: string;
  mimeType: string;
  signal?: AbortSignal;
  fetcher: () => Promise<CachedRemoteArtifactAsset>;
}): Promise<CachedRemoteArtifactAsset> {
  if (params.signal?.aborted) {
    throw new Error('RPC_CANCELLED');
  }
  const cached = getCachedRemoteArtifactAsset(params.hostScope, params.sha256);
  if (cached) return cached;

  const key = makeKey(params.hostScope, params.sha256);
  const existing = inflight.get(key);
  if (existing) return existing;

  const hostId = extractHostId(params.hostScope);
  const startGlobalGen = globalGeneration;
  const startHostGen = getHostGeneration(hostId);

  const promise = params
    .fetcher()
    .then((result) => {
      const stillValid =
        !params.signal?.aborted &&
        globalGeneration === startGlobalGen &&
        getHostGeneration(hostId) === startHostGen &&
        inflight.get(key) === promise;
      if (stillValid) {
        setCachedRemoteArtifactAsset(params.hostScope, params.sha256, result.bytes, result.mimeType || params.mimeType);
      }
      return result;
    })
    .finally(() => {
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
    });

  inflight.set(key, promise);
  return promise;
}

/**
 * Purges all cached remote artifact assets belonging to `hostId` (or all hosts when omitted)
 * and bumps cache generation so any in-flight fetch cannot resurrect purged entries.
 */
export function clearRemoteArtifactCacheForHost(hostId?: string): void {
  if (!hostId) {
    globalGeneration += 1;
    cache.clear();
    inflight.clear();
    totalCachedBytes = 0;
    return;
  }
  hostGenerations.set(hostId, getHostGeneration(hostId) + 1);
  const prefix = `${hostId}:`;
  for (const [key, entry] of cache.entries()) {
    if (entry.hostScope === hostId || entry.hostScope.startsWith(prefix)) {
      cache.delete(key);
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.size);
    }
  }
  for (const key of inflight.keys()) {
    if (key.startsWith(`${hostId}\u0000`) || key.startsWith(prefix)) {
      inflight.delete(key);
    }
  }
}
