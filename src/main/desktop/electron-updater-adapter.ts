import { existsSync, rmSync, statSync } from 'node:fs';
import {
  compareSemver,
  validateCustomUpdateFeedUrl,
  type UpdateChannel,
  type UpdateSourceMode,
} from '../../shared/update-policy';
import { HostError } from '../../shared/host';
import {
  downloadResumableUpdateArtifact,
  inspectResumableUpdateArtifact,
  markResumableUpdatePaused,
  pruneStaleResumeStaging,
  type ResumablePauseReason,
  type ResumableUpdateSource,
  type ResumableUpdateSourceKind,
} from './resumable-update-downloader';
import { recordUpdateCacheBaseline, resolveElectronUpdaterCacheDir } from './update-cache-prewarm';
import {
  createReadonlyReleaseBackend,
  fetchAggregatedReleaseNotes,
  hasLocalDifferentialBaseline,
  isDesktopReleaseTagForChannel,
  normalizeReleaseNotes,
  resolveArtifactTotalSize,
  resolveResumableTransferFetch,
  resolveTargetArtifactFile,
} from './updater-artifact-helpers';
import { applyElectronUpdaterIdleTimeoutPatch } from './updater-idle-timeout-patch';

export { createReadonlyReleaseBackend, isDesktopReleaseTagForChannel };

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
  /** Initial byte offset when this transfer resumed from a persisted `.part` file. */
  resumedFromBytes?: number;
  /** Active transfer origin serving bytes for resumable downloads. */
  source?: ResumableUpdateSourceKind;
  /** True when transfer failed over from primary mirror to a backup origin. */
  failedOver?: boolean;
  /** Reason a download entered the `paused` state. */
  pausedReason?: ResumablePauseReason;
}

export interface UpdatePausedSnapshot {
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  pausedByUser: boolean;
  pausedReason?: ResumablePauseReason;
  source?: ResumableUpdateSourceKind;
}

