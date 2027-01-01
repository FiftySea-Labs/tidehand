/**
 * Pure normalization helpers bridging native OS share intents (`expo-share-intent`)
 * into TideHand's UUID-isolated incoming share inbox (`incomingShareStore.ts`).
 *
 * Kept React-Native-free so unit tests verify deduplication, filename sanitization,
 * and UUID directory allocation under Node.
 */

import {
  allocateShareFileSlot,
  generateShareUuid,
  isImageMimeOrName,
  sanitizeSharedFileName,
  type IncomingShareBatch,
  type IncomingShareFile,
} from './incomingShareStore';

export interface NativeShareIntentFileLike {
  fileName?: string | null;
  mimeType?: string | null;
  path?: string | null;
}

export interface NativeShareIntentPayloadLike {
  text?: string | null;
  webUrl?: string | null;
  files?: readonly NativeShareIntentFileLike[] | null;
  meta?: { title?: string | null } | null;
}

export interface PreparedNativeShareBatch {
  batch: IncomingShareBatch;
  copies: Array<{
    sourceUri: string;
    targetDir: string;
    targetPath: string;
  }>;
}

export type NativeShareNavigationAction = 'wait' | 'stay' | 'navigate';

export interface NativeShareDeduplicator {
  tryBegin: (fingerprint: string, now?: number) => boolean;
  isInFlight: (fingerprint: string) => boolean;
  finish: (fingerprint: string, now?: number) => void;
  abort: (fingerprint: string) => void;
  clearCompleted: () => void;
  reset: () => void;
}

function normalizeFileUri(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^(?:file|content):\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `file://${trimmed}`;
  return trimmed;
}

/**
 * Computes a stable fingerprint for a raw native OS share payload so rapid
 * duplicate emissions (e.g., URL change + foreground AppState active) are
 * recognized and ignored instead of opening duplicate share screens or dropping copies.
 */
export function computeNativeShareFingerprint(payload: NativeShareIntentPayloadLike | null | undefined): string | null {
  if (!payload) return null;
  const url = typeof payload.webUrl === 'string' ? payload.webUrl.trim() : '';
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const metaTitle = typeof payload.meta?.title === 'string' ? payload.meta.title.trim() : '';
  const files = (payload.files ?? [])
    .map((file) => {
      const path = typeof file?.path === 'string' ? normalizeFileUri(file.path) : '';
      if (!path) return null;
      const fileName = typeof file?.fileName === 'string' ? file.fileName.trim() : '';
      const mimeType = typeof file?.mimeType === 'string' ? file.mimeType.trim() : '';
      return `${path}|${fileName}|${mimeType}`;
    })
    .filter((entry): entry is string => Boolean(entry));

  if (!url && !text && !metaTitle && files.length === 0) return null;
  return JSON.stringify({ url, text, metaTitle, files });
}

/**
 * Pure deduplication gate for native share intent processing.
 * Prevents duplicate concurrent processing and suppresses back-to-back identical
 * native callbacks emitted within `ttlMs` (default 3 seconds).
 */
export function createNativeShareDeduplicator(options?: { ttlMs?: number }): NativeShareDeduplicator {
  const ttlMs = Math.max(0, options?.ttlMs ?? 3000);
  const inFlight = new Set<string>();
  const completedAt = new Map<string, number>();

  function pruneExpired(now: number): void {
    for (const [key, ts] of completedAt) {
      if (now - ts > ttlMs) completedAt.delete(key);
    }
  }

  return {
    tryBegin(fingerprint: string, now = Date.now()): boolean {
      if (!fingerprint) return false;
      pruneExpired(now);
      if (inFlight.has(fingerprint)) return false;
      const prevTs = completedAt.get(fingerprint);
      if (prevTs !== undefined && now - prevTs <= ttlMs) return false;
      inFlight.add(fingerprint);
      return true;
    },
    isInFlight(fingerprint: string): boolean {
      return Boolean(fingerprint) && inFlight.has(fingerprint);
    },
    finish(fingerprint: string, now = Date.now()): void {
      inFlight.delete(fingerprint);
      if (fingerprint) {
        completedAt.set(fingerprint, now);
      }
      pruneExpired(now);
    },
    abort(fingerprint: string): void {
      inFlight.delete(fingerprint);
    },
    clearCompleted(): void {
      completedAt.clear();
    },
    reset(): void {
      inFlight.clear();
      completedAt.clear();
    },
  };
}

