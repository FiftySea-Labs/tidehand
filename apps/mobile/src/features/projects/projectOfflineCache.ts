/**
 * Tier-2 ACL-Fenced Offline Read-Only Project Cache (Module 4 / V1-PR 3).
 *
 * Persists recently viewed `MobileProjectDetail`, `MobileProjectDirResponse`,
 * and editable text/Markdown/CSV/notes `MobileProjectFileReadResult` entries
 * in encrypted FileKV (`tidehand:project-cache:v1:<hostId>`).
 *
 * Security & correctness invariants:
 * - Bounded 6 MiB LRU budget per host, 512 KiB max per text file, 30-day TTL;
 * - Never stores binary blobs or data URLs;
 * - Strict Security Fence: every persisted document is tagged with
 *   `(hostId, principalId, aclVersion)`. Any change in `aclVersion`,
 *   `principalId`, project grant downgrade/revocation, or host unpair/disconnect
 *   triggers an immediate epoch-fenced wipe so revoked or newly `excludedSubdirs`
 *   files are NEVER served offline.
 */

import {
  utf8ByteLength,
  type EffectiveAclView,
  type KeyValueStorage,
  type ProjectGrantMode,
} from '@tidehand/remote-protocol';
import {
  clearPinnedProjectFileCache,
  readCachedPinnedProjectFile,
  removeCachedPinnedProjectFile,
} from './offlineCache';
import type { MobileProjectDetail, MobileProjectDirResponse, MobileProjectFileReadResult } from './projectClient';

export const PROJECT_CACHE_KEY_PREFIX = 'tidehand:project-cache:v1:';
export const PROJECT_CACHE_MAX_BYTES = 6 * 1024 * 1024;
export const PROJECT_CACHE_MAX_FILE_BYTES = 512 * 1024;
export const PROJECT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PROJECT_PDF_CACHE_MAX_FILES_PER_HOST = 20;
export const PROJECT_PDF_CACHE_MAX_BYTES_PER_HOST = 150 * 1024 * 1024;

export const NON_CACHEABLE_PROJECT_FILE_ERROR_CODES: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'PROJECT_ACCESS_DENIED',
  'ACL_DENIED',
  'ACL_FORBIDDEN',
  'FORBIDDEN',
  'RESOURCE_OUT_OF_SCOPE',
  'PERMISSION_DENIED',
  'UNAUTHORIZED',
  'SENSITIVE_PATH_BLOCKED',
  'DEVICE_REVOKED',
  'DEVICE_DISABLED',
]);

const OFFLINE_OR_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'HOST_OFFLINE',
  'TRANSPORT_CLOSED',
  'TRANSPORT_ABORTED',
  'RPC_TIMEOUT',
  'RELAY_CONNECT_TIMEOUT',
  'LAN_CONNECT_TIMEOUT',
  'OVERLAY_CONNECT_TIMEOUT',
  'NETWORK_ERROR',
  'DISCONNECTED',
  'CONNECTION_CLOSED',
  'RELAY_UNAVAILABLE',
]);

export function extractProjectRpcErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === 'string' && raw.trim()) return raw.trim().toUpperCase();
  }
  if (err instanceof Error) {
    const msg = err.message.trim().toUpperCase();
    if (NON_CACHEABLE_PROJECT_FILE_ERROR_CODES.has(msg) || OFFLINE_OR_TRANSPORT_ERROR_CODES.has(msg)) {
      return msg;
    }
    const prefix = msg.split(/[:\s]/, 1)[0] ?? '';
    if (NON_CACHEABLE_PROJECT_FILE_ERROR_CODES.has(prefix) || OFFLINE_OR_TRANSPORT_ERROR_CODES.has(prefix)) {
      return prefix;
    }
  }
  return undefined;
}

/**
 * Returns true when the host explicitly rejected a file read due to missing file,
 * ACL revocation, or out-of-scope path. Callers MUST clear any displayed file,
 * purge the file from local caches, and NEVER serve stale offline content.
 */
