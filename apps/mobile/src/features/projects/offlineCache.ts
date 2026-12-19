import type { MobileProjectFileReadResult } from './projectClient';

const MAX_CACHED_PINNED_DOCS = 24;
const memoryCache = new Map<string, MobileProjectFileReadResult>();

function cacheKey(projectId: string, relPath: string): string {
  return `tidehand:pinned-doc:${projectId}:${relPath}`;
}

/**
 * Persists pinned Markdown documents for read-only offline viewing on Mobile & iPad.
 * Uses in-memory + Web/Storage fallback cleanly without requiring native disk permissions.
 */
export function cachePinnedProjectFile(projectId: string, file: MobileProjectFileReadResult): void {
  if (!file.content || (file.ext !== '.md' && file.ext !== '.markdown')) return;
  const key = cacheKey(projectId, file.relPath);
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

export function readCachedPinnedProjectFile(projectId: string, relPath: string): MobileProjectFileReadResult | null {
  const key = cacheKey(projectId, relPath);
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
