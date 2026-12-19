import type { MobileProjectFileReadResult } from './projectClient';

const MAX_CACHED_PINNED_DOCS = 24;
const CACHE_PREFIX = 'tidehand:pinned-doc:';
const memoryCache = new Map<string, MobileProjectFileReadResult>();

function cacheKey(hostId: string, projectId: string, relPath: string): string {
  const safeHost = hostId.trim() || 'default';
  return `${CACHE_PREFIX}${safeHost}:${projectId}:${relPath}`;
}

/**
 * Persists pinned Markdown documents for read-only offline viewing on Mobile & iPad,
 * strictly isolated by `hostId` so switching or revoking paired hosts never leaks cached content.
 */
export function cachePinnedProjectFile(hostId: string, projectId: string, file: MobileProjectFileReadResult): void {
  if (!file.content || (file.ext !== '.md' && file.ext !== '.markdown')) return;
  const key = cacheKey(hostId, projectId, file.relPath);
  if (memoryCache.size >= MAX_CACHED_PINNED_DOCS && !memoryCache.has(key)) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
  memoryCache.set(key, file);
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    storage?.setItem(key, JSON.stringify(file));
  } catch {
    // Ignore storage quota or RN environment without localStorage.
  }
}

export function readCachedPinnedProjectFile(
  hostId: string,
  projectId: string,
  relPath: string,
): MobileProjectFileReadResult | null {
  const key = cacheKey(hostId, projectId, relPath);
  const inMem = memoryCache.get(key);
  if (inMem) return inMem;
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MobileProjectFileReadResult;
    memoryCache.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Removes a single cached pinned document (e.g. when the host returns FILE_NOT_FOUND or ACL denial).
 */
export function removeCachedPinnedProjectFile(hostId: string, projectId: string, relPath: string): void {
  const key = cacheKey(hostId, projectId, relPath);
  memoryCache.delete(key);
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    storage?.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Clears cached pinned documents for a specific revoked/disconnected host (or all hosts when omitted).
 */
export function clearPinnedProjectFileCache(hostId?: string): void {
  const prefix = hostId ? `${CACHE_PREFIX}${hostId.trim()}:` : CACHE_PREFIX;
  for (const key of [...memoryCache.keys()]) {
    if (key.startsWith(prefix)) memoryCache.delete(key);
  }
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (!storage) return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(prefix)) keysToRemove.push(k);
    }
    for (const k of keysToRemove) storage.removeItem(k);
  } catch {
    // Ignore storage errors.
  }
}