export function isExplicitProjectAccessOrNotFoundError(err: unknown): boolean {
  const code = extractProjectRpcErrorCode(err);
  return Boolean(code && NON_CACHEABLE_PROJECT_FILE_ERROR_CODES.has(code));
}

/**
 * Returns true ONLY for genuine offline, network, or transport failures where
 * falling back to an ACL-fenced offline cached copy is safe.
 */
export function isOfflineOrTransportProjectError(err: unknown): boolean {
  if (isExplicitProjectAccessOrNotFoundError(err)) return false;
  const code = extractProjectRpcErrorCode(err);
  if (code) return OFFLINE_OR_TRANSPORT_ERROR_CODES.has(code);
  return true;
}

const CACHEABLE_TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.ini',
  '.cfg',
]);

const PROJECT_GRANT_RANK: Record<ProjectGrantMode, number> = {
  none: 0,
  view_only: 1,
  collaborate: 2,
  manage: 3,
};

export interface ProjectCacheSecurityFence {
  hostId: string;
  principalId: string;
  aclVersion: number;
}

interface CachedEntryEnvelope<T> {
  value: T;
  savedAt: number;
  accessedAt: number;
}

export interface CachedProjectPdfMeta {
  file: MobileProjectFileReadResult;
  sha256: string;
  localUri: string;
  bytes: number;
}

interface ProjectHostCacheDocument {
  v: 1;
  hostId: string;
  principalId: string;
  aclVersion: number;
  savedAt: number;
  details: Record<string, CachedEntryEnvelope<MobileProjectDetail>>;
  dirs: Record<string, CachedEntryEnvelope<MobileProjectDirResponse>>;
  files: Record<string, CachedEntryEnvelope<MobileProjectFileReadResult>>;
  pdfs?: Record<string, CachedEntryEnvelope<CachedProjectPdfMeta>>;
}

export interface ProjectOfflineCacheOptions {
  storage: KeyValueStorage;
  now?: () => number;
  maxBytes?: number;
  maxFileBytes?: number;
  ttlMs?: number;
  /** Optional host-scoped cleanup hook (e.g. deleting fenced PDF disk cache on wipe/ACL change). */
  onWipeHost?: (hostId: string) => void | Promise<void>;
  /** Optional single-PDF disk cleanup hook called on LRU eviction or explicit ACL/not-found removal. */
  onRemovePdfFile?: (localUri: string) => void | Promise<void>;
}

export function resolveProjectCacheFence(
  hostId: string | undefined | null,
  acl: EffectiveAclView | null | undefined,
): ProjectCacheSecurityFence | null {
  const cleanHost = typeof hostId === 'string' ? hostId.trim() : '';
  if (!cleanHost || !acl) return null;
  const principalId =
    typeof acl.principalId === 'string' && acl.principalId.trim() ? acl.principalId.trim() : acl.isOwner ? 'owner' : '';
  const aclVersion =
    typeof acl.aclVersion === 'number' && Number.isFinite(acl.aclVersion) && acl.aclVersion >= 0
      ? Math.floor(acl.aclVersion)
      : -1;
  if (!principalId || aclVersion < 0) return null;
  return { hostId: cleanHost, principalId, aclVersion };
}

/**
 * Returns true if transitioning from `prevAcl` to `nextAcl` requires an immediate
 * full wipe of the host's project offline cache (different principal, any `aclVersion`
 * change, loss of owner status, or any project grant revocation/downgrade).
 */
export function shouldWipeProjectCacheForAclTransition(
  prevAcl: EffectiveAclView | null | undefined,
  nextAcl: EffectiveAclView | null | undefined,
): boolean {
  if (!nextAcl) return true;
  if (!prevAcl) return false;
  if (prevAcl.principalId !== nextAcl.principalId) return true;
  if (prevAcl.aclVersion !== nextAcl.aclVersion) return true;
  if (prevAcl.isOwner && !nextAcl.isOwner) return true;

  if (!nextAcl.isOwner) {
    const prevModes = prevAcl.projectModes ?? {};
    const nextModes = nextAcl.projectModes ?? {};
    for (const [projectId, prevMode] of Object.entries(prevModes)) {
      const nextMode = nextModes[projectId] ?? 'none';
      if (PROJECT_GRANT_RANK[nextMode] < PROJECT_GRANT_RANK[prevMode]) {
        return true;
      }
    }
  }
  return false;
}

