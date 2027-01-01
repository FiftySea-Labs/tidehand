/**
 * Ephemeral in-memory inbox for incoming OS share intents (`tidehand://share`)
 * with per-file UUID directory isolation.
 *
 * Security & correctness invariants:
 * - Separate destination chooser (`/incoming-share`) from upload pipeline: selecting
 *   a BOT binds `destinationBotId` and hands off to the BOT composer's existing
 *   chunked E2EE uploader (`bulk.chunk`).
 * - Every shared file is assigned its own UUID-isolated subdirectory so repeated
 *   shares with identical names (e.g. `image.jpg`) never overwrite each other.
 * - Pure TypeScript (no React Native imports) so it runs under Node unit tests.
 */

export interface IncomingShareFile {
  id: string;
  name: string;
  mimeType: string;
  uri: string;
  isImage: boolean;
  isolatedDir?: string;
}

export interface IncomingShareBatch {
  id: string;
  createdAt: number;
  text?: string;
  url?: string;
  files: IncomingShareFile[];
  destinationBotId?: string;
  /** True when staged during cold-start deep-link interception so NativeShareIntentBridge presents it after bootReady. */
  deferNavigation?: boolean;
}

let currentBatch: IncomingShareBatch | null = null;
let incomingShareScreenMountCount = 0;
let supersededCleaner: ((batch: IncomingShareBatch) => void) | null = null;
const listeners = new Set<() => void>();

/**
 * Registers an optional cleanup callback invoked whenever an unclaimed share batch
 * is superseded by a newer batch (including via `tidehand://share?...` deep links).
 */
export function registerIncomingShareSupersededCleaner(
  cleaner: ((batch: IncomingShareBatch) => void) | null,
): () => void {
  supersededCleaner = cleaner;
  return () => {
    if (supersededCleaner === cleaner) {
      supersededCleaner = null;
    }
  };
}

/**
 * Derives the parent `tidehand-share-<batchId>/` directory from a per-file
 * `isolatedDir` (`.../tidehand-share-<batchId>/<fileId>/`) so whole-batch
 * cleanup removes the empty parent folder too.
 */
export function resolveShareBatchRootDir(isolatedDir: string | undefined): string | null {
  if (!isolatedDir) return null;
  const match = /^(.*\/tidehand-share-[a-zA-Z0-9-]+\/)[^/]+\/?$/.exec(isolatedDir);
  return match?.[1] ?? null;
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

/**
 * Tracks whether `/incoming-share` is currently mounted on the navigation stack
 * so incoming share deliveries reuse the active screen instead of stacking duplicates.
 */
export function markIncomingShareScreenMounted(): () => void {
  incomingShareScreenMountCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    incomingShareScreenMountCount = Math.max(0, incomingShareScreenMountCount - 1);
  };
}

export function isIncomingShareScreenActive(): boolean {
  return incomingShareScreenMountCount > 0;
}

/** Test-only reset helper for screen-active refcount. */
export function resetIncomingShareScreenActiveForTests(): void {
  incomingShareScreenMountCount = 0;
}

export function generateShareUuid(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sanitizeSharedFileName(rawName: string, fallback = 'shared-file'): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? '';
  const cleaned = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 120) || fallback;
}

/**
 * Computes a collision-free UUID-isolated cache directory and file path for an
 * incoming shared file so duplicate filenames in one batch never collide.
 */
export function allocateShareFileSlot(
  cacheRoot: string,
  batchId: string,
  originalName: string,
  fileId = generateShareUuid(),
): { fileId: string; dir: string; path: string; safeName: string } {
  const normalizedRoot = cacheRoot.endsWith('/') ? cacheRoot : `${cacheRoot}/`;
  const safeBatch = batchId.replace(/[^a-zA-Z0-9-]/g, '');
  const safeName = sanitizeSharedFileName(originalName);
  const dir = `${normalizedRoot}tidehand-share-${safeBatch}/${fileId}/`;
  return {
    fileId,
    dir,
    path: `${dir}${safeName}`,
    safeName,
  };
}

