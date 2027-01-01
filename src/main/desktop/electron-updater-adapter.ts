import { existsSync, rmSync, statSync } from 'node:fs';
import {
  aggregateReleaseNotesSince,
  compareSemver,
  parseReleasesNotesDocument,
  validateCustomUpdateFeedUrl,
  type UpdateChannel,
  type UpdateSourceMode,
} from '../../shared/update-policy';
import { HostError } from '../../shared/host';
import { recordUpdateCacheBaseline, resolveElectronUpdaterCacheDir } from './update-cache-prewarm';

export interface UpdateReleaseInfo {
  version: string;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  totalSize?: number;
}

export interface UpdateDownloadProgress {
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  incremental?: boolean;
  /** Monotonic transfer attempt counter (increments on mirror -> GitHub failover). */
  attempt?: number;
}

export interface UpdateBackendCheckResult {
  available: boolean;
  downloaded?: boolean;
  release?: UpdateReleaseInfo;
  noReleaseReason?: string;
}

export interface UpdateBackendConfig {
  sourceMode: UpdateSourceMode;
  channel: UpdateChannel;
  customFeedUrl?: string;
  githubRepo: string;
  officialMirrorUrl?: string;
  locale?: string;
}

export interface UpdateQuitAndInstallOptions {
  relaunch?: boolean;
}

export interface UpdateBackend {
  readonly nativeInstallSupported: boolean;
  check(config: UpdateBackendConfig, currentVersion: string): Promise<UpdateBackendCheckResult>;
  download?(
    config: UpdateBackendConfig,
    onProgress?: (progress: UpdateDownloadProgress) => void,
  ): Promise<{ release?: UpdateReleaseInfo }>;
  cancelDownload?(invalidateCandidate?: boolean): void;
  prepareInstall?(): Promise<void>;
  quitAndInstall(options?: UpdateQuitAndInstallOptions): void | Promise<void>;
}

interface ElectronUpdaterCancellationToken {
  readonly cancelled: boolean;
  cancel(): void;
}

interface ElectronUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall?: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  channel: string | null;
  setFeedURL(options: Record<string, unknown>): void;
  checkForUpdates(): Promise<{
    isUpdateAvailable?: boolean;
    updateInfo?: {
      version?: string;
      releaseDate?: string;
      releaseNotes?: unknown;
      files?: Array<{ url?: string; size?: number }>;
    };
    cancellationToken?: ElectronUpdaterCancellationToken;
  } | null>;
  downloadUpdate(cancellationToken?: ElectronUpdaterCancellationToken): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

function normalizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.slice(0, 12_000);
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { note?: unknown }).note === 'string') {
          return (item as { note: string }).note;
        }
        return '';
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n\n').slice(0, 12_000) : undefined;
  }
  return undefined;
}

function resolveArtifactTotalSize(
  files: Array<{ url?: string; size?: number }> | undefined,
  platform: NodeJS.Platform,
  arch: string,
): number | undefined {
  if (!Array.isArray(files) || files.length === 0) return undefined;
  const preferredExt = platform === 'darwin' ? '.zip' : platform === 'win32' ? '.exe' : '.appimage';
  const normalizedArch = arch.toLowerCase();
  const matching = files.filter(
    (entry) => typeof entry?.url === 'string' && entry.url.toLowerCase().endsWith(preferredExt),
  );
  const archMatch = matching.find((entry) => entry.url!.toLowerCase().includes(normalizedArch));
  const picked = archMatch ?? matching[0] ?? files[0];
  return typeof picked?.size === 'number' && Number.isFinite(picked.size) && picked.size > 0 ? picked.size : undefined;
}