function isCacheableTextFile(file: MobileProjectFileReadResult, maxFileBytes: number): boolean {
  if (!file || file.binary || typeof file.content !== 'string') return false;
  const ext = (file.ext ?? '').toLowerCase();
  const isText =
    file.capability?.tier === 'editable' ||
    CACHEABLE_TEXT_EXTS.has(ext) ||
    file.relPath.toLowerCase().endsWith('.notes.md');
  if (!isText) return false;
  return utf8ByteLength(file.content) <= maxFileBytes;
}

function sanitizeFileForCache(file: MobileProjectFileReadResult): MobileProjectFileReadResult {
  const { dataUrl: _omitDataUrl, ...rest } = file;
  return {
    ...rest,
    binary: false,
  };
}

function makeDirKey(projectId: string, relDir: string): string {
  return `${projectId}\u0000${relDir}`;
}

function makeFileKey(projectId: string, relPath: string): string {
  return `${projectId}\u0000${relPath}`;
}

function pruneExpiredEntries(doc: ProjectHostCacheDocument, nowMs: number, ttlMs: number): void {
  for (const [key, entry] of Object.entries(doc.files)) {
    if (!entry || nowMs - entry.savedAt > ttlMs) delete doc.files[key];
  }
  if (doc.pdfs) {
    for (const [key, entry] of Object.entries(doc.pdfs)) {
      if (!entry || nowMs - entry.savedAt > ttlMs) delete doc.pdfs[key];
    }
  }
  for (const [key, entry] of Object.entries(doc.dirs)) {
    if (!entry || nowMs - entry.savedAt > ttlMs) delete doc.dirs[key];
  }
  for (const [key, entry] of Object.entries(doc.details)) {
    if (!entry || nowMs - entry.savedAt > ttlMs) delete doc.details[key];
  }
}

function evictOneOldest<T>(bucket: Record<string, CachedEntryEnvelope<T>>): boolean {
  let oldestKey: string | null = null;
  let oldestAccess = Number.POSITIVE_INFINITY;
  for (const [key, entry] of Object.entries(bucket)) {
    const access = typeof entry?.accessedAt === 'number' ? entry.accessedAt : 0;
    if (access < oldestAccess) {
      oldestAccess = access;
      oldestKey = key;
    }
  }
  if (!oldestKey) return false;
  delete bucket[oldestKey];
  return true;
}

function enforceBudgetAndSerialize(doc: ProjectHostCacheDocument, maxBytes: number): string {
  let serialized = JSON.stringify(doc);
  while (utf8ByteLength(serialized) > maxBytes) {
    if (evictOneOldest(doc.files)) {
      serialized = JSON.stringify(doc);
      continue;
    }
    if (evictOneOldest(doc.dirs)) {
      serialized = JSON.stringify(doc);
      continue;
    }
    if (evictOneOldest(doc.details)) {
      serialized = JSON.stringify(doc);
      continue;
    }
    break;
  }
  return serialized;
}

