import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HostError, type Data } from '../../../shared/host';
import type { DictationDownloadStage } from '../../../shared/dictation';
import type { RuntimeFetch } from '../../models/runtimes/download';
import { isAllowedDictationDownloadHost, type DictationRuntimeArchiveAsset } from './manifest';

const execFileAsync = promisify(execFile);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 8;
const MAX_LOG_BYTES = 512 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const MAX_TAR_ENTRIES = 2_000;

export type DictationLogEvent = {
  event: string;
  stage?: DictationDownloadStage;
  assetId?: string;
  fileName?: string;
  host?: string;
  status?: number;
  bytes?: number;
  durationMs?: number;
  errorCode?: string;
  detail?: string;
};

export function createDictationLogger(logPath: string) {
  return (entry: DictationLogEvent) => {
    try {
      mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
      if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
        truncateSync(logPath, 0);
      }
      appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Never fail downloads due to diagnostic logging I/O.
    }
  };
}

export async function sha256FileStream(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('end', () => resolve());
    stream.once('error', reject);
  });
  return hash.digest('hex');
}

export async function verifyExistingFile(
  filePath: string,
  expectedBytes: number,
  expectedSha256?: string,
): Promise<boolean> {
  if (!existsSync(filePath)) return false;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (expectedBytes > 0 && info.size !== expectedBytes) return false;
    if (expectedSha256 && expectedSha256.trim()) {
      const actual = await sha256FileStream(filePath);
      if (actual !== expectedSha256.trim().toLowerCase()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function ensureSufficientDiskSpace(
  directory: string,
  requiredBytes: number,
  stage: DictationDownloadStage,
): Promise<void> {
  if (requiredBytes <= 0) return;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const fsInfo = await statfs(directory);
    const available = fsInfo.bavail * fsInfo.bsize;
    if (available < requiredBytes) {
      throw new HostError('DICTATION_DISK_FULL', {
        stage,
        requiredMb: Math.ceil(requiredBytes / (1024 * 1024)),
        availableMb: Math.floor(available / (1024 * 1024)),
      });
    }
  } catch (err) {
    if (err instanceof HostError) throw err;
    // Ignore statfs failures on virtual filesystems in tests.
  }
}

function isDiskFullError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? String(error.code) : '';
  return code === 'ENOSPC' || code === 'EDQUOT';
}

function extractNetworkDetail(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const netMatch = /net::ERR_[A-Z0-9_]+/.exec(error.message);
  if (netMatch) return netMatch[0];
  for (const candidate of [error, error.cause]) {
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string' && candidate.code) {
      return candidate.code;
    }
  }
  return error.message.slice(0, 120) || 'network-error';
}

function validateDownloadUrl(rawUrl: string, allowCustomHosts: boolean): URL {
  const parsed = new URL(rawUrl);
  if (allowCustomHosts) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new HostError('DICTATION_DOWNLOAD_SOURCE');
    }
    return parsed;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    !isAllowedDictationDownloadHost(parsed.hostname)
  ) {
    throw new HostError('DICTATION_DOWNLOAD_SOURCE', { host: parsed.hostname });
  }
  return parsed;
}

async function fetchFollowingSafeRedirects(
  url: string,
  fetchRuntime: RuntimeFetch,
  signal: AbortSignal,
  allowCustomHosts: boolean,
): Promise<{ response: Response; finalHost: string }> {
  let current = validateDownloadUrl(url, allowCustomHosts);
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    const response = await fetchRuntime(current.href, {
      redirect: 'manual',
      credentials: 'omit',
      signal,
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalHost: current.hostname };
    }
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    if (!location) break;
    current = validateDownloadUrl(new URL(location, current).href, allowCustomHosts);
  }
  throw new HostError('DICTATION_DOWNLOAD_SOURCE', { host: current.hostname, detail: 'too-many-redirects' });
}