async function fetchAggregatedReleaseNotes(options: {
  mirrorUrl?: string;
  currentVersion: string;
  targetVersion: string;
  locale?: string;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<string | undefined> {
  if (!options.mirrorUrl || !options.fetchImpl) return undefined;
  const validated = validateCustomUpdateFeedUrl(options.mirrorUrl, {
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  if (!validated.ok) return undefined;
  try {
    const res = await options.fetchImpl(`${validated.url}/releases-notes.json`, {
      headers: { accept: 'application/json', 'user-agent': `TideHand/${options.currentVersion}` },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return undefined;
    const entries = parseReleasesNotesDocument(await res.json());
    if (entries.length === 0) return undefined;
    return aggregateReleaseNotesSince(entries, options.currentVersion, options.targetVersion, options.locale);
  } catch {
    return undefined;
  }
}

/**
 * Sanitizes inherited Linux AppImage mount environment variables (`APPDIR`, `OWD`, `ARGV0`)
 * prior to an in-place AppImage restart so the relaunched replacement binary mounts its own
 * squashfs root instead of inheriting the outgoing process's temporary `/tmp/.mount_*` paths.
 */
export function sanitizeLinuxAppImageRestartEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.APPIMAGE?.trim()) {
    delete env.APPIMAGE;
  }
  delete env.APPDIR;
  delete env.OWD;
  delete env.ARGV0;
}

/**
 * Checks whether the current OS installation supports native in-place auto-updates
 * under `electron-updater` (macOS ZIP/Squirrel.Mac, Windows NSIS, Linux AppImage).
 */
export function supportsNativeDesktopUpdater(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): boolean {
  if (execPath.startsWith('/nix/store/')) return false;
  if (platform === 'linux') return Boolean(env.APPIMAGE?.trim());
  return platform === 'darwin' || platform === 'win32';
}

/**
 * Clamps and normalizes download percentages so renderer progress bars never bounce backward
 * or exceed 0..100 across chunk retries.
 */
export function createMonotonicProgressNormalizer() {
  let highest = 0;
  return {
    reset() {
      highest = 0;
    },
    normalize(rawPercent: number): number {
      const clamped = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : highest;
      if (clamped > highest) highest = clamped;
      return Math.round(highest * 10) / 10;
    },
  };
}

/**
 * Extracts a short, sanitized error summary safe for main-process diagnostic logs.
 * Strips HTTP headers, cookies, HTML bodies, and URL query strings and caps length at 240 chars.
 */
export function sanitizeUpdateErrorSummary(error: unknown): string {
  if (error instanceof HostError && typeof error.details?.summary === 'string' && error.details.summary.trim()) {
    return error.details.summary.trim().slice(0, 240);
  }
  const raw = error instanceof Error ? error.message || error.name : String(error ?? '');
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
  const withoutHeaders = firstLine.replace(/\bheaders:.*$/iu, '').replace(/\bset-cookie:.*$/iu, '');
  const withoutQuery = withoutHeaders.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/giu, '$1');
  const collapsed = withoutQuery.replace(/\s+/gu, ' ').trim();
  return (collapsed || 'unknown_error').slice(0, 240);
}

/**
 * Classifies raw `electron-updater` / network errors into safe, stable codes
 * without leaking raw HTTP headers, CSP rules, HTML pages, or session cookies.
 */
export function classifyDesktopUpdateError(error: unknown): {
  code: string;
  treatAsNoRelease: boolean;
} {
  if (error instanceof HostError) {
    return { code: error.code, treatAsNoRelease: false };
  }
  const errorCode =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  const raw = error instanceof Error ? `${error.name} ${errorCode} ${error.message}` : String(error ?? '');
  const lower = raw.toLowerCase();

  // Public GitHub repos with zero releases return HTTP 200 with an empty Atom feed,
  // causing electron-updater's GitHubProvider to throw "No published versions on GitHub"
  // (ERR_UPDATER_NO_PUBLISHED_VERSIONS) without any HTTP 404 status.
  if (errorCode === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' || lower.includes('no published versions')) {
    return { code: 'UPDATE_NOT_PUBLISHED', treatAsNoRelease: true };
  }

  // Distinguish a published release missing its platform manifest (latest-mac.yml / latest.yml)
  // from a repository that has never published any releases yet, so incomplete releases surface
  // an actionable error with a manual release-page link instead of falsely reporting "up to date".
  if (
    errorCode === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    (/\b404\b/.test(raw) &&
      (lower.includes('latest-mac.yml') ||
        lower.includes('latest.yml') ||
        lower.includes('beta-mac.yml') ||
        lower.includes('beta.yml')))
  ) {
    return { code: 'UPDATE_MANIFEST_MISSING', treatAsNoRelease: false };
  }

  // Evaluate transport, timeout, signature, auth, rate-limit, and 5xx errors BEFORE
  // falling back to ERR_UPDATER_LATEST_VERSION_NOT_FOUND, because GitHubProvider.getLatestTagName()
  // wraps network/5xx/429 failures inside "Unable to find latest version on GitHub (...): <cause>".
  if (lower.includes('timeout') || lower.includes('etimedout') || lower.includes('aborted')) {
    return { code: 'UPDATE_CHECK_TIMEOUT', treatAsNoRelease: false };
  }
  if (
    lower.includes('signature') ||
    lower.includes('sha512') ||
    lower.includes('checksum') ||
    lower.includes('code sign')
  ) {
    return { code: 'UPDATE_SIGNATURE_INVALID', treatAsNoRelease: false };
  }
  if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('err_internet_disconnected') ||
    lower.includes('err_network') ||
    lower.includes('net::') ||
    lower.includes('fetch failed')
  ) {
    return { code: 'UPDATE_NETWORK_UNREACHABLE', treatAsNoRelease: false };
  }
  if (/\b(401|403)\b/.test(raw)) {
    return { code: 'UPDATE_AUTH_REQUIRED', treatAsNoRelease: false };
  }
  if (/\b429\b/.test(raw)) {
    return { code: 'UPDATE_RATE_LIMITED', treatAsNoRelease: false };
  }
  if (/\b5\d\d\b/.test(raw)) {
    return { code: 'UPDATE_SERVER_ERROR', treatAsNoRelease: false };
  }
  if (
    (/\b404\b/.test(raw) &&
      (lower.includes('releases.atom') ||
        lower.includes('/releases/') ||
        errorCode === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' ||
        lower.includes('unable to find latest version on github'))) ||
    (errorCode === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' && !/\b[45]\d\d\b/.test(raw))
  ) {
    return { code: 'UPDATE_NOT_PUBLISHED', treatAsNoRelease: true };
  }
  return { code: 'UPDATE_CHECK_FAILED', treatAsNoRelease: false };
}

function splitGithubRepo(githubRepo: string): { owner: string; repo: string } {
  const [owner = 'FiftySea-Labs', repo = 'tidehand'] = githubRepo.split('/', 2);
  return { owner, repo };
}

/**
 * Production desktop updater backend powered by `electron-updater`.
 *
 * Verified against `electron-updater@6.8.11` non-public behaviors:
 * - Explicitly sets `autoDownload = false` and `autoInstallOnAppQuit = false` so
 *   `UpdateService` owns download timing, active-run gating, and `host.shutdown()` handover.
 * - Captures and cancels the per-check `CancellationToken` when superseded or aborted.
 * - Configures feed provider per `sourceMode` (`official` -> GitHub Releases or R2 generic mirror;
 *   `custom` -> strict HTTPS generic feed; `disabled` -> zero network requests).
 */
export async function createElectronUpdaterBackend(
  options: {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    execPath?: string;
    cacheDir?: string;
    allowLoopbackHttp?: boolean;
    fetchImpl?: typeof fetch;
    onSilentInstallFallbackQuit?: () => void;
    silentInstallTimeoutMs?: number;
    loadUpdater?: () => Promise<ElectronUpdaterLike | null>;
  } = {},
): Promise<UpdateBackend | null> {
  if (!supportsNativeDesktopUpdater(options.platform, options.env, options.execPath)) {
    return null;
  }

  let adapter: ElectronUpdaterLike | null = null;
  if (options.loadUpdater) {
    adapter = await options.loadUpdater();
  } else {
    try {
      const mod = (await import('electron-updater')) as unknown as {
        autoUpdater?: ElectronUpdaterLike;
        default?: { autoUpdater?: ElectronUpdaterLike };
      };
      adapter = mod.autoUpdater ?? mod.default?.autoUpdater ?? null;
    } catch {
      adapter = null;
    }
  }
  if (!adapter) return null;

  // Enforce explicit orchestration: never auto-download or auto-install on quit behind our back.
  adapter.autoDownload = false;
  adapter.autoInstallOnAppQuit = false;
  adapter.allowDowngrade = false;

  const effectivePlatform = options.platform ?? process.platform;
  const effectiveArch = options.arch ?? process.arch;
  const runtimeEnv = options.env ?? process.env;
  const cacheDir = options.cacheDir ?? resolveElectronUpdaterCacheDir({ platform: effectivePlatform, env: runtimeEnv });
  const fetchImpl = options.fetchImpl ?? fetch;
  let activeToken: ElectronUpdaterCancellationToken | undefined;
  let activeProvider: 'mirror' | 'github' | 'custom' = 'github';
  let lastCheckedCurrentVersion = '0.0.0';
  let generation = 0;
  let artifactGeneration: number | undefined;
  let checkedChannel: UpdateChannel | undefined;
  let nativeOperation: Promise<unknown> | undefined;

  // Electron shares its check promise and emits progress without a request ID.
  // Let cancelled native work settle before configuring another channel.
  async function runNative<T>(operation: () => Promise<T>, request: number): Promise<T> {
    while (nativeOperation) {
      await nativeOperation.catch(() => undefined);
      if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
    }
    if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
    const pending = operation();
    nativeOperation = pending;
    try {
      const result = await pending;
      if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
      return result;
    } finally {
      nativeOperation = undefined;
    }
  }

  let lastRelease: UpdateReleaseInfo | undefined;
  let downloadedFilePath: string | undefined;
  let downloadedFileSize: number | undefined;
  let cachedArtifactStatus: 'unknown' | 'valid' | 'corrupted' = 'unknown';
  let repairedDownloadOnce = false;

  function recordDownloadedArtifact(rawPath: unknown): void {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const candidate = rawPath.trim();
    try {
      const info = statSync(candidate);
      if (info.isFile() && info.size > 0) {
        downloadedFilePath = candidate;
        downloadedFileSize = info.size;
        cachedArtifactStatus = 'valid';
      }
    } catch {
      // Ignore unstatable paths; integrity verification will handle missing files.
    }
  }

  function isCachedArtifactIntact(): boolean {
    if (effectivePlatform !== 'darwin') {
      return true;
    }
    if (cachedArtifactStatus === 'corrupted') {
      return false;
    }
    if (cachedArtifactStatus === 'unknown' || !downloadedFilePath || downloadedFileSize === undefined) {
      return true;
    }
    try {
      if (!existsSync(downloadedFilePath)) {
        cachedArtifactStatus = 'corrupted';
        return false;
      }
      const info = statSync(downloadedFilePath);
      const intact = info.isFile() && info.size === downloadedFileSize && info.size > 0;
      if (!intact) {
        cachedArtifactStatus = 'corrupted';
      }
      return intact;
    } catch {
      cachedArtifactStatus = 'corrupted';
      return false;
    }
  }

  async function repairCachedDownloadOnce(): Promise<void> {
    if (downloadedFilePath) {
      try {
        rmSync(downloadedFilePath, { force: true });
      } catch {
        // Best-effort removal of stale or truncated cached artifact.
      }
    }
    cachedArtifactStatus = 'corrupted';
    downloadedFilePath = undefined;
    downloadedFileSize = undefined;
    if (repairedDownloadOnce) {
      throw new HostError('UPDATE_DOWNLOAD_CORRUPTED', {
        reason: 'CACHED_UPDATE_ARTIFACT_MISSING_OR_TRUNCATED',
      });
    }
    repairedDownloadOnce = true;
    let files: unknown;
    try {
      artifactGeneration = generation;
      files = await adapter!.downloadUpdate(activeToken);
    } catch (error) {
      cachedArtifactStatus = 'corrupted';
      const classified = classifyDesktopUpdateError(error);
      throw new HostError(classified.code === 'UPDATE_CHECK_FAILED' ? 'UPDATE_DOWNLOAD_FAILED' : classified.code, {
        summary: sanitizeUpdateErrorSummary(error),
      });
    }
    if (!downloadedFilePath && Array.isArray(files) && typeof files[0] === 'string') {
      recordDownloadedArtifact(files[0]);
    }
    if (!downloadedFilePath || !isCachedArtifactIntact()) {
      cachedArtifactStatus = 'corrupted';
      throw new HostError('UPDATE_DOWNLOAD_CORRUPTED', {
        reason: 'CACHED_UPDATE_ARTIFACT_MISSING_OR_TRUNCATED',
      });
    }
  }

  adapter.on('update-downloaded', (raw: unknown) => {
    if (artifactGeneration !== generation || activeToken?.cancelled) return;
    if (raw && typeof raw === 'object' && 'downloadedFile' in raw) {
      recordDownloadedArtifact((raw as { downloadedFile?: unknown }).downloadedFile);
    }
  });

  function configureFeed(config: UpdateBackendConfig, forceGithub = false): 'mirror' | 'github' | 'custom' {
    const targetChannel = config.channel === 'beta' ? 'beta' : 'latest';
    adapter!.allowPrerelease = config.channel === 'beta';
    adapter!.channel = targetChannel;
    // Re-assert `allowDowngrade = false` after setting `channel`: `electron-updater@6.8.11`
    // unconditionally flips `allowDowngrade = true` inside its `channel` setter.
    adapter!.allowDowngrade = false;

    if (config.sourceMode === 'custom') {
      const validated = validateCustomUpdateFeedUrl(config.customFeedUrl ?? '', {
        allowLoopbackHttp: options.allowLoopbackHttp,
      });
      if (!validated.ok) {
        throw new HostError('UPDATE_INVALID_CUSTOM_URL', { reason: validated.code });
      }
      adapter!.setFeedURL({
        provider: 'generic',
        url: validated.url,
        channel: targetChannel,
      });
      return 'custom';
    }

    if (!forceGithub && config.officialMirrorUrl) {
      const validated = validateCustomUpdateFeedUrl(config.officialMirrorUrl, {
        allowLoopbackHttp: options.allowLoopbackHttp,
      });
      if (validated.ok) {
        adapter!.setFeedURL({
          provider: 'generic',
          url: validated.url,
          channel: targetChannel,
        });
        return 'mirror';
      }
    }

    const { owner, repo } = splitGithubRepo(config.githubRepo);
    adapter!.setFeedURL({
      provider: 'github',
      owner,
      repo,
      releaseType: config.channel === 'beta' ? 'prerelease' : 'release',
    });
    return 'github';
  }

  return {
    nativeInstallSupported: true,

    async check(config, currentVersion) {
      if (config.sourceMode === 'disabled') {
        return { available: false };
      }
      const request = generation;
      checkedChannel = undefined;
      lastRelease = undefined;
      let providerUsed = activeProvider;
      let outcome: Awaited<ReturnType<ElectronUpdaterLike['checkForUpdates']>>;
      try {
        outcome = await runNative(() => {
          providerUsed = configureFeed(config, false);
          return adapter!.checkForUpdates();
        }, request);
      } catch (error) {
        if (request !== generation) throw error;
        if (providerUsed === 'mirror') {
          // Automatic one-shot failover from R2 mirror to GitHub Releases.
          providerUsed = configureFeed(config, true);
          try {
            outcome = await runNative(() => adapter!.checkForUpdates(), request);
          } catch (fallbackError) {
            if (request !== generation) throw fallbackError;
            const classified = classifyDesktopUpdateError(fallbackError);
            if (classified.treatAsNoRelease) {
              activeToken = undefined;
              return { available: false, noReleaseReason: classified.code };
            }
            throw new HostError(classified.code, { summary: sanitizeUpdateErrorSummary(fallbackError) });
          }
        } else {
          const classified = classifyDesktopUpdateError(error);
          if (classified.treatAsNoRelease) {
            activeToken = undefined;
            return { available: false, noReleaseReason: classified.code };
          }
          throw new HostError(classified.code, { summary: sanitizeUpdateErrorSummary(error) });
        }
      }
      if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
      activeProvider = providerUsed;
      lastCheckedCurrentVersion = currentVersion;
      if (!outcome || outcome.isUpdateAvailable === false || !outcome.updateInfo?.version) {
        activeToken = undefined;
        return { available: false };
      }
      const nextVersion = outcome.updateInfo.version.trim().replace(/^v/i, '');
      if (
        !isDesktopReleaseTagForChannel(nextVersion, config.channel) ||
        compareSemver(nextVersion, currentVersion) <= 0
      ) {
        activeToken = undefined;
        return { available: false };
      }
      activeToken = outcome.cancellationToken;
      downloadedFilePath = undefined;
      downloadedFileSize = undefined;
      cachedArtifactStatus = 'unknown';
      repairedDownloadOnce = false;
      const { owner, repo } = splitGithubRepo(config.githubRepo);
      const releaseUrl =
        config.sourceMode === 'custom'
          ? config.customFeedUrl
          : `https://github.com/${owner}/${repo}/releases/tag/v${nextVersion}`;
      const aggregatedNotes = await fetchAggregatedReleaseNotes({
        mirrorUrl: config.sourceMode === 'official' ? config.officialMirrorUrl : config.customFeedUrl,
        currentVersion,
        targetVersion: nextVersion,
        locale: config.locale,
        fetchImpl,
        allowLoopbackHttp: options.allowLoopbackHttp,
      });
      if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
      checkedChannel = config.channel;
      const totalSize = resolveArtifactTotalSize(outcome.updateInfo.files, effectivePlatform, effectiveArch);
      lastRelease = {
        version: nextVersion,
        releaseUrl,
        publishedAt: outcome.updateInfo.releaseDate,
        notes: aggregatedNotes ?? normalizeReleaseNotes(outcome.updateInfo.releaseNotes),
        ...(totalSize !== undefined ? { totalSize } : {}),
      };
      return {
        available: true,
        downloaded: false,
        release: lastRelease,
      };
    },

    async download(config, onProgress) {
      if (config.sourceMode === 'disabled') {
        throw new HostError('UPDATE_DISABLED');
      }
      const request = generation;
      if (!lastRelease || checkedChannel !== config.channel) throw new HostError('UPDATE_NO_AVAILABLE_RELEASE');
      let receiving = false;
      const download = () =>
        runNative(() => {
          artifactGeneration = request;
          receiving = true;
          return adapter!.downloadUpdate(activeToken);
        }, request);
      let attempt = 1;
      let lastTotalBytes = lastRelease?.totalSize ?? 0;
      const normalizer = createMonotonicProgressNormalizer();
      const handleProgress = (raw: unknown) => {
        if (!receiving || request !== generation || !onProgress || !raw || typeof raw !== 'object') return;
        const info = raw as { percent?: number; transferred?: number; total?: number; bytesPerSecond?: number };
        const totalBytes = info.total ?? 0;
        if (totalBytes > 0) lastTotalBytes = totalBytes;
        const expectedFullSize = lastRelease?.totalSize;
        const incremental =
          expectedFullSize !== undefined &&
          totalBytes > 0 &&
          expectedFullSize > 0 &&
          totalBytes < expectedFullSize * 0.92;
        onProgress({
          percent: normalizer.normalize(info.percent ?? 0),
          transferredBytes: info.transferred ?? 0,
          totalBytes,
          bytesPerSecond: info.bytesPerSecond ?? 0,
          attempt,
          ...(incremental ? { incremental: true } : {}),
        });
      };
      adapter!.on('download-progress', handleProgress);
      try {
        downloadedFilePath = undefined;
        downloadedFileSize = undefined;
        cachedArtifactStatus = 'unknown';
        repairedDownloadOnce = false;
        let files: unknown;
        try {
          files = await download();
        } catch (primaryErr) {
          const isCancelledErr =
            request !== generation ||
            Boolean(activeToken?.cancelled) ||
            (primaryErr instanceof Error &&
              (primaryErr.name === 'CancellationError' || primaryErr.message.toLowerCase().includes('cancelled')));
          if (!isCancelledErr && activeProvider === 'mirror' && config.sourceMode === 'official') {
            // One-shot download failover from mirror to GitHub Releases.
            attempt += 1;
            normalizer.reset();
            onProgress?.({ percent: 0, transferredBytes: 0, totalBytes: 0, bytesPerSecond: 0, attempt });
            if (request !== generation) throw primaryErr;
            checkedChannel = undefined;
            activeProvider = configureFeed(config, true);
            const recheck = await runNative(() => adapter!.checkForUpdates(), request);
            const recheckVersion = recheck?.updateInfo?.version?.trim().replace(/^v/i, '') ?? '';
            if (
              recheck?.isUpdateAvailable === false ||
              !isDesktopReleaseTagForChannel(recheckVersion, config.channel) ||
              compareSemver(recheckVersion, lastCheckedCurrentVersion) <= 0
            ) {
              throw primaryErr;
            }
            if (request !== generation) {
              throw primaryErr;
            }
            const { owner, repo } = splitGithubRepo(config.githubRepo);
            const fallbackSize = resolveArtifactTotalSize(recheck?.updateInfo?.files, effectivePlatform, effectiveArch);
            lastRelease = {
              version: recheckVersion,
              releaseUrl: `https://github.com/${owner}/${repo}/releases/tag/v${recheckVersion}`,
              publishedAt: recheck?.updateInfo?.releaseDate ?? lastRelease?.publishedAt,
              notes: lastRelease?.notes ?? normalizeReleaseNotes(recheck?.updateInfo?.releaseNotes),
              ...(fallbackSize !== undefined ? { totalSize: fallbackSize } : {}),
            };
            lastTotalBytes = fallbackSize ?? 0;
            checkedChannel = config.channel;
            activeToken = recheck?.cancellationToken;
            files = await download();
          } else {
            throw primaryErr;
          }
        }
        if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
        if (!downloadedFilePath && Array.isArray(files) && typeof files[0] === 'string') {
          recordDownloadedArtifact(files[0]);
        }
        // Only macOS MacUpdater copies the downloaded archive into `cacheDir/update.zip`;
        // Windows NsisUpdater stages into `pending/` without overwriting `installer.exe`.
        if (effectivePlatform === 'darwin' && lastRelease?.version) {
          recordUpdateCacheBaseline(cacheDir, lastRelease.version, 'update.zip');
        }
        onProgress?.({
          percent: 100,
          transferredBytes: lastTotalBytes,
          totalBytes: lastTotalBytes,
          bytesPerSecond: 0,
          attempt,
        });
        return { release: lastRelease };
      } catch (error) {
        const classified = classifyDesktopUpdateError(error);
        throw new HostError(classified.code === 'UPDATE_CHECK_FAILED' ? 'UPDATE_DOWNLOAD_FAILED' : classified.code, {
          summary: sanitizeUpdateErrorSummary(error),
        });
      } finally {
        if (adapter!.off) adapter!.off('download-progress', handleProgress);
        else adapter!.removeListener?.('download-progress', handleProgress);
      }
    },

    cancelDownload(invalidateCandidate = false) {
      generation++;
      if (invalidateCandidate) {
        checkedChannel = undefined;
        lastRelease = undefined;
      }
      try {
        activeToken?.cancel();
      } catch {
        // Ignore cancellation errors.
      }
      activeToken = undefined;
    },

    async prepareInstall() {
      if (!isCachedArtifactIntact()) {
        await repairCachedDownloadOnce();
      }
    },

    quitAndInstall(installOptions?: UpdateQuitAndInstallOptions) {
      const relaunch = installOptions?.relaunch !== false;
      if (effectivePlatform === 'linux') {
        sanitizeLinuxAppImageRestartEnv(runtimeEnv);
      }
      const invokeInstall = () => {
        if (effectivePlatform === 'darwin') {
          adapter!.autoRunAppAfterInstall = relaunch;
          if (!relaunch && options.onSilentInstallFallbackQuit) {
            // Guard against Squirrel.Mac async verification/extract errors leaving a trayless zombie process.
            let settled = false;
            const fallbackQuit = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (adapter!.off) adapter!.off('error', onErr);
              else adapter!.removeListener?.('error', onErr);
              options.onSilentInstallFallbackQuit?.();
            };
            const onErr = () => fallbackQuit();
            const timer = setTimeout(fallbackQuit, options.silentInstallTimeoutMs ?? 15_000);
            timer.unref?.();
            adapter!.on('error', onErr);
          }
          adapter!.quitAndInstall(false, relaunch);
          return;
        }
        adapter!.quitAndInstall(!relaunch, relaunch);
      };
      if (!isCachedArtifactIntact()) {
        return repairCachedDownloadOnce().then(invokeInstall);
      }
      invokeInstall();
    },
  };
}

const DESKTOP_SEMVER_TAG_RE = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/;

/**
 * Matches desktop GitHub release tags accepted by `electron-updater@6.8.11` `GitHubProvider`:
 * skips non-desktop tags (such as `mobile-v*`) and, on the `beta` channel, accepts only
 * clean stable releases (`vX.Y.Z`) and `-beta.*` prereleases.
 */
export function isDesktopReleaseTagForChannel(tag: string, channel: UpdateChannel): boolean {
  const match = DESKTOP_SEMVER_TAG_RE.exec(tag.trim());
  if (!match) return false;
  const prerelease = match[2];
  if (!prerelease) return true;
  if (channel !== 'beta') return false;
  return prerelease.split('.')[0] === 'beta';
}

/**
 * Lightweight read-only release checker used in unpackaged development builds or unsupported
 * Linux package formats. Strictly respects `sourceMode === 'disabled'` (zero network calls)
 * and `sourceMode === 'custom'` (queries `<customFeedUrl>/policy.json`, never GitHub).
 */
export function createReadonlyReleaseBackend(
  options: { fetchImpl?: typeof fetch; allowLoopbackHttp?: boolean } = {},
): UpdateBackend {
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    nativeInstallSupported: false,

    async check(config, currentVersion) {
      if (config.sourceMode === 'disabled') {
        return { available: false };
      }

      if (config.sourceMode === 'custom') {
        const validated = validateCustomUpdateFeedUrl(config.customFeedUrl ?? '', {
          allowLoopbackHttp: options.allowLoopbackHttp,
        });
        if (!validated.ok) {
          throw new HostError('UPDATE_INVALID_CUSTOM_URL', { reason: validated.code });
        }
        const res = await fetchImpl(`${validated.url}/policy.json`, {
          headers: { accept: 'application/json', 'user-agent': `TideHand/${currentVersion}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404) return { available: false };
        if (!res.ok) throw new Error(`UPDATE_HTTP_${res.status}`);
        const data = (await res.json()) as {
          surfaces?: { desktop?: { latestVersion?: string; releaseUrl?: string; notes?: string } };
        };
        const latest = data.surfaces?.desktop?.latestVersion?.trim();
        if (!latest || compareSemver(latest, currentVersion) <= 0) return { available: false };
        return {
          available: true,
          downloaded: false,
          release: {
            version: latest.replace(/^v/i, ''),
            releaseUrl: data.surfaces?.desktop?.releaseUrl ?? validated.url,
            notes: data.surfaces?.desktop?.notes,
          },
        };
      }

      const endpoint =
        config.channel === 'beta'
          ? `https://api.github.com/repos/${config.githubRepo}/releases?per_page=10`
          : `https://api.github.com/repos/${config.githubRepo}/releases/latest`;
      const res = await fetchImpl(endpoint, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `TideHand/${currentVersion}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404) return { available: false };
      if (!res.ok) throw new Error(`UPDATE_HTTP_${res.status}`);
      const data = await res.json();
      const candidate = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>).find(
            (item) =>
              item &&
              item.draft !== true &&
              typeof item.tag_name === 'string' &&
              isDesktopReleaseTagForChannel(item.tag_name, config.channel),
          )
        : (data as Record<string, unknown>);
      const tag = typeof candidate?.tag_name === 'string' ? candidate.tag_name.trim() : '';
      if (!tag || !isDesktopReleaseTagForChannel(tag, config.channel) || compareSemver(tag, currentVersion) <= 0) {
        return { available: false };
      }
      const htmlUrl =
        typeof candidate?.html_url === 'string' && candidate.html_url.startsWith('https://')
          ? candidate.html_url
          : `https://github.com/${config.githubRepo}/releases`;
      return {
        available: true,
        downloaded: false,
        release: {
          version: tag.replace(/^v/i, ''),
          releaseUrl: htmlUrl,
          publishedAt: typeof candidate?.published_at === 'string' ? candidate.published_at : undefined,
          notes: typeof candidate?.body === 'string' ? candidate.body.slice(0, 2_000) : undefined,
        },
      };
    },

    quitAndInstall() {
      throw new HostError('UPDATE_INSTALL_UNAVAILABLE');
    },
  };
}