export function createProjectOfflineCache(options: ProjectOfflineCacheOptions) {
  const { storage, onWipeHost, onRemovePdfFile } = options;
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? PROJECT_CACHE_MAX_BYTES;
  const maxFileBytes = options.maxFileBytes ?? PROJECT_CACHE_MAX_FILE_BYTES;
  const ttlMs = options.ttlMs ?? PROJECT_CACHE_TTL_MS;

  const queues = new Map<string, Promise<unknown>>();
  const writeEpochByHost = new Map<string, number>();

  async function runHostSideEffectWipes(hostId: string): Promise<void> {
    clearPinnedProjectFileCache(hostId);
    if (onWipeHost) {
      await Promise.resolve(onWipeHost(hostId)).catch(() => {});
    }
  }

  function storageKey(hostId: string): string {
    return `${PROJECT_CACHE_KEY_PREFIX}${hostId}`;
  }

  function getHostEpoch(hostId: string): number {
    return writeEpochByHost.get(hostId) ?? 0;
  }

  function invalidateHost(hostId: string): number {
    const next = getHostEpoch(hostId) + 1;
    writeEpochByHost.set(hostId, next);
    return next;
  }

  function inOrder<T>(hostId: string, operation: () => Promise<T>): Promise<T> {
    const prev = queues.get(hostId) ?? Promise.resolve();
    const next = prev.then(operation, operation);
    const tail = next.catch(() => undefined);
    queues.set(hostId, tail);
    void tail.then(() => {
      if (queues.get(hostId) === tail) queues.delete(hostId);
    });
    return next;
  }

  function createEmptyDoc(fence: ProjectCacheSecurityFence, ts: number): ProjectHostCacheDocument {
    return {
      v: 1,
      hostId: fence.hostId,
      principalId: fence.principalId,
      aclVersion: fence.aclVersion,
      savedAt: ts,
      details: {},
      dirs: {},
      files: {},
      pdfs: {},
    };
  }

  async function readAndVerifyDocUnlocked(
    fence: ProjectCacheSecurityFence,
  ): Promise<{ doc: ProjectHostCacheDocument | null; wiped: boolean }> {
    const raw = await Promise.resolve(storage.getItem(storageKey(fence.hostId)));
    if (!raw) return { doc: null, wiped: false };
    try {
      const parsed = JSON.parse(raw) as Partial<ProjectHostCacheDocument>;
      if (parsed?.v !== 1 || typeof parsed.savedAt !== 'number') {
        await Promise.resolve(storage.removeItem(storageKey(fence.hostId)));
        await runHostSideEffectWipes(fence.hostId);
        return { doc: null, wiped: true };
      }
      // Strict Security Fence: any mismatch in hostId, principalId, or aclVersion wipes immediately.
      if (
        parsed.hostId !== fence.hostId ||
        parsed.principalId !== fence.principalId ||
        parsed.aclVersion !== fence.aclVersion
      ) {
        await Promise.resolve(storage.removeItem(storageKey(fence.hostId)));
        await runHostSideEffectWipes(fence.hostId);
        return { doc: null, wiped: true };
      }
      const ts = now();
      if (ts - parsed.savedAt > ttlMs) {
        await Promise.resolve(storage.removeItem(storageKey(fence.hostId)));
        await runHostSideEffectWipes(fence.hostId);
        return { doc: null, wiped: true };
      }
      const doc: ProjectHostCacheDocument = {
        v: 1,
        hostId: parsed.hostId,
        principalId: parsed.principalId,
        aclVersion: parsed.aclVersion,
        savedAt: parsed.savedAt,
        details: parsed.details && typeof parsed.details === 'object' ? parsed.details : {},
        dirs: parsed.dirs && typeof parsed.dirs === 'object' ? parsed.dirs : {},
        files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
        pdfs: parsed.pdfs && typeof parsed.pdfs === 'object' ? parsed.pdfs : {},
      };
      pruneExpiredEntries(doc, ts, ttlMs);
      return { doc, wiped: false };
    } catch {
      await Promise.resolve(storage.removeItem(storageKey(fence.hostId)));
      await runHostSideEffectWipes(fence.hostId);
      return { doc: null, wiped: true };
    }
  }

  async function persistDocUnlocked(hostId: string, epoch: number, doc: ProjectHostCacheDocument): Promise<boolean> {
    if (epoch !== getHostEpoch(hostId)) return false;
    const ts = now();
    doc.savedAt = ts;
    pruneExpiredEntries(doc, ts, ttlMs);
    const serialized = enforceBudgetAndSerialize(doc, maxBytes);
    if (epoch !== getHostEpoch(hostId)) return false;
    await Promise.resolve(storage.setItem(storageKey(hostId), serialized));
    if (epoch !== getHostEpoch(hostId)) {
      await Promise.resolve(storage.removeItem(storageKey(hostId))).catch(() => {});
      return false;
    }
    return true;
  }

  async function wipeHost(hostId: string): Promise<void> {
    if (!hostId) return;
    invalidateHost(hostId);
    await inOrder(hostId, async () => {
      await Promise.resolve(storage.removeItem(storageKey(hostId)));
      await runHostSideEffectWipes(hostId);
    });
  }

  async function reconcileAcl(
    hostId: string,
    nextAcl: EffectiveAclView | null | undefined,
    prevAcl?: EffectiveAclView | null,
  ): Promise<boolean> {
    if (!hostId) return false;
    const nextFence = resolveProjectCacheFence(hostId, nextAcl);
    if (!nextFence || shouldWipeProjectCacheForAclTransition(prevAcl, nextAcl)) {
      await wipeHost(hostId);
      return true;
    }
    // Also inspect persisted fence in case previous session had a different aclVersion/principalId.
    return inOrder(hostId, async () => {
      const { wiped } = await readAndVerifyDocUnlocked(nextFence);
      return wiped;
    });
  }

  async function readDetail(fence: ProjectCacheSecurityFence, projectId: string): Promise<MobileProjectDetail | null> {
    return inOrder(fence.hostId, async () => {
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc) return null;
      const entry = doc.details[projectId];
      if (!entry) return null;
      entry.accessedAt = now();
      return entry.value;
    });
  }

  async function saveDetail(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    detail: MobileProjectDetail,
  ): Promise<boolean> {
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return false;
      const ts = now();
      const { doc: existing } = await readAndVerifyDocUnlocked(fence);
      const doc = existing ?? createEmptyDoc(fence, ts);
      doc.details[projectId] = { value: detail, savedAt: ts, accessedAt: ts };
      return persistDocUnlocked(fence.hostId, epoch, doc);
    });
  }

  async function readDir(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    relDir: string,
  ): Promise<MobileProjectDirResponse | null> {
    return inOrder(fence.hostId, async () => {
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc) return null;
      const entry = doc.dirs[makeDirKey(projectId, relDir)];
      if (!entry) return null;
      entry.accessedAt = now();
      return entry.value;
    });
  }

  async function saveDir(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    relDir: string,
    dir: MobileProjectDirResponse,
  ): Promise<boolean> {
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return false;
      const ts = now();
      const { doc: existing } = await readAndVerifyDocUnlocked(fence);
      const doc = existing ?? createEmptyDoc(fence, ts);
      doc.dirs[makeDirKey(projectId, relDir)] = { value: dir, savedAt: ts, accessedAt: ts };
      return persistDocUnlocked(fence.hostId, epoch, doc);
    });
  }

  async function readFile(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    relPath: string,
  ): Promise<MobileProjectFileReadResult | null> {
    return inOrder(fence.hostId, async () => {
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc) return null;
      const entry = doc.files[makeFileKey(projectId, relPath)];
      if (!entry) return null;
      entry.accessedAt = now();
      return entry.value;
    });
  }

  async function saveFile(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    file: MobileProjectFileReadResult,
  ): Promise<boolean> {
    if (!isCacheableTextFile(file, maxFileBytes)) return false;
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return false;
      const ts = now();
      const { doc: existing } = await readAndVerifyDocUnlocked(fence);
      const doc = existing ?? createEmptyDoc(fence, ts);
      doc.files[makeFileKey(projectId, file.relPath)] = {
        value: sanitizeFileForCache(file),
        savedAt: ts,
        accessedAt: ts,
      };
      return persistDocUnlocked(fence.hostId, epoch, doc);
    });
  }

  async function readPdfMeta(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    relPath: string,
  ): Promise<CachedProjectPdfMeta | null> {
    return inOrder(fence.hostId, async () => {
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc?.pdfs) return null;
      const entry = doc.pdfs[makeFileKey(projectId, relPath)];
      if (!entry) return null;
      entry.accessedAt = now();
      return entry.value;
    });
  }

  async function savePdfMeta(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    meta: CachedProjectPdfMeta,
  ): Promise<boolean> {
    if (!meta?.file?.relPath || !/^[0-9a-f]{64}$/i.test(meta.sha256) || !meta.localUri) return false;
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return false;
      const ts = now();
      const { doc: existing } = await readAndVerifyDocUnlocked(fence);
      const doc = existing ?? createEmptyDoc(fence, ts);
      if (!doc.pdfs) doc.pdfs = {};
      const key = makeFileKey(projectId, meta.file.relPath);
      const prevUri = doc.pdfs[key]?.value.localUri;
      doc.pdfs[key] = {
        value: {
          ...meta,
          sha256: meta.sha256.toLowerCase(),
          file: { ...meta.file, sha256: meta.sha256.toLowerCase(), binary: true, mimeType: 'application/pdf' },
        },
        savedAt: ts,
        accessedAt: ts,
      };
      // Enforce per-host PDF disk LRU (max 20 files / 150 MiB).
      const evictedUris: string[] = [];
      if (prevUri && prevUri !== meta.localUri) {
        evictedUris.push(prevUri);
      }
      const entriesByAccess = () =>
        Object.entries(doc.pdfs ?? {}).sort((a, b) => (a[1]?.accessedAt ?? 0) - (b[1]?.accessedAt ?? 0));
      let sorted = entriesByAccess();
      let totalPdfBytes = sorted.reduce((sum, [, e]) => sum + Math.max(0, e?.value.bytes ?? 0), 0);
      while (
        sorted.length > 1 &&
        (sorted.length > PROJECT_PDF_CACHE_MAX_FILES_PER_HOST || totalPdfBytes > PROJECT_PDF_CACHE_MAX_BYTES_PER_HOST)
      ) {
        const victim = sorted.shift();
        if (!victim || victim[0] === key) continue;
        delete doc.pdfs[victim[0]];
        totalPdfBytes -= Math.max(0, victim[1]?.value.bytes ?? 0);
        if (victim[1]?.value.localUri) evictedUris.push(victim[1].value.localUri);
      }
      const ok = await persistDocUnlocked(fence.hostId, epoch, doc);
      if (onRemovePdfFile && evictedUris.length > 0) {
        for (const uri of evictedUris) {
          await Promise.resolve(onRemovePdfFile(uri)).catch(() => {});
        }
      }
      return ok;
    });
  }

  async function removePdfMeta(
    fence: ProjectCacheSecurityFence,
    projectId: string,
    relPath: string,
  ): Promise<CachedProjectPdfMeta | null> {
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return null;
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc?.pdfs) return null;
      const key = makeFileKey(projectId, relPath);
      const existing = doc.pdfs[key]?.value ?? null;
      if (!existing) return null;
      delete doc.pdfs[key];
      await persistDocUnlocked(fence.hostId, epoch, doc);
      if (onRemovePdfFile && existing.localUri) {
        await Promise.resolve(onRemovePdfFile(existing.localUri)).catch(() => {});
      }
      return existing;
    });
  }

  async function removeFile(fence: ProjectCacheSecurityFence, projectId: string, relPath: string): Promise<boolean> {
    removeCachedPinnedProjectFile(fence.hostId, projectId, relPath);
    const epoch = getHostEpoch(fence.hostId);
    return inOrder(fence.hostId, async () => {
      if (epoch !== getHostEpoch(fence.hostId)) return false;
      const { doc } = await readAndVerifyDocUnlocked(fence);
      if (!doc) return false;
      const key = makeFileKey(projectId, relPath);
      let mutated = false;
      let removedPdfUri: string | undefined;
      if (key in doc.files) {
        delete doc.files[key];
        mutated = true;
      }
      if (doc.pdfs && key in doc.pdfs) {
        removedPdfUri = doc.pdfs[key]?.value.localUri;
        delete doc.pdfs[key];
        mutated = true;
      }
      if (!mutated) return false;
      const ok = await persistDocUnlocked(fence.hostId, epoch, doc);
      if (onRemovePdfFile && removedPdfUri) {
        await Promise.resolve(onRemovePdfFile(removedPdfUri)).catch(() => {});
      }
      return ok;
    });
  }

  return {
    invalidateHost,
    wipeHost,
    reconcileAcl,
    readDetail,
    saveDetail,
    readDir,
    saveDir,
    readFile,
    saveFile,
    readPdfMeta,
    savePdfMeta,
    removePdfMeta,
    removeFile,
  };
}