function createStallGuard(parentSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reset = (ms = timeoutMs) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('download-stalled'));
    }, ms);
    timer.unref?.();
  };

  const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error('aborted'));
  if (parentSignal?.aborted) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    reset,
    dispose: () => {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export type StreamDownloadOptions = {
  urls: readonly string[];
  destination: string;
  expectedBytes?: number;
  expectedSha256?: string;
  stage: DictationDownloadStage;
  assetId: string;
  fileName: string;
  fetchRuntime: RuntimeFetch;
  signal?: AbortSignal;
  allowCustomHosts?: boolean;
  connectTimeoutMs?: number;
  stallTimeoutMs?: number;
  maxAttemptsPerUrl?: number;
  log?: (entry: DictationLogEvent) => void;
  onProgress?: (receivedBytes: number, totalBytes: number, sourceHost: string) => void;
};

/**
 * Streams an asset to `<destination>.partial` with incremental SHA-256 verification,
 * per-chunk stall detection, HTTPS redirect host allowlisting, automatic retry, and
 * multi-mirror fallback before atomically renaming to `<destination>`.
 */
export async function streamDownloadFile(
  options: StreamDownloadOptions,
): Promise<{ sha256: string; bytes: number; sourceHost: string }> {
  const {
    urls,
    destination,
    expectedBytes = 0,
    expectedSha256,
    stage,
    assetId,
    fileName,
    fetchRuntime,
    signal,
    allowCustomHosts = false,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    maxAttemptsPerUrl = 2,
    log,
    onProgress,
  } = options;

  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const partialPath = `${destination}.partial`;
  let lastError: HostError | undefined;

  for (let urlIndex = 0; urlIndex < urls.length; urlIndex++) {
    const candidateUrl = urls[urlIndex]!;
    const sourceHost = (() => {
      try {
        return new URL(candidateUrl).hostname;
      } catch {
        return 'unknown';
      }
    })();

    for (let attempt = 1; attempt <= maxAttemptsPerUrl; attempt++) {
      if (signal?.aborted) {
        throw new HostError('DICTATION_DOWNLOAD_CANCELLED', { stage });
      }
      const startedAt = Date.now();
      const guard = createStallGuard(signal, connectTimeoutMs);
      guard.reset(connectTimeoutMs);
      log?.({ event: 'download_attempt', stage, assetId, fileName, host: sourceHost, detail: `attempt=${attempt}` });

      try {
        await rm(partialPath, { force: true }).catch(() => {});
        const { response } = await fetchFollowingSafeRedirects(
          candidateUrl,
          fetchRuntime,
          guard.signal,
          allowCustomHosts,
        );
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          const status = response.status;
          log?.({
            event: 'download_http_error',
            stage,
            assetId,
            fileName,
            host: sourceHost,
            status,
            durationMs: Date.now() - startedAt,
          });
          throw new HostError('DICTATION_DOWNLOAD_UNAVAILABLE', { stage, status, host: sourceHost });
        }

        const contentLengthHeader = response.headers.get('content-length');
        const declaredBytes =
          contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim()) ? Number(contentLengthHeader.trim()) : 0;
        if (expectedBytes > 0 && declaredBytes > 0 && declaredBytes !== expectedBytes) {
          await response.body.cancel().catch(() => {});
          throw new HostError('DICTATION_ASSET_CORRUPT', {
            stage,
            host: sourceHost,
            expectedBytes,
            actualBytes: declaredBytes,
          });
        }
        const totalBytes = expectedBytes > 0 ? expectedBytes : declaredBytes;
        const reader = response.body.getReader();
        const hash = createHash('sha256');
        let received = 0;

        onProgress?.(0, totalBytes, sourceHost);
        const handle = await open(partialPath, 'w', 0o600);
        try {
          for (;;) {
            guard.reset(stallTimeoutMs);
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            received += value.byteLength;
            if (expectedBytes > 0 && received > expectedBytes) {
              throw new HostError('DICTATION_ASSET_CORRUPT', {
                stage,
                host: sourceHost,
                expectedBytes,
                actualBytes: received,
              });
            }
            hash.update(value);
            await handle.writeFile(value);
            onProgress?.(received, totalBytes || received, sourceHost);
          }
        } finally {
          await handle.close().catch(() => {});
          await reader.cancel().catch(() => {});
        }

        if (expectedBytes > 0 && received !== expectedBytes) {
          throw new HostError('DICTATION_ASSET_CORRUPT', {
            stage,
            host: sourceHost,
            expectedBytes,
            actualBytes: received,
          });
        }
        const actualSha256 = hash.digest('hex');
        const normalizedExpectedSha = expectedSha256?.trim().toLowerCase() ?? '';
        if (!normalizedExpectedSha && !allowCustomHosts) {
          throw new HostError('DICTATION_ASSET_CORRUPT', {
            stage,
            host: sourceHost,
            detail: 'missing-expected-sha256',
          });
        }
        if (normalizedExpectedSha && actualSha256 !== normalizedExpectedSha) {
          throw new HostError('DICTATION_ASSET_CORRUPT', {
            stage,
            host: sourceHost,
            expected: normalizedExpectedSha,
            actual: actualSha256,
          });
        }

        await rename(partialPath, destination);
        log?.({
          event: 'download_done',
          stage,
          assetId,
          fileName,
          host: sourceHost,
          bytes: received,
          durationMs: Date.now() - startedAt,
        });
        return { sha256: actualSha256, bytes: received, sourceHost };
      } catch (error) {
        await rm(partialPath, { force: true }).catch(() => {});
        if (signal?.aborted) {
          throw new HostError('DICTATION_DOWNLOAD_CANCELLED', { stage });
        }
        if (isDiskFullError(error)) {
          throw new HostError('DICTATION_DISK_FULL', { stage });
        }

        let mapped: HostError;
        if (error instanceof HostError) {
          mapped = error;
        } else if (guard.wasTimedOut()) {
          mapped = new HostError('DICTATION_DOWNLOAD_TIMEOUT', { stage, host: sourceHost });
        } else {
          mapped = new HostError('DICTATION_DOWNLOAD_NETWORK', {
            stage,
            host: sourceHost,
            detail: extractNetworkDetail(error),
          });
        }

        lastError = mapped;
        log?.({
          event: 'download_error',
          stage,
          assetId,
          fileName,
          host: sourceHost,
          errorCode: mapped.code,
          detail: mapped.details ? JSON.stringify(mapped.details) : undefined,
          durationMs: Date.now() - startedAt,
        });

        // Do not retry non-transient 404/403 on the same URL — move to fallback mirror immediately.
        const status = typeof mapped.details?.status === 'number' ? mapped.details.status : undefined;
        if (mapped.code === 'DICTATION_DOWNLOAD_SOURCE' || status === 404 || status === 403) {
          break;
        }
        if (attempt < maxAttemptsPerUrl) {
          await delay(400 * attempt, undefined, { signal }).catch(() => {});
        }
      } finally {
        guard.dispose();
      }
    }

    if (urlIndex + 1 < urls.length) {
      log?.({
        event: 'download_fallback',
        stage,
        assetId,
        fileName,
        host: sourceHost,
        detail: `switching_to_mirror_${urlIndex + 1}`,
      });
    }
  }

  throw lastError ?? new HostError('DICTATION_DOWNLOAD_FAILED', { stage });
}