export interface UpdateBackendCheckResult {
  available: boolean;
  downloaded?: boolean;
  release?: UpdateReleaseInfo;
  noReleaseReason?: string;
  pausedState?: UpdatePausedSnapshot;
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
  pauseDownload?(): UpdatePausedSnapshot | null;
  inspectPausedDownload?(): UpdatePausedSnapshot | null;
  cancelDownload?(invalidateCandidate?: boolean, clearPartial?: boolean): void;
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
      files?: Array<{ url?: string; size?: number; sha512?: string; isAdminRightsRequired?: boolean }>;
    };
    cancellationToken?: ElectronUpdaterCancellationToken;
  } | null>;
  downloadUpdate(cancellationToken?: ElectronUpdaterCancellationToken): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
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
    resumableStallTimeoutMs?: number;
    resumableSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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
  if (!options.loadUpdater) {
    applyElectronUpdaterIdleTimeoutPatch();
  }
  adapter.autoDownload = false;
  adapter.autoInstallOnAppQuit = false;
  adapter.allowDowngrade = false;

  const effectivePlatform = options.platform ?? process.platform;
  const effectiveArch = options.arch ?? process.arch;
  const runtimeEnv = options.env ?? process.env;
  const cacheDir = options.cacheDir ?? resolveElectronUpdaterCacheDir({ platform: effectivePlatform, env: runtimeEnv });
  const fetchImpl = options.fetchImpl ?? fetch;
  const transferFetch = resolveResumableTransferFetch(options.fetchImpl);
  let activeToken: ElectronUpdaterCancellationToken | undefined;
  let activeResumableAbort: AbortController | undefined;
  let activeProvider: 'mirror' | 'github' | 'custom' = 'github';
  let lastCheckedCurrentVersion = '0.0.0';
  let generation = 0;
  let artifactGeneration: number | undefined;
  let checkedChannel: UpdateChannel | undefined;
  let nativeOperation: Promise<unknown> | undefined;
  let lastArtifactSpec:
    | {
        version: string;
        channel: UpdateChannel;
        fileName: string;
        sha512: string;
        size?: number;
        isAdminRightsRequired?: boolean;
        sources: ResumableUpdateSource[];
      }
    | undefined;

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

  function inspectPausedDownload(): UpdatePausedSnapshot | null {
    const spec = lastArtifactSpec;
    if (!spec) return null;
    const inspected = inspectResumableUpdateArtifact(cacheDir, {
      version: spec.version,
      channel: spec.channel,
      fileName: spec.fileName,
      expectedSha512: spec.sha512,
      expectedSize: spec.size,
    });
    if (!inspected.exists) return null;
    return {
      transferredBytes: inspected.downloadedBytes,
      totalBytes: inspected.totalBytes,
      percent: inspected.percent,
      pausedByUser: inspected.pausedByUser,
      pausedReason: inspected.pausedReason,
      source: inspected.activeSource,
    };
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
      const targetFile = resolveTargetArtifactFile(outcome.updateInfo.files, effectivePlatform, effectiveArch);
      const totalSize = targetFile?.size;
      lastRelease = {
        version: nextVersion,
        releaseUrl,
        publishedAt: outcome.updateInfo.releaseDate,
        notes: aggregatedNotes ?? normalizeReleaseNotes(outcome.updateInfo.releaseNotes),
        ...(totalSize !== undefined ? { totalSize } : {}),
      };
      let pausedState: UpdatePausedSnapshot | undefined;
      if (targetFile?.sha512) {
        const sources: ResumableUpdateSource[] = [];
        if (config.sourceMode === 'custom' && config.customFeedUrl) {
          const validated = validateCustomUpdateFeedUrl(config.customFeedUrl, {
            allowLoopbackHttp: options.allowLoopbackHttp,
          });
          if (validated.ok) {
            sources.push({ source: 'custom', url: `${validated.url}/${encodeURIComponent(targetFile.fileName)}` });
          }
        } else {
          if (config.officialMirrorUrl) {
            const validated = validateCustomUpdateFeedUrl(config.officialMirrorUrl, {
              allowLoopbackHttp: options.allowLoopbackHttp,
            });
            if (validated.ok) {
              sources.push({ source: 'mirror', url: `${validated.url}/${encodeURIComponent(targetFile.fileName)}` });
            }
          }
          sources.push({
            source: 'github',
            url: `https://github.com/${owner}/${repo}/releases/download/v${encodeURIComponent(nextVersion)}/${encodeURIComponent(targetFile.fileName)}`,
          });
        }
        lastArtifactSpec = {
          version: nextVersion,
          channel: config.channel,
          fileName: targetFile.fileName,
          sha512: targetFile.sha512,
          ...(targetFile.size !== undefined ? { size: targetFile.size } : {}),
          ...(targetFile.isAdminRightsRequired ? { isAdminRightsRequired: true } : {}),
          sources,
        };
        pruneStaleResumeStaging(cacheDir, {
          keepFileName: targetFile.fileName,
          keepVersion: nextVersion,
          keepChannel: config.channel,
          keepSha512: targetFile.sha512,
        });
        const inspected = inspectResumableUpdateArtifact(cacheDir, {
          version: nextVersion,
          channel: config.channel,
          fileName: targetFile.fileName,
          expectedSha512: targetFile.sha512,
          expectedSize: targetFile.size,
        });
        if (inspected.exists) {
          pausedState = {
            transferredBytes: inspected.downloadedBytes,
            totalBytes: inspected.totalBytes,
            percent: inspected.percent,
            pausedByUser: inspected.pausedByUser,
            pausedReason: inspected.pausedReason,
            source: inspected.activeSource,
          };
        }
      } else {
        lastArtifactSpec = undefined;
      }
      return {
        available: true,
        downloaded: false,
        release: lastRelease,
        ...(pausedState ? { pausedState } : {}),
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
          return adapter!.downloadUpdate(activeToken?.cancelled ? undefined : activeToken);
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
      const runResumableAndHandoff = async (): Promise<unknown> => {
        const spec = lastArtifactSpec;
        if (!spec || spec.sources.length === 0) {
          throw new HostError('UPDATE_DOWNLOAD_FAILED');
        }
        const abort = new AbortController();
        activeResumableAbort = abort;
        try {
          await downloadResumableUpdateArtifact({
            cacheDir,
            target: {
              version: spec.version,
              channel: spec.channel,
              fileName: spec.fileName,
              expectedSha512: spec.sha512,
              expectedSize: spec.size,
              isAdminRightsRequired: spec.isAdminRightsRequired,
            },
            sources: spec.sources,
            userAgent: `TideHand/${lastCheckedCurrentVersion}`,
            signal: abort.signal,
            allowLoopbackHttp: options.allowLoopbackHttp,
            fetchImpl: transferFetch,
            ...(options.resumableStallTimeoutMs !== undefined
              ? { stallTimeoutMs: options.resumableStallTimeoutMs }
              : {}),
            ...(options.resumableSleep ? { sleep: options.resumableSleep } : {}),
            onProgress: (p) => {
              if (request !== generation) return;
              if (p.totalBytes > 0) lastTotalBytes = p.totalBytes;
              onProgress?.({
                percent: p.percent,
                transferredBytes: p.transferredBytes,
                totalBytes: p.totalBytes,
                bytesPerSecond: p.bytesPerSecond,
                resumedFromBytes: p.resumedFromBytes,
                source: p.source,
                ...(p.failedOver ? { failedOver: true } : {}),
                attempt: p.attempt,
              });
            },
          });
        } finally {
          if (activeResumableAbort === abort) activeResumableAbort = undefined;
        }
        if (request !== generation) throw new HostError('UPDATE_DOWNLOAD_CANCELLED');
        // Zero-network handoff: electron-updater validates the verified artifact in `pending/`
        // via `update-info.json`, updates the macOS baseline, and arms Squirrel.Mac / NSIS.
        return await runNative(() => {
          artifactGeneration = request;
          receiving = true;
          return adapter!.downloadUpdate(activeToken?.cancelled ? undefined : activeToken);
        }, request);
      };

      adapter!.on('download-progress', handleProgress);
      try {
        downloadedFilePath = undefined;
        downloadedFileSize = undefined;
        cachedArtifactStatus = 'unknown';
        repairedDownloadOnce = false;
        let files: unknown;
        const canUseResumable = Boolean(lastArtifactSpec?.sha512 && lastArtifactSpec.sources.length > 0);
        const existingPartial =
          canUseResumable && lastArtifactSpec
            ? inspectResumableUpdateArtifact(cacheDir, {
                version: lastArtifactSpec.version,
                channel: lastArtifactSpec.channel,
                fileName: lastArtifactSpec.fileName,
                expectedSha512: lastArtifactSpec.sha512,
                expectedSize: lastArtifactSpec.size,
              }).exists
            : false;
        const preferResumableDirect =
          canUseResumable &&
          (existingPartial || !hasLocalDifferentialBaseline(cacheDir, effectivePlatform, runtimeEnv));

        if (preferResumableDirect) {
          files = await runResumableAndHandoff();
        } else {
          try {
            files = await download();
          } catch (primaryErr) {
            const isCancelledErr =
              request !== generation ||
              Boolean(activeToken?.cancelled) ||
              (primaryErr instanceof Error &&
                (primaryErr.name === 'CancellationError' || primaryErr.message.toLowerCase().includes('cancelled')));
            if (!isCancelledErr && canUseResumable) {
              // Differential download interrupted/failed: switch cleanly to breakpoint-resumable full download.
              files = await runResumableAndHandoff();
            } else if (!isCancelledErr && activeProvider === 'mirror' && config.sourceMode === 'official') {
              // One-shot download failover from mirror to GitHub Releases when manifest lacked sha512 metadata.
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
              const fallbackSize = resolveArtifactTotalSize(
                recheck?.updateInfo?.files,
                effectivePlatform,
                effectiveArch,
              );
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

    inspectPausedDownload,

    pauseDownload() {
      if (activeResumableAbort) {
        activeResumableAbort.abort('user');
        activeResumableAbort = undefined;
      } else {
        try {
          activeToken?.cancel();
        } catch {
          // Ignore cancellation errors.
        }
        activeToken = undefined;
      }
      if (lastArtifactSpec) {
        markResumableUpdatePaused(cacheDir, lastArtifactSpec.fileName, 'user');
      }
      return inspectPausedDownload();
    },

    cancelDownload(invalidateCandidate = false, clearPartial = false) {
      generation++;
      if (activeResumableAbort) {
        activeResumableAbort.abort('timeout');
        activeResumableAbort = undefined;
      }
      if (invalidateCandidate || clearPartial) {
        if (lastArtifactSpec) {
          pruneStaleResumeStaging(cacheDir, {
            keepFileName: '__none__',
            keepVersion: '__none__',
          });
        }
      }
      if (invalidateCandidate) {
        checkedChannel = undefined;
        lastRelease = undefined;
        lastArtifactSpec = undefined;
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
