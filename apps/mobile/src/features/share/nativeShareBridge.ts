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

function normalizeFileUri(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^(?:file|content):\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `file://${trimmed}`;
  return trimmed;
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
  const text = rawText ?? (metaTitle && (!url || !url.includes(metaTitle)) ? metaTitle : undefined);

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