const MACOS_TAR_BIN = '/usr/bin/tar';
const MACOS_XATTR_BIN = '/usr/bin/xattr';

function resolveTarBinary(): string {
  if (existsSync(MACOS_TAR_BIN)) return MACOS_TAR_BIN;
  return 'tar';
}

/**
 * Inspects a `.tar.bz2` archive before extraction to block path traversal, symlinks/devices,
 * unexpected top-level directories, and zip-bomb entry counts, then unpacks safely into `destinationDir`.
 */
export async function extractVerifiedTarBz2(params: {
  archivePath: string;
  destinationDir: string;
  asset: Pick<DictationRuntimeArchiveAsset, 'rootPrefix' | 'entryFile' | 'requiredFiles' | 'expandedLimit'>;
  chmodEntry?: boolean;
  signal?: AbortSignal;
  log?: (entry: DictationLogEvent) => void;
}): Promise<{ rootDir: string; entryPath: string }> {
  const { archivePath, destinationDir, asset, signal, log } = params;
  const tarBin = resolveTarBinary();
  const startedAt = Date.now();

  let verboseListing = '';
  try {
    const res = await execFileAsync(tarBin, ['-tvjf', archivePath], {
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    verboseListing = res.stdout;
  } catch (error) {
    if (signal?.aborted) throw new HostError('DICTATION_DOWNLOAD_CANCELLED', { stage: 'extracting' });
    log?.({
      event: 'extract_list_failed',
      stage: 'extracting',
      errorCode: 'DICTATION_EXTRACT_FAILED',
      detail: extractNetworkDetail(error),
    });
    throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'archive-list-failed' });
  }

  const lines = verboseListing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > MAX_TAR_ENTRIES) {
    throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'archive-entry-limit' });
  }

  const seenPaths = new Set<string>();
  let totalBytes = 0;

  for (const line of lines) {
    const modeChar = line[0];
    // Allow only regular files ('-') and directories ('d'). Reject symlinks, hardlinks, FIFOs, devices.
    if (modeChar !== '-' && modeChar !== 'd') {
      throw new HostError('DICTATION_EXTRACT_FAILED', {
        stage: 'extracting',
        detail: `disallowed-entry-type:${modeChar}`,
      });
    }
    // Support both BSD tar (`mode links user group size mon day time path`) and GNU tar (`mode owner/group size YYYY-MM-DD HH:MM path`).
    const match =
      /^[-d]\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line) ??
      /^[-d]\S+\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(line);
    if (!match) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'unparseable-tar-listing' });
    }
    const entrySize = Number(match[1]);
    const rawPath = match[2]!.trim().replace(/^\.\//u, '').replace(/\/$/u, '');
    if (!rawPath || rawPath.startsWith('/') || rawPath.length > 480 || /[\u0000-\u001f\u007f\\]/u.test(rawPath)) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'invalid-entry-path' });
    }
    const segments = rawPath.split('/');
    if (segments.some((part) => !part || part === '.' || part === '..')) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'path-traversal' });
    }
    if (asset.rootPrefix && segments[0] !== asset.rootPrefix) {
      throw new HostError('DICTATION_EXTRACT_FAILED', {
        stage: 'extracting',
        detail: `unexpected-root:${segments[0]}`,
      });
    }
    totalBytes += Number.isFinite(entrySize) ? entrySize : 0;
    if (totalBytes > asset.expandedLimit) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'expanded-limit-exceeded' });
    }
    seenPaths.add(rawPath);
  }

  const expectedPrefix = asset.rootPrefix ? `${asset.rootPrefix}/` : '';
  for (const reqFile of asset.requiredFiles) {
    if (!seenPaths.has(`${expectedPrefix}${reqFile}`)) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: `missing:${reqFile}` });
    }
  }

  await mkdir(destinationDir, { recursive: true, mode: 0o700 });
  try {
    await execFileAsync(tarBin, ['-xjf', archivePath, '-C', destinationDir, '--no-same-owner'], {
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new HostError('DICTATION_DOWNLOAD_CANCELLED', { stage: 'extracting' });
    if (isDiskFullError(error)) throw new HostError('DICTATION_DISK_FULL', { stage: 'extracting' });
    log?.({
      event: 'extract_unpack_failed',
      stage: 'extracting',
      errorCode: 'DICTATION_EXTRACT_FAILED',
      detail: extractNetworkDetail(error),
    });
    throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'extracting', detail: 'tar-unpack-failed' });
  }

  const rootDir = asset.rootPrefix ? join(destinationDir, asset.rootPrefix) : destinationDir;
  const entryPath = join(rootDir, asset.entryFile);

  // Ensure executable and shared library permissions are intact regardless of archive umask.
  const binDir = join(rootDir, 'bin');
  if (existsSync(binDir)) {
    for (const file of await readdir(binDir)) {
      await chmod(join(binDir, file), 0o755).catch(() => {});
    }
  }
  const libDir = join(rootDir, 'lib');
  if (existsSync(libDir)) {
    for (const file of await readdir(libDir)) {
      await chmod(join(libDir, file), 0o755).catch(() => {});
    }
  }
  if (params.chmodEntry !== false) {
    await chmod(entryPath, 0o755).catch(() => {});
  }

  // Best-effort clear macOS quarantine flag on freshly extracted executables in packaged apps.
  if (process.platform === 'darwin' && existsSync(MACOS_XATTR_BIN)) {
    await execFileAsync(MACOS_XATTR_BIN, ['-dr', 'com.apple.quarantine', rootDir]).catch(() => {});
  }

  log?.({
    event: 'extract_done',
    stage: 'extracting',
    bytes: totalBytes,
    durationMs: Date.now() - startedAt,
  });

  return { rootDir, entryPath };
}