export function isImageMimeOrName(mimeType: string, name: string): boolean {
  if (mimeType.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(name);
}

/**
 * Parses `tidehand://share?text=...&url=...&file=...&name=...&mime=...` into a
 * normalized share batch. Supports repeated `file` query params.
 */
export function parseIncomingShareUri(uri: string, now = Date.now): IncomingShareBatch | null {
  const trimmed = uri.trim();
  if (!/^tidehand:\/\/share(?:\?|$)/i.test(trimmed)) return null;

  let query = '';
  const qIdx = trimmed.indexOf('?');
  if (qIdx >= 0) query = trimmed.slice(qIdx + 1);

  const params = new URLSearchParams(query);
  const text = params.get('text')?.trim() || undefined;
  const url = params.get('url')?.trim() || undefined;
  const fileUris = params
    .getAll('file')
    .map((v) => v.trim())
    .filter(Boolean);
  const names = params.getAll('name');
  const mimes = params.getAll('mime');

  const files: IncomingShareFile[] = fileUris.map((fileUri, idx) => {
    const rawName = names[idx]?.trim() || fileUri.split('/').pop() || `shared-${idx + 1}`;
    const safeName = sanitizeSharedFileName(rawName, `shared-${idx + 1}`);
    const mimeType = mimes[idx]?.trim() || 'application/octet-stream';
    return {
      id: generateShareUuid(),
      name: safeName,
      mimeType,
      uri: fileUri,
      isImage: isImageMimeOrName(mimeType, safeName),
    };
  });

  if (!text && !url && files.length === 0) return null;

  return {
    id: generateShareUuid(),
    createdAt: now(),
    text,
    url,
    files,
  };
}

export function formatIncomingShareText(batch: Pick<IncomingShareBatch, 'text' | 'url'>): string {
  const parts: string[] = [];
  if (batch.text?.trim()) parts.push(batch.text.trim());
  if (batch.url?.trim() && !batch.text?.includes(batch.url.trim())) {
    parts.push(batch.url.trim());
  }
  return parts.join('\n');
}

/**
 * Replaces the active incoming share batch and returns any previously held
 * unclaimed batch so callers can safely delete superseded temp directories.
 */
export function setIncomingShareBatch(batch: IncomingShareBatch | null): IncomingShareBatch | null {
  const previous =
    currentBatch && currentBatch.id !== batch?.id && !currentBatch.destinationBotId ? currentBatch : null;
  currentBatch = batch;
  notify();
  if (previous && supersededCleaner) {
    try {
      supersededCleaner(previous);
    } catch {
      // Ignore best-effort cleanup callback failures.
    }
  }
  return previous;
}

/**
 * Removes a single shared file from an unclaimed batch. When removing the last
 * file leaves neither text nor URL behind, clears the batch and sets `emptied: true`.
 */
export function removeIncomingShareFile(
  batchId: string,
  fileId: string,
): { batch: IncomingShareBatch | null; removedFile: IncomingShareFile | null; emptied: boolean } {
  if (!currentBatch || currentBatch.id !== batchId || currentBatch.destinationBotId) {
    return { batch: currentBatch, removedFile: null, emptied: false };
  }
  const idx = currentBatch.files.findIndex((file) => file.id === fileId);
  if (idx < 0) {
    return { batch: currentBatch, removedFile: null, emptied: false };
  }
  const removedFile = currentBatch.files[idx]!;
  const nextFiles = currentBatch.files.filter((file) => file.id !== fileId);
  const hasTextOrUrl = Boolean(currentBatch.text?.trim() || currentBatch.url?.trim());
  if (nextFiles.length === 0 && !hasTextOrUrl) {
    currentBatch = null;
    notify();
    return { batch: null, removedFile, emptied: true };
  }
  const nextBatch: IncomingShareBatch = {
    ...currentBatch,
    files: nextFiles,
  };
  currentBatch = nextBatch;
  notify();
  return { batch: nextBatch, removedFile, emptied: false };
}

export function ingestIncomingShareUri(
  uri: string,
  now = Date.now,
  options?: { deferNavigation?: boolean },
): IncomingShareBatch | null {
  const parsed = parseIncomingShareUri(uri, now);
  if (parsed) {
    const staged: IncomingShareBatch = options?.deferNavigation ? { ...parsed, deferNavigation: true } : parsed;
    setIncomingShareBatch(staged);
    return staged;
  }
  return null;
}

export function getIncomingShareBatch(): IncomingShareBatch | null {
  return currentBatch;
}

export function selectIncomingShareBot(batchId: string, botId: string): boolean {
  if (!currentBatch || currentBatch.id !== batchId || !botId.trim()) return false;
  currentBatch = { ...currentBatch, destinationBotId: botId.trim() };
  notify();
  return true;
}

/**
 * One-shot claim by the target BOT composer. Only consumes the batch when
 * `destinationBotId` matches `botId`, preventing cross-BOT leakage.
 */
export function consumeIncomingShareForBot(botId: string): IncomingShareBatch | null {
  if (!currentBatch || currentBatch.destinationBotId !== botId) return null;
  const claimed = currentBatch;
  currentBatch = null;
  notify();
  return claimed;
}

export function clearIncomingShareBatch(batchId?: string): IncomingShareBatch | null {
  if (!currentBatch) return null;
  if (batchId && currentBatch.id !== batchId) return null;
  const removed = currentBatch;
  currentBatch = null;
  notify();
  return removed;
}

export function subscribeIncomingShare(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