function normalizeRoutePath(pathname: string | null | undefined): string {
  if (!pathname) return '';
  const withoutQuery = pathname.split('?')[0] ?? '';
  const trimmed = withoutQuery.replace(/\/+$/, '');
  return trimmed || '/';
}

/**
 * Determines whether the root share bridge should wait (cold boot / App Lock),
 * stay in place (already viewing `/incoming-share`), or navigate once to `/incoming-share`.
 */
export function resolveNativeShareNavigationAction(params: {
  hasPendingBatch: boolean;
  bootReady: boolean;
  appLocked: boolean;
  pathname: string | null | undefined;
  isIncomingShareActive: boolean;
}): NativeShareNavigationAction {
  if (!params.hasPendingBatch) return 'stay';
  const normalized = normalizeRoutePath(params.pathname);
  if (params.isIncomingShareActive || normalized === '/incoming-share') {
    return 'stay';
  }
  if (!params.bootReady || params.appLocked || !normalized || normalized === '/') {
    return 'wait';
  }
  return 'navigate';
}

/**
 * Converts a raw native OS share payload into a collision-free `IncomingShareBatch`
 * and optional file copy plan into UUID-isolated cache directories.
 */
export function prepareNativeShareBatch(params: {
  payload: NativeShareIntentPayloadLike | null | undefined;
  cacheRoot?: string | null;
  now?: () => number;
}): PreparedNativeShareBatch | null {
  const payload = params.payload;
  if (!payload) return null;

  const url = typeof payload.webUrl === 'string' && payload.webUrl.trim() ? payload.webUrl.trim() : undefined;
  const rawText = typeof payload.text === 'string' && payload.text.trim() ? payload.text.trim() : undefined;
  const metaTitle =
    typeof payload.meta?.title === 'string' && payload.meta.title.trim() ? payload.meta.title.trim() : undefined;
  const normalizedMetaTitle = metaTitle && !url?.includes(metaTitle) ? metaTitle : undefined;
  // `expo-share-intent` duplicates `webUrl` into `text` for retrocompatibility on iOS web shares;
  // prefer the extracted page title when `text` is just an identical copy of `webUrl`.
  const text = rawText && rawText !== url ? rawText : (normalizedMetaTitle ?? rawText);

  const batchId = generateShareUuid();
  const cacheRoot = params.cacheRoot?.trim() || '';
  const files: IncomingShareFile[] = [];
  const copies: PreparedNativeShareBatch['copies'] = [];

  for (const [idx, rawFile] of (payload.files ?? []).entries()) {
    const sourceUri = typeof rawFile?.path === 'string' ? normalizeFileUri(rawFile.path) : '';
    if (!sourceUri) continue;
    const rawName =
      (typeof rawFile.fileName === 'string' && rawFile.fileName.trim()) ||
      sourceUri.split('/').pop() ||
      `shared-${idx + 1}`;
    const mimeType =
      typeof rawFile.mimeType === 'string' && rawFile.mimeType.trim()
        ? rawFile.mimeType.trim()
        : 'application/octet-stream';

    if (cacheRoot) {
      const slot = allocateShareFileSlot(cacheRoot, batchId, rawName);
      copies.push({
        sourceUri,
        targetDir: slot.dir,
        targetPath: slot.path,
      });
      files.push({
        id: slot.fileId,
        name: slot.safeName,
        mimeType,
        uri: slot.path,
        isImage: isImageMimeOrName(mimeType, slot.safeName),
        isolatedDir: slot.dir,
      });
    } else {
      const safeName = sanitizeSharedFileName(rawName, `shared-${idx + 1}`);
      files.push({
        id: generateShareUuid(),
        name: safeName,
        mimeType,
        uri: sourceUri,
        isImage: isImageMimeOrName(mimeType, safeName),
      });
    }
  }

  if (!text && !url && files.length === 0) return null;

  return {
    batch: {
      id: batchId,
      createdAt: (params.now ?? Date.now)(),
      ...(text ? { text } : {}),
      ...(url ? { url } : {}),
      files,
    },
    copies,
  };
}