export type ProjectOfflineCache = ReturnType<typeof createProjectOfflineCache>;

let sharedProjectOfflineCache: ProjectOfflineCache | null = null;

export function bindSharedProjectOfflineCache(cache: ProjectOfflineCache): ProjectOfflineCache {
  sharedProjectOfflineCache = cache;
  return cache;
}

export function getSharedProjectOfflineCache(): ProjectOfflineCache | null {
  return sharedProjectOfflineCache;
}

/**
 * Reads an offline project file strictly under a verified `(hostId, principalId, aclVersion)`
 * security fence, falling back to pinned-doc cache only after fenced verification succeeds.
 */
export async function readFencedOfflineProjectFile(params: {
  cache: ProjectOfflineCache | null;
  fence: ProjectCacheSecurityFence | null;
  projectId: string;
  relPath: string;
}): Promise<MobileProjectFileReadResult | null> {
  const { cache, fence, projectId, relPath } = params;
  if (!cache || !fence) return null;
  const cached = await cache.readFile(fence, projectId, relPath).catch(() => null);
  if (cached) return cached;
  return readCachedPinnedProjectFile(fence.hostId, projectId, relPath);
}

/**
 * Handles an online `projects.files.read` failure according to strict ACL cache policy:
 * - Explicit ACL / not-found errors purge the file from both caches and clear any opened viewer;
 * - Genuine offline/transport errors fall back to the fenced offline cache if available;
 * - Other explicit host errors surface without serving stale cache.
 */