/**
 * Verifies that the extracted `sherpa-onnx-offline` binary launches cleanly and resolves its `@rpath` dylibs.
 */
export async function verifyRuntimeExecutable(
  runtimeBin: string,
  runtimeLibDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!existsSync(runtimeBin)) {
    throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'verifying', detail: 'binary-missing' });
  }
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DYLD_LIBRARY_PATH: runtimeLibDir
        ? [runtimeLibDir, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':')
        : process.env.DYLD_LIBRARY_PATH,
    };
    const res = await execFileAsync(runtimeBin, ['--help'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env,
      signal,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    if (!combined.includes('--tokens') && !combined.includes('--sense-voice-model')) {
      throw new HostError('DICTATION_EXTRACT_FAILED', { stage: 'verifying', detail: 'unexpected-help-output' });
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    // Some CLI tools print --help with exit code 1; accept if help text confirms dylib loading succeeded.
    const stdout = typeof (error as Data)?.stdout === 'string' ? String((error as Data).stdout) : '';
    const stderr = typeof (error as Data)?.stderr === 'string' ? String((error as Data).stderr) : '';
    const combined = `${stdout}\n${stderr}`;
    if (combined.includes('--tokens') || combined.includes('--sense-voice-model')) {
      return;
    }
    throw new HostError('DICTATION_EXTRACT_FAILED', {
      stage: 'verifying',
      detail: extractNetworkDetail(error),
    });
  }
}
