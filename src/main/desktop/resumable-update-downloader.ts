/**
 * Resumable HTTP Range downloader for TideHand Desktop updates.
 *
 * Persists partial bytes and metadata under `<updaterCacheDir>/resume-staging/`
 * independently of `electron-updater`'s `pending/` directory so network drops,
 * stalls, pauses, system sleep, mirror-to-GitHub failover, and app restarts
 * never discard already-transferred bytes. Once verified against the manifest
 * SHA-512 digest, completed artifacts are promoted atomically into
 * `<updaterCacheDir>/pending/` with `update-info.json` for zero-network handoff
 * to `electron-updater`.
 */

import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { HostError } from '../../shared/host';
import type { UpdateChannel } from '../../shared/update-policy';

export type ResumableUpdateSourceKind = 'mirror' | 'github' | 'custom';
export type ResumablePauseReason = 'user' | 'network' | 'disk_full';

export interface ResumableUpdateSource {
  source: ResumableUpdateSourceKind;
  url: string;
}

export interface ResumableUpdateTarget {
  version: string;
  channel: UpdateChannel;
  fileName: string;
  expectedSha512: string;
  expectedSize?: number;
  isAdminRightsRequired?: boolean;
}

export interface ResumableUpdateMeta {
  schemaVersion: 1;
  version: string;
  channel: UpdateChannel;
  fileName: string;
  primaryUrl: string;
  fallbackUrl?: string;
  activeSource: ResumableUpdateSourceKind;
  expectedSha512: string;
  expectedSize?: number;
  etag?: string;
  downloadedBytes: number;
  pausedByUser: boolean;
  pausedReason?: ResumablePauseReason;
  updatedAt: number;
}

export interface InspectedResumableArtifact {
  exists: boolean;
  partPath: string;
  metaPath: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  pausedByUser: boolean;
  pausedReason?: ResumablePauseReason;
  activeSource?: ResumableUpdateSourceKind;
  etag?: string;
}

export interface ResumableDownloadProgressEvent {
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  resumedFromBytes: number;
  source: ResumableUpdateSourceKind;
  failedOver?: boolean;
  attempt: number;
}

export interface DownloadResumableUpdateOptions {
  cacheDir: string;
  target: ResumableUpdateTarget;
  sources: readonly ResumableUpdateSource[];
  userAgent: string;
  signal?: AbortSignal;
  allowLoopbackHttp?: boolean;
  fetchImpl?: typeof fetch;
  statfsImpl?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  stallTimeoutMs?: number;
  lowSpeedWindowMs?: number;
  lowSpeedBytesPerSecond?: number;
  maxSlowReconnects?: number;
  maxStalledAttemptsPerSource?: number;
  minFreeDiskHeadroomBytes?: number;
  onProgress?: (event: ResumableDownloadProgressEvent) => void;
  onLog?: (level: 'info' | 'warn', message: string, data?: Record<string, unknown>) => void;
}

export interface DownloadResumableUpdateResult {
  stagedPath: string;
  pendingFilePath: string;
  totalBytes: number;
  resumedFromBytes: number;
  sourceUsed: ResumableUpdateSourceKind;
  sha512: string;
}

export const RESUME_STAGING_DIR_NAME = 'resume-staging';
const DEFAULT_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
// Strictly shorter than UpdateService's 60s outer stall ceiling so inner retry & failover run cleanly.
const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const DEFAULT_LOW_SPEED_WINDOW_MS = 30_000;
const DEFAULT_LOW_SPEED_BPS = 4_096;
const DEFAULT_MAX_SLOW_RECONNECTS = 3;
const DEFAULT_MAX_STALLED_PER_SOURCE = 2;
const DEFAULT_FREE_SPACE_HEADROOM_BYTES = 128 * 1024 * 1024;
const META_FLUSH_INTERVAL_MS = 2_000;
const MAX_REDIRECTS = 5;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'private-token',
]);

export function resolveResumeStagingDir(cacheDir: string): string {
  return join(cacheDir, RESUME_STAGING_DIR_NAME);
}

function sanitizeFlatFileName(raw: string): string {
  const clean = basename(raw.trim());
  if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) {
    throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'INVALID_ARTIFACT_FILENAME' });
  }
  return clean;
}

export function resolveResumePaths(
  cacheDir: string,
  fileName: string,
): {
  stagingDir: string;
  partPath: string;
  metaPath: string;
} {
  const safeName = sanitizeFlatFileName(fileName);
  const stagingDir = resolveResumeStagingDir(cacheDir);
  return {
    stagingDir,
    partPath: join(stagingDir, `${safeName}.part`),
    metaPath: join(stagingDir, `${safeName}.meta.json`),
  };
}