export async function resolveProjectFileReadError(params: {
  err: unknown;
  allowCacheFallback: boolean;
  cache: ProjectOfflineCache | null;
  fence: ProjectCacheSecurityFence | null;
  hostId: string;
  projectId: string;
  relPath: string;
  verifyPdfDiskExists?: (localUri: string) => Promise<boolean>;
}): Promise<
  { action: 'clear_and_alert' } | { action: 'fallback'; file: MobileProjectFileReadResult } | { action: 'alert' }
> {
  const { err, allowCacheFallback, cache, fence, hostId, projectId, relPath, verifyPdfDiskExists } = params;
  if (isExplicitProjectAccessOrNotFoundError(err)) {
    removeCachedPinnedProjectFile(hostId, projectId, relPath);
    if (cache && fence) {
      await cache.removeFile(fence, projectId, relPath).catch(() => {});
    }
    return { action: 'clear_and_alert' };
  }
  if (allowCacheFallback && isOfflineOrTransportProjectError(err) && cache && fence) {
    const file = await cache.readFile(fence, projectId, relPath).catch(() => null);
    if (file) return { action: 'fallback', file };
    if (relPath.toLowerCase().endsWith('.pdf')) {
      const pdfMeta = await cache.readPdfMeta(fence, projectId, relPath).catch(() => null);
      if (pdfMeta) {
        const exists = verifyPdfDiskExists ? await verifyPdfDiskExists(pdfMeta.localUri).catch(() => false) : true;
        if (exists) return { action: 'fallback', file: pdfMeta.file };
        await cache.removePdfMeta(fence, projectId, relPath).catch(() => {});
      }
    }
  }
  return { action: 'alert' };
}
