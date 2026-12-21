import { subscribeEffectiveAppState } from '../../context/remote-app/appForegroundState';

export const MAX_PDF_BASE64_CACHE_ENTRIES = 2;
/** Cap single cached Base64 payload at 8 MiB chars (~6 MiB raw PDF) to avoid pinning huge PDFs in JS heap. */
export const MAX_PDF_BASE64_SINGLE_CHARS = 8 * 1024 * 1024;
/** Cap total cached Base64 payload across all entries at 12 MiB chars. */
export const MAX_PDF_BASE64_TOTAL_CHARS = 12 * 1024 * 1024;

export interface PdfBase64CacheFileMeta {
  size?: number;
  modificationTime?: number;
}

interface PdfBase64CacheEntry {
  base64: string;
  size: number;
  modificationTime: number;
}

const cache = new Map<string, PdfBase64CacheEntry>();
let totalChars = 0;
let lifecycleBound = false;

function bindBackgroundEviction(): void {
  if (lifecycleBound) return;
  lifecycleBound = true;
  try {
    subscribeEffectiveAppState((state) => {
      if (state === 'background') {
        clearPdfBase64MemoryCache();
      }
    });
  } catch {
    // Non-RN test environments may not initialize app foreground listeners.
  }
}

function isValidMeta(meta: PdfBase64CacheFileMeta): meta is { size: number; modificationTime: number } {
  return (
    typeof meta.size === 'number' &&
    Number.isFinite(meta.size) &&
    meta.size >= 0 &&
    typeof meta.modificationTime === 'number' &&
    Number.isFinite(meta.modificationTime) &&
    meta.modificationTime > 0
  );
}

export function deleteCachedPdfBase64(uri: string): void {
  const existing = cache.get(uri);
  if (!existing) return;
  totalChars = Math.max(0, totalChars - existing.base64.length);
  cache.delete(uri);
}

/**
 * Returns cached Base64 only when disk `size` and `modificationTime` still match the cached snapshot.
 * Any missing/mismatched metadata evicts the stale entry immediately.
 */
export function readCachedPdfBase64(uri: string, meta: PdfBase64CacheFileMeta): string | null {
  const hit = cache.get(uri);
  if (!hit) return null;
  if (!isValidMeta(meta) || hit.size !== meta.size || hit.modificationTime !== meta.modificationTime) {
    deleteCachedPdfBase64(uri);
    return null;
  }
  // Refresh LRU recency.
  cache.delete(uri);
  cache.set(uri, hit);
  return hit.base64;
}

/**
 * Stores a PDF Base64 string in the bounded in-memory LRU when within single-entry and total-char budgets.
 */
export function writeCachedPdfBase64(uri: string, base64: string, meta: PdfBase64CacheFileMeta): boolean {
  bindBackgroundEviction();
  deleteCachedPdfBase64(uri);
  if (!base64 || !isValidMeta(meta)) return false;
  if (base64.length > MAX_PDF_BASE64_SINGLE_CHARS) return false;

  while (
    cache.size >= MAX_PDF_BASE64_CACHE_ENTRIES ||
    (cache.size > 0 && totalChars + base64.length > MAX_PDF_BASE64_TOTAL_CHARS)
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCachedPdfBase64(oldestKey);
  }
  if (totalChars + base64.length > MAX_PDF_BASE64_TOTAL_CHARS) return false;

  cache.set(uri, { base64, size: meta.size, modificationTime: meta.modificationTime });
  totalChars += base64.length;
  return true;
}

/**
 * Clears cached PDF Base64 entries — all entries when `uriSubstring` is omitted,
 * or entries whose URI contains `uriSubstring`.
 */
export function clearPdfBase64MemoryCache(uriSubstring?: string): void {
  const filter = typeof uriSubstring === 'string' ? uriSubstring.trim() : '';
  if (!filter) {
    cache.clear();
    totalChars = 0;
    return;
  }
  for (const key of Array.from(cache.keys())) {
    if (key.includes(filter)) {
      deleteCachedPdfBase64(key);
    }
  }
}

export function getPdfBase64CacheStats(): { entries: number; totalChars: number } {
  return { entries: cache.size, totalChars };
}