function isStrongEtag(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && !/^w\//i.test(trimmed);
}

function isAllowedTransferUrl(rawUrl: string, allowLoopbackHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'INVALID_TRANSFER_URL' });
  }
  if (parsed.username || parsed.password) {
    throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'CREDENTIALS_IN_URL' });
  }
  if (parsed.protocol === 'https:') return parsed;
  if (
    allowLoopbackHttp &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
  ) {
    return parsed;
  }
  throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'INSECURE_TRANSFER_URL' });
}

function readPartFileSize(partPath: string): number {
  try {
    const info = statSync(partPath);
    return info.isFile() && info.size > 0 ? info.size : 0;
  } catch {
    return 0;
  }
}

export function readResumableUpdateMeta(metaPath: string): ResumableUpdateMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.version !== 'string' ||
      typeof parsed.fileName !== 'string' ||
      typeof parsed.expectedSha512 !== 'string' ||
      typeof parsed.primaryUrl !== 'string'
    ) {
      return null;
    }
    const channel: UpdateChannel = parsed.channel === 'beta' ? 'beta' : 'stable';
    const activeSource: ResumableUpdateSourceKind =
      parsed.activeSource === 'github' || parsed.activeSource === 'custom' ? parsed.activeSource : 'mirror';
    const pausedReason: ResumablePauseReason | undefined =
      parsed.pausedReason === 'user' || parsed.pausedReason === 'network' || parsed.pausedReason === 'disk_full'
        ? parsed.pausedReason
        : undefined;
    return {
      schemaVersion: 1,
      version: parsed.version,
      channel,
      fileName: parsed.fileName,
      primaryUrl: parsed.primaryUrl,
      ...(typeof parsed.fallbackUrl === 'string' ? { fallbackUrl: parsed.fallbackUrl } : {}),
      activeSource,
      expectedSha512: parsed.expectedSha512,
      ...(typeof parsed.expectedSize === 'number' && Number.isFinite(parsed.expectedSize) && parsed.expectedSize > 0
        ? { expectedSize: Math.floor(parsed.expectedSize) }
        : {}),
      ...(typeof parsed.etag === 'string' && parsed.etag.trim() ? { etag: parsed.etag.trim() } : {}),
      downloadedBytes:
        typeof parsed.downloadedBytes === 'number' &&
        Number.isFinite(parsed.downloadedBytes) &&
        parsed.downloadedBytes >= 0
          ? Math.floor(parsed.downloadedBytes)
          : 0,
      pausedByUser: parsed.pausedByUser === true,
      ...(pausedReason ? { pausedReason } : {}),
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function writeResumableUpdateMeta(metaPath: string, meta: ResumableUpdateMeta): void {
  mkdirSync(dirname(metaPath), { recursive: true });
  const tmpPath = `${metaPath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(meta), { mode: 0o600 });
  renameSync(tmpPath, metaPath);
}

/**
 * Inspects whether a valid partial artifact exists for the target release.
 * Disk `.part` size is authoritative so hard crashes never discard flushed bytes.
 */
export function inspectResumableUpdateArtifact(
  cacheDir: string,
  target: Pick<ResumableUpdateTarget, 'version' | 'channel' | 'fileName' | 'expectedSha512' | 'expectedSize'>,
): InspectedResumableArtifact {
  const { partPath, metaPath } = resolveResumePaths(cacheDir, target.fileName);
  const meta = readResumableUpdateMeta(metaPath);
  const actualBytes = readPartFileSize(partPath);
  if (
    !meta ||
    actualBytes <= 0 ||
    meta.version !== target.version ||
    meta.channel !== target.channel ||
    meta.expectedSha512 !== target.expectedSha512
  ) {
    return {
      exists: false,
      partPath,
      metaPath,
      downloadedBytes: 0,
      totalBytes: target.expectedSize ?? 0,
      percent: 0,
      pausedByUser: false,
    };
  }
  const totalBytes = target.expectedSize ?? meta.expectedSize ?? 0;
  if (totalBytes > 0 && actualBytes > totalBytes) {
    rmSync(partPath, { force: true });
    rmSync(metaPath, { force: true });
    return {
      exists: false,
      partPath,
      metaPath,
      downloadedBytes: 0,
      totalBytes,
      percent: 0,
      pausedByUser: false,
    };
  }
  const percent = totalBytes > 0 ? Math.min(100, Math.round((actualBytes / totalBytes) * 1000) / 10) : 0;
  return {
    exists: true,
    partPath,
    metaPath,
    downloadedBytes: actualBytes,
    totalBytes,
    percent,
    pausedByUser: meta.pausedByUser,
    pausedReason: meta.pausedReason,
    activeSource: meta.activeSource,
    etag: meta.etag,
  };
}

/** Updates paused metadata on an existing `.part` without discarding bytes. */
export function markResumableUpdatePaused(
  cacheDir: string,
  fileName: string,
  reason: ResumablePauseReason,
  nowMs: number = Date.now(),
): void {
  try {
    const { partPath, metaPath } = resolveResumePaths(cacheDir, fileName);
    const meta = readResumableUpdateMeta(metaPath);
    if (!meta) return;
    const actualBytes = readPartFileSize(partPath);
    writeResumableUpdateMeta(metaPath, {
      ...meta,
      downloadedBytes: actualBytes,
      pausedByUser: reason === 'user',
      pausedReason: reason,
      updatedAt: nowMs,
    });
  } catch {
    // Best-effort metadata update.
  }
}

/** Removes stale, superseded, or channel-mismatched partial artifacts. */
export function pruneStaleResumeStaging(
  cacheDir: string,
  options: {
    keepFileName?: string;
    keepVersion?: string;
    keepChannel?: UpdateChannel;
    keepSha512?: string;
    maxAgeMs?: number;
    nowMs?: number;
  } = {},
): void {
  const stagingDir = resolveResumeStagingDir(cacheDir);
  if (!existsSync(stagingDir)) return;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const keepSafeName = options.keepFileName ? sanitizeFlatFileName(options.keepFileName) : undefined;
  let entries: string[];
  try {
    entries = readdirSync(stagingDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(stagingDir, entry);
    if (entry.endsWith('.tmp')) {
      rmSync(fullPath, { force: true });
      continue;
    }
    const baseName = entry.endsWith('.meta.json')
      ? entry.slice(0, -'.meta.json'.length)
      : entry.endsWith('.part')
        ? entry.slice(0, -'.part'.length)
        : null;
    if (!baseName) {
      rmSync(fullPath, { force: true });
      continue;
    }
    const matchesKeep =
      keepSafeName !== undefined &&
      baseName === keepSafeName &&
      (() => {
        const meta = readResumableUpdateMeta(join(stagingDir, `${baseName}.meta.json`));
        if (!meta) return false;
        if (options.keepVersion && meta.version !== options.keepVersion) return false;
        if (options.keepChannel && meta.channel !== options.keepChannel) return false;
        if (options.keepSha512 && meta.expectedSha512 !== options.keepSha512) return false;
        return meta.updatedAt <= 0 || nowMs - meta.updatedAt <= maxAgeMs;
      })();
    if (matchesKeep) continue;

    // Preserve unrelated valid partials only when no keep target was specified and file is fresh.
    if (!keepSafeName && !options.keepVersion) {
      try {
        const st = statSync(fullPath);
        if (nowMs - st.mtimeMs <= maxAgeMs) continue;
      } catch {
        // Fall through and remove unreadable entry.
      }
    }
    rmSync(fullPath, { force: true });
  }
}

/**
 * Promotes a verified full artifact into `electron-updater`'s `pending/` cache
 * directory along with `update-info.json` so `DownloadedUpdateHelper` hits the
 * local file with zero network traffic.
 */
export function stageVerifiedUpdateIntoPendingCache(
  cacheDir: string,
  params: {
    sourcePath: string;
    fileName: string;
    sha512: string;
    isAdminRightsRequired?: boolean;
  },
): string {
  const safeName = sanitizeFlatFileName(params.fileName);
  const pendingDir = join(cacheDir, 'pending');
  mkdirSync(pendingDir, { recursive: true });
  const pendingFilePath = join(pendingDir, safeName);
  rmSync(pendingFilePath, { force: true });
  renameSync(params.sourcePath, pendingFilePath);

  const infoPath = join(pendingDir, 'update-info.json');
  const tmpInfoPath = `${infoPath}.tmp`;
  writeFileSync(
    tmpInfoPath,
    JSON.stringify({
      fileName: safeName,
      sha512: params.sha512,
      isAdminRightsRequired: params.isAdminRightsRequired === true,
    }),
    { mode: 0o600 },
  );
  renameSync(tmpInfoPath, infoPath);
  return pendingFilePath;
}

async function computeFileSha512Base64(filePath: string, signal?: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath, { signal, highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

function parseContentRangeHeader(header: string | null): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1]!, 10);
  const end = Number.parseInt(match[2]!, 10);
  const total = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (start < 0 || end < start || total <= end) return null;
  return { start, end, total };
}

function parseUnsatisfiableContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /^bytes\s+\*\/(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const total = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new HostError('UPDATE_DOWNLOAD_CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HostError('UPDATE_DOWNLOAD_CANCELLED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class TransferHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TransferHttpError';
  }
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

async function fetchFollowingSafeRedirects(
  fetchImpl: typeof fetch,
  initialUrl: string,
  initialHeaders: Record<string, string>,
  signal: AbortSignal,
  allowLoopbackHttp: boolean,
): Promise<Response> {
  let currentUrl = isAllowedTransferUrl(initialUrl, allowLoopbackHttp);
  let headers: Record<string, string> = { ...initialHeaders };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(currentUrl.href, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location || hop === MAX_REDIRECTS) {
      throw new TransferHttpError(response.status, `Too many or invalid redirects (${response.status})`);
    }
    const nextUrl = isAllowedTransferUrl(new URL(location, currentUrl).href, allowLoopbackHttp);
    if (nextUrl.origin !== currentUrl.origin) {
      const nextHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(headers)) {
        if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
          nextHeaders[key] = value;
        }
      }
      headers = nextHeaders;
    }
    currentUrl = nextUrl;
  }
  throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'REDIRECT_LIMIT' });
}

/**
 * Downloads an update artifact with full RFC 9110 breakpoint resume, cross-source
 * same-SHA-512 failover, disk-space preflight, low-speed reconnect protection,
 * SHA-512 integrity validation, and atomic promotion into `electron-updater`'s
 * `pending/` cache.
 */
export async function downloadResumableUpdateArtifact(
  options: DownloadResumableUpdateOptions,
): Promise<DownloadResumableUpdateResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const statfsImpl = options.statfsImpl ?? statfs;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const stallTimeoutMs = Math.max(100, options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS);
  const lowSpeedWindowMs = Math.max(200, options.lowSpeedWindowMs ?? DEFAULT_LOW_SPEED_WINDOW_MS);
  const lowSpeedBps = Math.max(0, options.lowSpeedBytesPerSecond ?? DEFAULT_LOW_SPEED_BPS);
  const maxSlowReconnects = Math.max(0, options.maxSlowReconnects ?? DEFAULT_MAX_SLOW_RECONNECTS);
  const maxStalledPerSource = Math.max(1, options.maxStalledAttemptsPerSource ?? DEFAULT_MAX_STALLED_PER_SOURCE);
  const minHeadroom = Math.max(0, options.minFreeDiskHeadroomBytes ?? DEFAULT_FREE_SPACE_HEADROOM_BYTES);

  if (options.sources.length === 0) {
    throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'NO_DOWNLOAD_SOURCES' });
  }
  if (options.signal?.aborted) {
    throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
  }

  const { stagingDir, partPath, metaPath } = resolveResumePaths(options.cacheDir, options.target.fileName);
  mkdirSync(stagingDir, { recursive: true });
  pruneStaleResumeStaging(options.cacheDir, {
    keepFileName: options.target.fileName,
    keepVersion: options.target.version,
    keepChannel: options.target.channel,
    keepSha512: options.target.expectedSha512,
    nowMs: now(),
  });

  const inspected = inspectResumableUpdateArtifact(options.cacheDir, options.target);
  if (!inspected.exists && existsSync(partPath)) {
    rmSync(partPath, { force: true });
    rmSync(metaPath, { force: true });
  }

  let currentMeta: ResumableUpdateMeta = {
    schemaVersion: 1,
    version: options.target.version,
    channel: options.target.channel,
    fileName: sanitizeFlatFileName(options.target.fileName),
    primaryUrl: options.sources[0]!.url,
    ...(options.sources[1] ? { fallbackUrl: options.sources[1].url } : {}),
    activeSource: inspected.activeSource ?? options.sources[0]!.source,
    expectedSha512: options.target.expectedSha512,
    ...(options.target.expectedSize !== undefined
      ? { expectedSize: options.target.expectedSize }
      : inspected.totalBytes > 0
        ? { expectedSize: inspected.totalBytes }
        : {}),
    ...(inspected.etag ? { etag: inspected.etag } : {}),
    downloadedBytes: inspected.downloadedBytes,
    pausedByUser: false,
    updatedAt: now(),
  };
  writeResumableUpdateMeta(metaPath, currentMeta);

  const initialResumedFromBytes = inspected.downloadedBytes;
  let totalBytes = currentMeta.expectedSize ?? 0;

  // Disk-space preflight before opening any network transfer.
  if (totalBytes > 0) {
    const remaining = Math.max(0, totalBytes - inspected.downloadedBytes);
    try {
      const fsStats = await statfsImpl(stagingDir);
      const availableBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
      if (Number.isFinite(availableBytes) && availableBytes < remaining + minHeadroom) {
        markResumableUpdatePaused(options.cacheDir, options.target.fileName, 'disk_full', now());
        throw new HostError('UPDATE_DISK_FULL', { availableBytes, requiredBytes: remaining + minHeadroom });
      }
    } catch (error) {
      if (error instanceof HostError) throw error;
      // Ignore platforms/filesystems where statfs is unsupported.
    }
  }

  const startIdx = options.sources.findIndex((s) => s.source === currentMeta.activeSource);
  // Rotate source list so resuming from a fallback source can still fail back to the primary origin.
  const orderedSources =
    startIdx > 0 ? [...options.sources.slice(startIdx), ...options.sources.slice(0, startIdx)] : [...options.sources];
  const primarySourceKind = options.sources[0]!.source;
  let sourceIdx = 0;
  let totalAttempt = 0;
  let slowReconnects = 0;
  let lastError: unknown;
  let completed = totalBytes > 0 && readPartFileSize(partPath) === totalBytes;

  const resolveOuterAbortPauseReason = (): ResumablePauseReason =>
    options.signal?.reason === 'user' ? 'user' : 'network';

  while (!completed && sourceIdx < orderedSources.length) {
    const active = orderedSources[sourceIdx]!;
    const isFailedOver = options.sources.length > 1 && active.source !== primarySourceKind;
    let stalledAttempts = 0;
    let retried416 = false;

    while (!completed) {
      if (options.signal?.aborted) {
        markResumableUpdatePaused(options.cacheDir, options.target.fileName, resolveOuterAbortPauseReason(), now());
        throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
      }

      totalAttempt += 1;
      const beforeBytes = readPartFileSize(partPath);
      if (totalBytes > 0 && beforeBytes === totalBytes) {
        completed = true;
        break;
      }
      if (totalBytes > 0 && beforeBytes > totalBytes) {
        rmSync(partPath, { force: true });
        currentMeta = { ...currentMeta, downloadedBytes: 0, etag: undefined, updatedAt: now() };
        writeResumableUpdateMeta(metaPath, currentMeta);
      }

      const offset = readPartFileSize(partPath);
      if (totalAttempt > 1) {
        // Notify outer stall watchdogs on each retry/failover attempt so they don't prematurely cancel failover.
        const pct = totalBytes > 0 ? Math.min(100, Math.round((offset / totalBytes) * 1000) / 10) : 0;
        options.onProgress?.({
          percent: pct,
          transferredBytes: offset,
          totalBytes,
          bytesPerSecond: 0,
          resumedFromBytes: initialResumedFromBytes,
          source: active.source,
          ...(isFailedOver ? { failedOver: true } : {}),
          attempt: totalAttempt,
        });
      }
      const headers: Record<string, string> = {
        'user-agent': options.userAgent,
        'accept-encoding': 'identity',
      };
      if (offset > 0) {
        headers.range = `bytes=${offset}-`;
        // Only attach If-Range when continuing on the same origin with a strong ETag.
        if (currentMeta.activeSource === active.source && isStrongEtag(currentMeta.etag)) {
          headers['if-range'] = currentMeta.etag;
        }
      }

      const attemptAbort = new AbortController();
      const abortState: { reason: 'outer' | 'stall' | 'slow' | null } = { reason: null };
      const onOuterAbort = () => {
        abortState.reason = 'outer';
        attemptAbort.abort();
      };
      options.signal?.addEventListener('abort', onOuterAbort, { once: true });
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          abortState.reason = 'stall';
          attemptAbort.abort();
        }, stallTimeoutMs);
        stallTimer.unref?.();
      };
      resetStallTimer();

      let fileStream: ReturnType<typeof createWriteStream> | undefined;
      let streamError: Error | null = null;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await fetchFollowingSafeRedirects(
          fetchImpl,
          active.url,
          headers,
          attemptAbort.signal,
          allowLoopbackHttp,
        );

        if (response.status === 416 && offset > 0) {
          await response.body?.cancel().catch(() => {});
          const serverTotal = parseUnsatisfiableContentRangeTotal(response.headers.get('content-range'));
          if ((serverTotal !== null && serverTotal === offset) || (totalBytes > 0 && totalBytes === offset)) {
            if (serverTotal !== null) totalBytes = serverTotal;
            completed = true;
            break;
          }
          if (!retried416) {
            retried416 = true;
            rmSync(partPath, { force: true });
            currentMeta = {
              ...currentMeta,
              activeSource: active.source,
              downloadedBytes: 0,
              etag: undefined,
              updatedAt: now(),
            };
            writeResumableUpdateMeta(metaPath, currentMeta);
            continue;
          }
          throw new TransferHttpError(416, 'HTTP 416 Range Not Satisfiable');
        }

        if (response.status !== 200 && response.status !== 206) {
          await response.body?.cancel().catch(() => {});
          throw new TransferHttpError(response.status, `HTTP ${response.status}`);
        }

        let append = false;
        let expectedThisTotal = totalBytes;
        const expectedTotalForRange = options.target.expectedSize ?? (totalBytes > 0 ? totalBytes : undefined);
        if (response.status === 206) {
          if (offset <= 0) {
            await response.body?.cancel().catch(() => {});
            throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'UNEXPECTED_206_WITHOUT_RANGE' });
          }
          const parsedRange = parseContentRangeHeader(response.headers.get('content-range'));
          if (
            !parsedRange ||
            parsedRange.start !== offset ||
            (expectedTotalForRange !== undefined && parsedRange.total !== expectedTotalForRange)
          ) {
            await response.body?.cancel().catch(() => {});
            throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'INVALID_CONTENT_RANGE' });
          }
          append = true;
          expectedThisTotal = parsedRange.total;
        } else {
          // Server returned 200 OK (ignored Range or If-Range failed): truncate cleanly from byte 0.
          const clHeader = response.headers.get('content-length');
          const cl = clHeader !== null && /^\d+$/.test(clHeader.trim()) ? Number.parseInt(clHeader.trim(), 10) : 0;
          if (options.target.expectedSize !== undefined && cl > 0 && cl !== options.target.expectedSize) {
            await response.body?.cancel().catch(() => {});
            throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'CONTENT_LENGTH_MISMATCH' });
          }
          append = false;
          if (cl > 0) expectedThisTotal = cl;
        }

        if (!response.body) {
          throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'EMPTY_RESPONSE_BODY' });
        }

        if (expectedThisTotal > 0) totalBytes = expectedThisTotal;
        const responseEtag = response.headers.get('etag');
        let writtenBytes = append ? offset : 0;
        currentMeta = {
          ...currentMeta,
          activeSource: active.source,
          ...(totalBytes > 0 ? { expectedSize: totalBytes } : {}),
          etag: isStrongEtag(responseEtag) ? responseEtag.trim() : undefined,
          downloadedBytes: writtenBytes,
          pausedByUser: false,
          pausedReason: undefined,
          updatedAt: now(),
        };
        writeResumableUpdateMeta(metaPath, currentMeta);

        fileStream = createWriteStream(partPath, { flags: append ? 'a' : 'w', mode: 0o600 });
        fileStream.on('error', (err: Error) => {
          streamError = err;
          attemptAbort.abort();
        });
        await new Promise<void>((resolve, reject) => {
          if (streamError) {
            reject(streamError);
            return;
          }
          const onOpen = () => {
            fileStream!.off('error', onOpenErr);
            resolve();
          };
          const onOpenErr = (err: Error) => {
            fileStream!.off('open', onOpen);
            reject(err);
          };
          fileStream!.once('open', onOpen);
          fileStream!.once('error', onOpenErr);
        });
        reader = response.body.getReader();

        let lastMetaFlushAt = now();
        let lastSpeedAt = now();
        let lastSpeedBytes = writtenBytes;
        let windowStartAt = now();
        let windowStartBytes = writtenBytes;
        let currentSpeedBps = 0;

        const emitProgress = () => {
          const pct = totalBytes > 0 ? Math.min(100, Math.round((writtenBytes / totalBytes) * 1000) / 10) : 0;
          options.onProgress?.({
            percent: pct,
            transferredBytes: writtenBytes,
            totalBytes,
            bytesPerSecond: currentSpeedBps,
            resumedFromBytes: initialResumedFromBytes,
            source: active.source,
            ...(isFailedOver ? { failedOver: true } : {}),
            attempt: totalAttempt,
          });
        };
        emitProgress();

        for (;;) {
          if (streamError) throw streamError;
          const { done, value } = await reader.read();
          if (streamError) throw streamError;
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          resetStallTimer();
          if (totalBytes > 0 && writtenBytes + value.byteLength > totalBytes) {
            throw new HostError('UPDATE_DOWNLOAD_FAILED', { reason: 'SIZE_EXCEEDED' });
          }
          if (!fileStream.write(value)) {
            await new Promise<void>((resolve, reject) => {
              if (streamError) {
                reject(streamError);
                return;
              }
              const onDrain = () => {
                fileStream!.off('error', onErr);
                fileStream!.off('close', onClose);
                resolve();
              };
              const onErr = (err: Error) => {
                fileStream!.off('drain', onDrain);
                fileStream!.off('close', onClose);
                reject(err);
              };
              const onClose = () => {
                fileStream!.off('drain', onDrain);
                fileStream!.off('error', onErr);
                reject(streamError ?? new Error('Write stream closed unexpectedly'));
              };
              fileStream!.once('drain', onDrain);
              fileStream!.once('error', onErr);
              fileStream!.once('close', onClose);
            });
          }
          if (streamError) throw streamError;
          writtenBytes += value.byteLength;

          const ts = now();
          const dtMs = ts - lastSpeedAt;
          if (dtMs >= 250) {
            currentSpeedBps = Math.max(0, Math.round(((writtenBytes - lastSpeedBytes) * 1_000) / dtMs));
            lastSpeedAt = ts;
            lastSpeedBytes = writtenBytes;
            emitProgress();
          }
          if (ts - lastMetaFlushAt >= META_FLUSH_INTERVAL_MS) {
            currentMeta = { ...currentMeta, downloadedBytes: writtenBytes, updatedAt: ts };
            writeResumableUpdateMeta(metaPath, currentMeta);
            lastMetaFlushAt = ts;
          }
          const slowElapsed = ts - windowStartAt;
          if (
            lowSpeedBps > 0 &&
            slowReconnects < maxSlowReconnects &&
            slowElapsed >= lowSpeedWindowMs &&
            (totalBytes <= 0 || writtenBytes < totalBytes)
          ) {
            if ((writtenBytes - windowStartBytes) * 1_000 < lowSpeedBps * slowElapsed) {
              slowReconnects += 1;
              abortState.reason = 'slow';
              throw new Error('Download speed below threshold; reconnecting from breakpoint');
            }
            windowStartAt = ts;
            windowStartBytes = writtenBytes;
          }
        }

        await new Promise<void>((resolve, reject) => {
          if (streamError) {
            reject(streamError);
            return;
          }
          const onFinishErr = (err: Error) => reject(err);
          fileStream!.once('error', onFinishErr);
          fileStream!.end((err?: Error | null) => {
            fileStream!.off('error', onFinishErr);
            if (err || streamError) reject(err ?? streamError);
            else resolve();
          });
        });
        fileStream = undefined;

        const finalPartSize = readPartFileSize(partPath);
        currentMeta = { ...currentMeta, downloadedBytes: finalPartSize, updatedAt: now() };
        writeResumableUpdateMeta(metaPath, currentMeta);

        if (totalBytes > 0 && finalPartSize < totalBytes) {
          throw new Error(`Incomplete stream: received ${finalPartSize}/${totalBytes} bytes`);
        }
        if (totalBytes <= 0) totalBytes = finalPartSize;
        completed = true;
      } catch (rawErr) {
        const err = streamError ?? rawErr;
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        if (fileStream) {
          if (streamError || fileStream.destroyed || fileStream.writableEnded) {
            try {
              fileStream.destroy();
            } catch {
              // Ignore teardown errors on already errored stream.
            }
          } else {
            await new Promise<void>((resolve) => {
              const onErr = () => resolve();
              fileStream!.once('error', onErr);
              try {
                fileStream!.end(() => {
                  fileStream!.off('error', onErr);
                  resolve();
                });
              } catch {
                fileStream!.off('error', onErr);
                resolve();
              }
            });
          }
        }
        const diskFull =
          err instanceof Error &&
          'code' in err &&
          ['ENOSPC', 'EDQUOT'].includes(String((err as { code?: unknown }).code));
        if (diskFull) {
          markResumableUpdatePaused(options.cacheDir, options.target.fileName, 'disk_full', now());
          throw new HostError('UPDATE_DISK_FULL');
        }
        if (abortState.reason === 'outer' || options.signal?.aborted) {
          markResumableUpdatePaused(options.cacheDir, options.target.fileName, resolveOuterAbortPauseReason(), now());
          throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
        }

        const afterBytes = readPartFileSize(partPath);
        currentMeta = {
          ...currentMeta,
          downloadedBytes: afterBytes,
          pausedByUser: false,
          pausedReason: 'network',
          updatedAt: now(),
        };
        writeResumableUpdateMeta(metaPath, currentMeta);

        lastError = abortState.reason === 'stall' ? new HostError('UPDATE_DOWNLOAD_TIMEOUT') : err;
        options.onLog?.('warn', 'Resumable desktop update attempt interrupted; preserving breakpoint', {
          source: active.source,
          bytesPreserved: afterBytes,
          totalBytes,
          reason: err instanceof Error ? err.message : String(err),
        });

        if (err instanceof TransferHttpError && err.permanent) {
          break; // Immediately fail over to next source on permanent 4xx.
        }
        if (err instanceof HostError && err.code === 'UPDATE_DOWNLOAD_FAILED') {
          const reason = err.details?.reason;
          if (reason === 'SIZE_EXCEEDED' || reason === 'INVALID_CONTENT_RANGE') {
            rmSync(partPath, { force: true });
            currentMeta = { ...currentMeta, downloadedBytes: 0, etag: undefined, updatedAt: now() };
            writeResumableUpdateMeta(metaPath, currentMeta);
          }
        }

        if (afterBytes > beforeBytes) {
          stalledAttempts = 0; // Byte progress resets the retry budget.
        } else {
          stalledAttempts += 1;
        }
        if (stalledAttempts >= maxStalledPerSource) {
          break;
        }
        const backoffMs = Math.min(2_000 * 2 ** Math.max(0, stalledAttempts - 1), 16_000);
        await sleep(backoffMs, options.signal);
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
        options.signal?.removeEventListener('abort', onOuterAbort);
      }
    }

    if (!completed) {
      sourceIdx += 1;
      if (sourceIdx < orderedSources.length) {
        const nextSource = orderedSources[sourceIdx]!;
        const preservedBytes = readPartFileSize(partPath);
        currentMeta = {
          ...currentMeta,
          activeSource: nextSource.source,
          etag: undefined, // Never reuse previous origin's ETag across failover.
          downloadedBytes: preservedBytes,
          updatedAt: now(),
        };
        writeResumableUpdateMeta(metaPath, currentMeta);
        options.onLog?.('info', 'Failing over desktop update download while preserving partial bytes', {
          fromSource: active.source,
          toSource: nextSource.source,
          preservedBytes,
        });
      }
    }
  }

  if (!completed) {
    markResumableUpdatePaused(options.cacheDir, options.target.fileName, 'network', now());
    if (lastError instanceof HostError) throw lastError;
    throw new HostError('UPDATE_DOWNLOAD_FAILED', {
      summary: lastError instanceof Error ? lastError.message : String(lastError ?? 'Download interrupted'),
    });
  }

  // Mandatory full-artifact SHA-512 verification before promoting into pending cache.
  let actualSha512: string;
  try {
    actualSha512 = await computeFileSha512Base64(partPath, options.signal);
  } catch (error) {
    if (options.signal?.aborted) {
      markResumableUpdatePaused(options.cacheDir, options.target.fileName, resolveOuterAbortPauseReason(), now());
      throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
    }
    throw error;
  }
  if (actualSha512 !== options.target.expectedSha512) {
    rmSync(partPath, { force: true });
    rmSync(metaPath, { force: true });
    options.onLog?.('warn', 'Resumable desktop update failed SHA-512 verification; discarded partial artifact', {
      version: options.target.version,
    });
    throw new HostError('UPDATE_SIGNATURE_INVALID', { reason: 'SHA512_MISMATCH' });
  }

  const finalSize = readPartFileSize(partPath);
  const pendingFilePath = stageVerifiedUpdateIntoPendingCache(options.cacheDir, {
    sourcePath: partPath,
    fileName: options.target.fileName,
    sha512: actualSha512,
    isAdminRightsRequired: options.target.isAdminRightsRequired,
  });
  rmSync(metaPath, { force: true });

  const usedSource = orderedSources[Math.min(sourceIdx, orderedSources.length - 1)]!.source;
  const finalFailedOver = options.sources.length > 1 && usedSource !== primarySourceKind;
  options.onProgress?.({
    percent: 100,
    transferredBytes: finalSize,
    totalBytes: finalSize,
    bytesPerSecond: 0,
    resumedFromBytes: initialResumedFromBytes,
    source: usedSource,
    ...(finalFailedOver ? { failedOver: true } : {}),
    attempt: Math.max(1, totalAttempt),
  });

  return {
    stagedPath: partPath,
    pendingFilePath,
    totalBytes: finalSize,
    resumedFromBytes: initialResumedFromBytes,
    sourceUsed: usedSource,
    sha512: actualSha512,
  };
}
