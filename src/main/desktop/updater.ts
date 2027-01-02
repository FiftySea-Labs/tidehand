import type { RemoteHostUpdatePendingRestart } from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import {
  compareSemver,
  evaluatePolicyMinimumVersion,
  parseUpdatePolicyDocument,
  resolveUpdatePolicyBaseUrl,
  validateCustomUpdateFeedUrl,
  type ForcedUpdateEvaluation,
  type UpdateChannel,
  type UpdateSourceMode,
} from '../../shared/update-policy';
import {
  classifyDesktopUpdateError,
  createReadonlyReleaseBackend,
  sanitizeUpdateErrorSummary,
  type UpdateBackend,
  type UpdateBackendConfig,
  type UpdateDownloadProgress,
  type UpdateReleaseInfo,
} from './electron-updater-adapter';
import { DEFAULT_PREWARM_DELAY_MS } from './update-cache-prewarm';
import type { SucceededUpgradeInfo } from './update-install-guard';
import {
  evaluateUpdateReadiness,
  getIdleAutoInstallBlockReason,
  getIdleUpdateEligibilityBlocker,
  type UpdateBlockerReason,
  type UpdateSystemIdleState,
} from './update-readiness';
import { STORE_TABLES } from '../../shared/store-tables';

export type { UpdateChannel, UpdateSourceMode, UpdateReleaseInfo, UpdateDownloadProgress, UpdateBackend };

export type UpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'paused'
  | 'downloaded'
  | 'superseding'
  | 'installing'
  | 'error'
  | 'unsupported';

export interface UpdatePreferences {
  sourceMode: UpdateSourceMode;
  customFeedUrl?: string;
  autoCheck: boolean;
  autoDownload: boolean;
  autoInstallOnIdle: boolean;
  installOnQuit: boolean;
  channel: UpdateChannel;
}

export interface UpdateState {
  currentVersion: string;
  status: UpdateStatusKind;
  nativeSupported: boolean;
  preferences: UpdatePreferences;
  availableRelease?: UpdateReleaseInfo;
  downloadedRelease?: UpdateReleaseInfo;
  downloadProgress?: UpdateDownloadProgress;
  lastCheckedAt?: number;
  errorMessage?: string;
  errorCode?: string;
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  activeTerminalCount: number;
  browserTakeoverActive: boolean;
  blockerReasons: UpdateBlockerReason[];
  previousFailedVersion?: string | null;
  autoInstallSuppressed?: boolean;
  requiredUpdate?: ForcedUpdateEvaluation;
  skippedVersion?: string;
  succeededUpgrade?: SucceededUpgradeInfo;
  pendingRestart?: RemoteHostUpdatePendingRestart;
}

export interface UpdateServiceOptions {
  store: Store;
  currentVersion: string;
  isPackaged: boolean;
  getActiveRunCount: () => number;
  getActiveFileTransferCount?: () => number;
  getActiveRuntimeDownloadCount?: () => number;
  getActiveTerminalCount?: () => number;
  isBrowserTakeoverActive?: () => boolean;
  isRemoteInteractiveActive?: () => boolean;
  isMacApplicationsFolderOk?: () => boolean;
  getSystemIdle?: () => { state: UpdateSystemIdleState; idleSeconds: number };
  getLanguage?: () => string;
  beforeInstall?: (targetVersion: string, notes?: string) => Promise<void>;
  onInstallFailed?: () => void;
  moveToApplications?: () => boolean | Promise<boolean>;
  getPendingRestart?: () => RemoteHostUpdatePendingRestart | undefined;
  scheduleInstallWhenIdle?: (expectedVersion: string) => Promise<unknown>;
  cancelScheduledInstall?: () => Promise<unknown> | unknown;
  prewarmBaseline?: (signal: AbortSignal, channel: UpdateChannel) => Promise<unknown>;
  openExternalUrl: (url: string) => Promise<void>;
  backend?: UpdateBackend;
  githubRepo?: string;
  officialMirrorUrl?: string;
  policyBaseUrl?: string;
  allowLoopbackCustomUrl?: boolean;
  previousFailedVersion?: string | null;
  succeededUpgrade?: SucceededUpgradeInfo;
  autoInstallSuppressed?: boolean;
  initialCheckDelayMs?: number;
  prewarmDelayMs?: number;
  pollIntervalMs?: number;
  wakeRecheckThresholdMs?: number;
  checkTimeoutMs?: number;
  downloadTimeoutMs?: number;
  downloadStallTimeoutMs?: number;
  downloadMaxTimeoutMs?: number;
  onChange?: (progressOnly?: boolean) => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

type StoredUpdatePreferencesPayload = UpdatePreferences & {
  skippedVersion?: string;
  dismissedUpgradeVersion?: string;
};

type StoredUpdatePreferences = Item & StoredUpdatePreferencesPayload & { version: number };

const PREFS_RECORD_ID = 'desktop-updates';
const DEFAULT_GITHUB_REPO = 'FiftySea-Labs/tidehand';
const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 60 * 60 * 1_000;
const DEFAULT_WAKE_RECHECK_THRESHOLD_MS = 30 * 60 * 1_000;
const DEFAULT_CHECK_TIMEOUT_MS = 90_000;
const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_MAX_TIMEOUT_MS = 30 * 60 * 1_000;

const DEFAULT_PREFERENCES: UpdatePreferences = {
  sourceMode: 'official',
  autoCheck: true,
  autoDownload: true,
  autoInstallOnIdle: false,
  installOnQuit: true,
  channel: 'stable',
};

/** Semver comparator re-exported for backward compatibility with existing tests and callers. */
export function compareVersions(a: string, b: string): number {
  return compareSemver(a, b);
}

function withTimeout<T>(promise: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HostError(code)), ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function withStallTimeout<T>(
  run: (touch: () => void) => Promise<T>,
  stallMs: number,
  maxMs: number,
  code: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (maxTimer) clearTimeout(maxTimer);
      stallTimer = undefined;
      maxTimer = undefined;
    };

    const failTimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onTimeout?.();
      } catch {
        // Best-effort download cancellation on stall timeout.
      }
      reject(new HostError(code));
    };

    const armStall = () => {
      if (settled) return;
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(failTimeout, stallMs);
      stallTimer.unref?.();
    };

    armStall();
    maxTimer = setTimeout(failTimeout, Math.max(stallMs, maxMs));
    maxTimer.unref?.();

    run(armStall).then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Production desktop auto-update coordinator (P0/P1).
 *
 * Orchestrates:
 * - Source governance (`official` GitHub/R2 mirror, `custom` HTTPS generic feed, `disabled` zero-network);
 * - Single-flight background polling, wake rechecks, and `superseding` patch upgrades;
 * - Multi-dimensional active workload protection (runs, transfers, runtime downloads, `/Applications` check);
 * - Two-phase `beforeInstall()` handover prior to `quitAndInstall()` to avoid Squirrel.Mac ShipIt races;
 * - Opt-in unattended idle auto-relaunch and fail-open static `policy.json` minimum-version checks.
 */
export function createUpdateService(options: UpdateServiceOptions) {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const githubRepo = options.githubRepo ?? DEFAULT_GITHUB_REPO;
  const backend =
    options.backend ??
    createReadonlyReleaseBackend({
      fetchImpl,
      allowLoopbackHttp: options.allowLoopbackCustomUrl,
    });
  const initialCheckDelayMs = options.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS;
  const prewarmDelayMs = options.prewarmDelayMs ?? DEFAULT_PREWARM_DELAY_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const wakeRecheckThresholdMs = options.wakeRecheckThresholdMs ?? DEFAULT_WAKE_RECHECK_THRESHOLD_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const downloadStallTimeoutMs =
    options.downloadStallTimeoutMs ?? options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;
  const downloadMaxTimeoutMs = options.downloadMaxTimeoutMs ?? DEFAULT_DOWNLOAD_MAX_TIMEOUT_MS;

  let status: UpdateStatusKind = options.isPackaged || options.backend ? 'idle' : 'unsupported';
  let availableRelease: UpdateReleaseInfo | undefined;
  let downloadedRelease: UpdateReleaseInfo | undefined;
  let downloadProgress: UpdateDownloadProgress | undefined;
  let lastCheckedAt: number | undefined;
  let errorMessage: string | undefined;
  let errorCode: string | undefined;
  let requiredUpdate: ForcedUpdateEvaluation | undefined;
  let checkingPromise: Promise<UpdateState> | undefined;
  let downloadingPromise: Promise<UpdateState> | undefined;
  let pauseRequested = false;
  let installing = false;
  let disposed = false;
  let channelGeneration = 0;
  let nativeRevision = 0;
  let nativeBusy = false;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
  let prewarmAbort: AbortController | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastBusyAtMs: number | null = null;
  let lastResumeAtMs: number | null = null;
  const stateListeners = new Set<(state: UpdateState) => void>();

  function isUpdateBusy(state: UpdateStatusKind): boolean {
    return state === 'downloading' || state === 'superseding' || state === 'installing';
  }

  function abortPrewarm(): void {
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = undefined;
    }
    if (prewarmAbort) {
      prewarmAbort.abort();
      prewarmAbort = undefined;
    }
  }

  let progressTimer: ReturnType<typeof setTimeout> | undefined;

  function clearProgressTimer(): void {
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = undefined;
  }

  function notifyChange(progressOnly = false): void {
    clearProgressTimer();
    if (disposed) return;
    options.onChange?.(progressOnly);
    if (stateListeners.size === 0) return;
    const snap = getState();
    for (const listener of stateListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors from updater orchestration.
      }
    }
  }

  function readPreferences(): StoredUpdatePreferences {
    const stored = options.store.get<StoredUpdatePreferences>(STORE_TABLES.settings, PREFS_RECORD_ID);
    return {
      id: PREFS_RECORD_ID,
      version: stored?.version ?? 0,
      // Desktop updates always use the official source; normalize any legacy stored mode.
      sourceMode: 'official',
      autoCheck: typeof stored?.autoCheck === 'boolean' ? stored.autoCheck : DEFAULT_PREFERENCES.autoCheck,
      autoDownload: typeof stored?.autoDownload === 'boolean' ? stored.autoDownload : DEFAULT_PREFERENCES.autoDownload,
      autoInstallOnIdle:
        typeof stored?.autoInstallOnIdle === 'boolean'
          ? stored.autoInstallOnIdle
          : DEFAULT_PREFERENCES.autoInstallOnIdle,
      installOnQuit:
        typeof stored?.installOnQuit === 'boolean' ? stored.installOnQuit : DEFAULT_PREFERENCES.installOnQuit,
      channel: stored?.channel === 'beta' ? 'beta' : 'stable',
      ...(typeof stored?.skippedVersion === 'string' && stored.skippedVersion.trim()
        ? { skippedVersion: stored.skippedVersion.trim() }
        : {}),
      ...(typeof stored?.dismissedUpgradeVersion === 'string' && stored.dismissedUpgradeVersion.trim()
        ? { dismissedUpgradeVersion: stored.dismissedUpgradeVersion.trim() }
        : {}),
    };
  }

  function persistPreferences(next: StoredUpdatePreferencesPayload, currentVersionCounter: number): void {
    options.store.put<StoredUpdatePreferences>(STORE_TABLES.settings, {
      id: PREFS_RECORD_ID,
      version: currentVersionCounter + 1,
      ...next,
    });
  }

  function buildBackendConfig(prefs: UpdatePreferences): UpdateBackendConfig {
    let locale: string | undefined;
    try {
      locale = options.getLanguage?.();
    } catch {
      locale = undefined;
    }
    return {
      sourceMode: prefs.sourceMode,
      channel: prefs.channel,
      customFeedUrl: prefs.customFeedUrl,
      githubRepo,
      officialMirrorUrl: options.officialMirrorUrl,
      ...(locale ? { locale } : {}),
    };
  }

  function isVersionSkipped(prefs: StoredUpdatePreferencesPayload, version?: string): boolean {
    const skipped = prefs.skippedVersion?.trim();
    const target = version?.trim();
    return Boolean(skipped && target && compareSemver(target, skipped) <= 0);
  }

  function computeReadiness(unattended = false) {
    const safeCount = (fn?: () => number): number => {
      if (!fn) return 0;
      try {
        const value = fn();
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
      } catch {
        // Fail closed when workload counters are unreadable.
        return 1;
      }
    };
    const safeBool = (fn?: () => boolean, failClosedValue = true): boolean => {
      if (!fn) return false;
      try {
        return Boolean(fn());
      } catch {
        return failClosedValue;
      }
    };
    const readiness = evaluateUpdateReadiness({
      activeRunCount: safeCount(options.getActiveRunCount),
      activeFileTransferCount: safeCount(options.getActiveFileTransferCount),
      activeRuntimeDownloadCount: safeCount(options.getActiveRuntimeDownloadCount),
      activeTerminalCount: safeCount(options.getActiveTerminalCount),
      browserTakeoverActive: safeBool(options.isBrowserTakeoverActive, true),
      remoteInteractiveActive: safeBool(options.isRemoteInteractiveActive, false),
      updaterBusy: status === 'checking' || status === 'downloading' || status === 'superseding' || installing,
      isMacApplicationsFolderOk: options.isMacApplicationsFolderOk
        ? safeBool(options.isMacApplicationsFolderOk, false)
        : true,
      unattended,
    });
    if (
      readiness.activeRunCount > 0 ||
      readiness.activeFileTransferCount > 0 ||
      readiness.activeRuntimeDownloadCount > 0 ||
      readiness.activeTerminalCount > 0 ||
      readiness.browserTakeoverActive
    ) {
      lastBusyAtMs = now();
    }
    return readiness;
  }

  function getState(): UpdateState {
    const prefs = readPreferences();
    const readiness = computeReadiness(false);
    const activeSucceededUpgrade =
      options.succeededUpgrade && prefs.dismissedUpgradeVersion !== options.succeededUpgrade.targetVersion
        ? options.succeededUpgrade
        : undefined;
    const pendingRestart = options.getPendingRestart?.();
    return {
      currentVersion: options.currentVersion,
      status,
      nativeSupported: backend.nativeInstallSupported,
      preferences: {
        sourceMode: prefs.sourceMode,
        ...(prefs.customFeedUrl ? { customFeedUrl: prefs.customFeedUrl } : {}),
        autoCheck: prefs.autoCheck,
        autoDownload: prefs.autoDownload,
        autoInstallOnIdle: prefs.autoInstallOnIdle,
        installOnQuit: prefs.installOnQuit,
        channel: prefs.channel,
      },
      ...(availableRelease ? { availableRelease } : {}),
      ...(downloadedRelease ? { downloadedRelease } : {}),
      ...(downloadProgress ? { downloadProgress } : {}),
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(errorCode ? { errorCode } : {}),
      activeRunCount: readiness.activeRunCount,
      activeFileTransferCount: readiness.activeFileTransferCount,
      activeRuntimeDownloadCount: readiness.activeRuntimeDownloadCount,
      activeTerminalCount: readiness.activeTerminalCount,
      browserTakeoverActive: readiness.browserTakeoverActive,
      blockerReasons: readiness.reasons,
      ...(options.previousFailedVersion ? { previousFailedVersion: options.previousFailedVersion } : {}),
      ...(options.autoInstallSuppressed ? { autoInstallSuppressed: true } : {}),
      ...(requiredUpdate?.required ? { requiredUpdate } : {}),
      ...(prefs.skippedVersion ? { skippedVersion: prefs.skippedVersion } : {}),
      ...(activeSucceededUpgrade ? { succeededUpgrade: activeSucceededUpgrade } : {}),
      ...(pendingRestart ? { pendingRestart } : {}),
    };
  }

  async function refreshStaticPolicy(): Promise<void> {
    const base = resolveUpdatePolicyBaseUrl(options.policyBaseUrl, options.officialMirrorUrl, {
      allowLoopbackHttp: options.allowLoopbackCustomUrl,
    });
    if (!base) return;
    try {
      const validated = validateCustomUpdateFeedUrl(base, {
        allowLoopbackHttp: options.allowLoopbackCustomUrl,
      });
      if (!validated.ok) return;
      const res = await fetchImpl(`${validated.url}/policy.json`, {
        headers: { accept: 'application/json', 'user-agent': `TideHand/${options.currentVersion}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return;
      const doc = parseUpdatePolicyDocument(await res.json());
      if (!doc) return;
      const evaluation = evaluatePolicyMinimumVersion(options.currentVersion, doc.surfaces.desktop);
      requiredUpdate = evaluation.required ? evaluation : undefined;
    } catch {
      // Fail-open: never block users on transient policy fetch failures.
    }
  }

  async function downloadAvailableUpdate(isSuperseding = false): Promise<UpdateState> {
    if (downloadingPromise) return downloadingPromise;
    const prefs = readPreferences();
    if (!backend.download || !backend.nativeInstallSupported) {
      return getState();
    }

    abortPrewarm();
    const generation = channelGeneration;
    const previousDownloaded = downloadedRelease;
    const existingPaused = backend.inspectPausedDownload?.();
    pauseRequested = false;
    status = isSuperseding ? 'superseding' : 'downloading';
    downloadProgress = existingPaused
      ? {
          percent: existingPaused.percent,
          transferredBytes: existingPaused.transferredBytes,
          totalBytes: existingPaused.totalBytes,
          bytesPerSecond: 0,
          resumedFromBytes: existingPaused.transferredBytes,
          ...(existingPaused.source ? { source: existingPaused.source } : {}),
        }
      : { percent: 0, transferredBytes: 0, totalBytes: 0, bytesPerSecond: 0 };
    errorMessage = undefined;
    errorCode = undefined;
    notifyChange();

    let acceptProgress = true;
    downloadingPromise = (async () => {
      try {
        let lastAttempt = 1;
        let lastTransferred = -1;
        let lastPercent = -1;
        const result = await withStallTimeout(
          (touch) =>
            backend.download!(buildBackendConfig(prefs), (progress) => {
              if (disposed || generation !== channelGeneration || !acceptProgress) return;
              const retry = progress.attempt !== undefined && progress.attempt !== lastAttempt;
              if (retry) {
                lastAttempt = progress.attempt ?? lastAttempt;
                lastTransferred = -1;
                lastPercent = -1;
                touch();
              }
              if (progress.transferredBytes > lastTransferred || progress.percent > lastPercent) {
                lastTransferred = Math.max(lastTransferred, progress.transferredBytes);
                lastPercent = Math.max(lastPercent, progress.percent);
                touch();
              }
              downloadProgress = progress;
              if (retry) {
                notifyChange(true);
              } else if (!progressTimer) {
                progressTimer = setTimeout(() => notifyChange(true), 250);
                progressTimer.unref?.();
              }
            }),
          downloadStallTimeoutMs,
          downloadMaxTimeoutMs,
          'UPDATE_DOWNLOAD_TIMEOUT',
          () => {
            if (generation === channelGeneration) backend.cancelDownload?.();
          },
        );
        if (generation !== channelGeneration) return getState();
        const completed = result.release ?? availableRelease;
        downloadedRelease = completed;
        availableRelease = completed;
        downloadProgress = undefined;
        status = 'downloaded';
      } catch (error) {
        if (generation !== channelGeneration) return getState();
        const classified = classifyDesktopUpdateError(error);
        const resolvedCode = classified.code === 'UPDATE_CHECK_FAILED' ? 'UPDATE_DOWNLOAD_FAILED' : classified.code;
        const pausedSnap = backend.inspectPausedDownload?.();
        if (isSuperseding && previousDownloaded) {
          // Preserve previously verified downloaded patch if the newer patch download fails.
          downloadProgress = undefined;
          downloadedRelease = previousDownloaded;
          availableRelease = previousDownloaded;
          status = 'downloaded';
        } else if (pauseRequested || (resolvedCode === 'UPDATE_DOWNLOAD_CANCELLED' && pausedSnap)) {
          const fallbackBytes = downloadProgress?.transferredBytes ?? 0;
          const fallbackTotal = downloadProgress?.totalBytes ?? availableRelease?.totalSize ?? 0;
          const fallbackPct = downloadProgress?.percent ?? 0;
          status = 'paused';
          errorCode = undefined;
          errorMessage = undefined;
          downloadProgress = {
            percent: pausedSnap?.percent ?? fallbackPct,
            transferredBytes: pausedSnap?.transferredBytes ?? fallbackBytes,
            totalBytes: pausedSnap?.totalBytes ?? fallbackTotal,
            bytesPerSecond: 0,
            resumedFromBytes: pausedSnap?.transferredBytes ?? fallbackBytes,
            ...(pausedSnap?.source ? { source: pausedSnap.source } : {}),
            pausedReason: 'user',
          };
        } else if (
          pausedSnap &&
          pausedSnap.transferredBytes > 0 &&
          resolvedCode !== 'UPDATE_SIGNATURE_INVALID' &&
          resolvedCode !== 'UPDATE_DOWNLOAD_CORRUPTED'
        ) {
          const pausedReason = resolvedCode === 'UPDATE_DISK_FULL' ? 'disk_full' : 'network';
          status = 'paused';
          errorCode = resolvedCode;
          errorMessage = resolvedCode;
          downloadProgress = {
            percent: pausedSnap.percent,
            transferredBytes: pausedSnap.transferredBytes,
            totalBytes: pausedSnap.totalBytes,
            bytesPerSecond: 0,
            resumedFromBytes: pausedSnap.transferredBytes,
            ...(pausedSnap.source ? { source: pausedSnap.source } : {}),
            pausedReason,
          };
          options.onLog?.('warn', 'Desktop update download interrupted; breakpoint preserved for resume', {
            errorCode: resolvedCode,
            pausedReason,
            transferredBytes: pausedSnap.transferredBytes,
            totalBytes: pausedSnap.totalBytes,
            channel: prefs.channel,
          });
        } else {
          downloadProgress = undefined;
          status = 'error';
          errorCode = resolvedCode;
          errorMessage = errorCode;
          options.onLog?.('warn', 'Desktop update download failed', {
            errorCode,
            summary: sanitizeUpdateErrorSummary(error),
            channel: prefs.channel,
            currentVersion: options.currentVersion,
          });
        }
      } finally {
        acceptProgress = false;
        pauseRequested = false;
        if (generation === channelGeneration) {
          downloadingPromise = undefined;
          notifyChange();
        }
      }
      return getState();
    })();

    return downloadingPromise;
  }

  async function checkForUpdates(): Promise<UpdateState> {
    if (nativeBusy) return downloadingPromise ?? getState();
    if (checkingPromise) return checkingPromise;
    if (downloadingPromise) return downloadingPromise;
    const generation = channelGeneration;
    const revision = nativeRevision;
    const prefs = readPreferences();

    const hadDownloaded = status === 'downloaded' && Boolean(downloadedRelease);
    if (!hadDownloaded) {
      status = 'checking';
      errorMessage = undefined;
      errorCode = undefined;
      notifyChange();
    }

    checkingPromise = (async () => {
      try {
        const result = await withTimeout(
          backend.check(buildBackendConfig(prefs), options.currentVersion),
          checkTimeoutMs,
          'UPDATE_CHECK_TIMEOUT',
        );
        if (generation !== channelGeneration || revision !== nativeRevision) return getState();
        lastCheckedAt = now();
        void refreshStaticPolicy();

        if (!result.available || !result.release) {
          if (result.noReleaseReason) {
            options.onLog?.('info', 'Desktop update check found no published release yet', {
              code: result.noReleaseReason,
              channel: prefs.channel,
              currentVersion: options.currentVersion,
            });
          }
          if (!hadDownloaded) {
            availableRelease = undefined;
            status = 'up_to_date';
          }
        } else if (hadDownloaded && downloadedRelease) {
          if (compareSemver(result.release.version, downloadedRelease.version) > 0) {
            availableRelease = result.release;
            if (result.downloaded) {
              downloadedRelease = result.release;
              status = 'downloaded';
            } else if (prefs.autoDownload && backend.download && backend.nativeInstallSupported) {
              checkingPromise = undefined;
              notifyChange();
              return await downloadAvailableUpdate(true);
            }
          }
        } else {
          availableRelease = result.release;
          if (result.downloaded) {
            downloadedRelease = result.release;
            status = 'downloaded';
          } else if (
            result.pausedState &&
            (result.pausedState.pausedByUser || result.pausedState.pausedReason === 'disk_full' || !prefs.autoDownload)
          ) {
            downloadProgress = {
              percent: result.pausedState.percent,
              transferredBytes: result.pausedState.transferredBytes,
              totalBytes: result.pausedState.totalBytes,
              bytesPerSecond: 0,
              resumedFromBytes: result.pausedState.transferredBytes,
              ...(result.pausedState.source ? { source: result.pausedState.source } : {}),
              pausedReason: result.pausedState.pausedReason ?? (result.pausedState.pausedByUser ? 'user' : 'network'),
            };
            status = 'paused';
          } else if (prefs.autoDownload && backend.download && backend.nativeInstallSupported) {
            checkingPromise = undefined;
            notifyChange();
            return await downloadAvailableUpdate(false);
          } else {
            status = 'available';
          }
        }
      } catch (error) {
        if (generation !== channelGeneration || revision !== nativeRevision) return getState();
        lastCheckedAt = now();
        const classified = classifyDesktopUpdateError(error);
        if (classified.treatAsNoRelease) {
          options.onLog?.('info', 'Desktop update check found no published release yet', {
            code: classified.code,
            channel: prefs.channel,
            currentVersion: options.currentVersion,
          });
          if (!hadDownloaded) {
            availableRelease = undefined;
            status = 'up_to_date';
            errorCode = undefined;
            errorMessage = undefined;
          }
        } else if (!hadDownloaded) {
          status = 'error';
          errorCode = classified.code;
          errorMessage = classified.code;
          options.onLog?.('warn', 'Desktop update check failed', {
            errorCode: classified.code,
            summary: sanitizeUpdateErrorSummary(error),
            channel: prefs.channel,
            currentVersion: options.currentVersion,
          });
        }
      } finally {
        if (generation === channelGeneration) {
          checkingPromise = undefined;
          notifyChange();
        }
      }
      return getState();
    })();

    return checkingPromise;
  }

  async function installAndRestart(input: Data = {}): Promise<{
    started: boolean;
    blocked?: boolean;
    activeRunCount?: number;
    reasons?: UpdateBlockerReason[];
    reason?: string;
  }> {
    const force = input.force === true;
    const unattended = input.unattended === true;
    const relaunch = input.relaunch !== false;
    const readiness = computeReadiness(unattended);

    if (readiness.reasons.includes('move_to_applications_required')) {
      return {
        started: false,
        blocked: true,
        activeRunCount: readiness.activeRunCount,
        reasons: readiness.reasons,
        reason: 'UPDATE_MOVE_TO_APPLICATIONS_REQUIRED',
      };
    }

    if (!readiness.safeToRestart && !force) {
      return {
        started: false,
        blocked: true,
        activeRunCount: readiness.activeRunCount,
        reasons: readiness.reasons,
        reason: readiness.activeRunCount > 0 ? 'UPDATE_BLOCKED_ACTIVE_RUNS' : 'UPDATE_BLOCKED_BUSY',
      };
    }

    if (!backend.nativeInstallSupported || status !== 'downloaded') {
      throw new HostError('UPDATE_INSTALL_UNAVAILABLE');
    }
    if (installing) {
      return { started: true };
    }

    abortPrewarm();
    installing = true;
    status = 'installing';
    notifyChange();
    const targetVersion = downloadedRelease?.version ?? availableRelease?.version ?? 'latest';
    const targetNotes = downloadedRelease?.notes ?? availableRelease?.notes;
    try {
      await backend.prepareInstall?.();
      await options.beforeInstall?.(targetVersion, targetNotes);
      await backend.quitAndInstall({ relaunch });
      return { started: true };
    } catch (error) {
      installing = false;
      options.onInstallFailed?.();
      status = 'error';
      errorCode = error instanceof HostError ? error.code : 'UPDATE_INSTALL_FAILED';
      errorMessage = error instanceof Error ? error.message : 'UPDATE_INSTALL_FAILED';
      notifyChange();
      throw error;
    }
  }

  function canInstallOnQuit(): boolean {
    if (disposed || installing) return false;
    if (!backend.nativeInstallSupported || status !== 'downloaded') return false;
    if (options.autoInstallSuppressed) return false;
    if (options.getPendingRestart?.()?.phase === 'restarting') return false;
    const prefs = readPreferences();
    if (!prefs.installOnQuit) return false;
    if (isVersionSkipped(prefs, downloadedRelease?.version ?? availableRelease?.version)) return false;
    return computeReadiness(false).safeToRestart;
  }

  async function installOnQuit(): Promise<{ started: boolean }> {
    if (!canInstallOnQuit()) return { started: false };
    const result = await installAndRestart({ force: false, unattended: false, relaunch: false });
    return { started: result.started };
  }

  async function maybeInstallOnIdle(): Promise<{ triggered: boolean; blockReason: string | null }> {
    const prefs = readPreferences();
    if (status === 'downloaded' && isVersionSkipped(prefs, downloadedRelease?.version ?? availableRelease?.version)) {
      return { triggered: false, blockReason: 'version_skipped' };
    }
    const eligibility = {
      enabled: prefs.autoInstallOnIdle,
      status,
      isInstalling: installing,
      suppressedByFailure: Boolean(options.autoInstallSuppressed),
    };
    const blocker = getIdleUpdateEligibilityBlocker(eligibility);
    if (blocker) return { triggered: false, blockReason: blocker };
    const idle = options.getSystemIdle?.() ?? { state: 'unknown' as UpdateSystemIdleState, idleSeconds: 0 };
    const readiness = computeReadiness(true);
    const blockReason = getIdleAutoInstallBlockReason({
      ...eligibility,
      readiness,
      idleState: idle.state,
      idleTimeSeconds: idle.idleSeconds,
      nowMs: now(),
      lastBusyAtMs,
      lastResumeAtMs,
    });
    if (blockReason !== null) {
      return { triggered: false, blockReason };
    }
    const res = await installAndRestart({ unattended: true });
    return { triggered: res.started, blockReason: res.started ? null : (res.reason ?? 'blocked') };
  }

  function startBackgroundPolling(): void {
    if (disposed || (!options.isPackaged && !options.backend)) return;
    if (initialTimer || pollTimer) return;
    initialTimer = setTimeout(() => {
      initialTimer = undefined;
      if (disposed) return;
      const prefs = readPreferences();
      if (prefs.sourceMode !== 'disabled' && prefs.autoCheck) {
        void checkForUpdates();
      }
    }, initialCheckDelayMs);
    initialTimer.unref?.();

    if (options.prewarmBaseline && !prewarmTimer) {
      prewarmTimer = setTimeout(() => {
        prewarmTimer = undefined;
        if (disposed || downloadingPromise || installing || nativeBusy) return;
        const prefs = readPreferences();
        if (prefs.sourceMode === 'disabled' || !prefs.autoDownload) return;
        const controller = new AbortController();
        prewarmAbort = controller;
        void options.prewarmBaseline?.(controller.signal, prefs.channel).catch((error) => {
          options.onLog?.('warn', 'Desktop update baseline pre-warm skipped', {
            summary: sanitizeUpdateErrorSummary(error),
          });
        });
      }, prewarmDelayMs);
      prewarmTimer.unref?.();
    }

    pollTimer = setInterval(() => {
      if (disposed) return;
      const prefs = readPreferences();
      if (prefs.sourceMode !== 'disabled' && prefs.autoCheck) {
        void checkForUpdates();
      }
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  function onSystemResume(): void {
    lastResumeAtMs = now();
    if (disposed || (!options.isPackaged && !options.backend)) return;
    const prefs = readPreferences();
    if (
      status === 'paused' &&
      downloadProgress?.pausedReason === 'network' &&
      prefs.autoDownload &&
      availableRelease &&
      backend.download &&
      backend.nativeInstallSupported
    ) {
      void downloadAvailableUpdate(false);
      return;
    }
    if (!prefs.autoCheck) return;
    if (!lastCheckedAt || now() - lastCheckedAt >= wakeRecheckThresholdMs) {
      void checkForUpdates();
    }
  }

  function pauseDownload(): UpdateState {
    if (status !== 'downloading' && status !== 'superseding') {
      return getState();
    }
    pauseRequested = true;
    const pausedSnap = backend.pauseDownload?.() ?? null;
    if (!downloadingPromise) {
      const bytes = pausedSnap?.transferredBytes ?? downloadProgress?.transferredBytes ?? 0;
      const total = pausedSnap?.totalBytes ?? downloadProgress?.totalBytes ?? availableRelease?.totalSize ?? 0;
      status = 'paused';
      downloadProgress = {
        percent: pausedSnap?.percent ?? downloadProgress?.percent ?? 0,
        transferredBytes: bytes,
        totalBytes: total,
        bytesPerSecond: 0,
        resumedFromBytes: bytes,
        ...(pausedSnap?.source ? { source: pausedSnap.source } : {}),
        pausedReason: 'user',
      };
      notifyChange();
    }
    return getState();
  }

  async function cancelDownload(): Promise<UpdateState> {
    pauseRequested = false;
    backend.cancelDownload?.(false, true);
    downloadingPromise = undefined;
    downloadProgress = undefined;
    errorCode = undefined;
    errorMessage = undefined;
    status = downloadedRelease ? 'downloaded' : availableRelease ? 'available' : 'idle';
    notifyChange();
    return getState();
  }

  function dispose(): void {
    disposed = true;
    channelGeneration++;
    clearProgressTimer();
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearInterval(pollTimer);
    initialTimer = undefined;
    pollTimer = undefined;
    abortPrewarm();
    backend.cancelDownload?.();
  }

  const handlers: Handlers = {
    'updates.getState': () => getState(),
    'updates.setPreferences': (input) => {
      const current = readPreferences();
      const nextAutoCheck = typeof input.autoCheck === 'boolean' ? input.autoCheck : current.autoCheck;
      const nextAutoDownload = typeof input.autoDownload === 'boolean' ? input.autoDownload : current.autoDownload;
      const nextAutoInstallOnIdle =
        typeof input.autoInstallOnIdle === 'boolean' ? input.autoInstallOnIdle : current.autoInstallOnIdle;
      const nextInstallOnQuit = typeof input.installOnQuit === 'boolean' ? input.installOnQuit : current.installOnQuit;
      const nextChannel: UpdateChannel =
        input.channel === 'beta' || input.channel === 'stable' ? input.channel : current.channel;

      if (nextChannel !== current.channel && (installing || options.getPendingRestart?.()?.phase === 'restarting')) {
        throw new HostError('UPDATE_ALREADY_RESTARTING');
      }
      persistPreferences(
        {
          // Always pin to official source (legacy sourceMode/customFeedUrl fields are ignored).
          sourceMode: 'official',
          autoCheck: nextAutoCheck,
          autoDownload: nextAutoDownload,
          autoInstallOnIdle: nextAutoInstallOnIdle,
          installOnQuit: nextInstallOnQuit,
          channel: nextChannel,
          ...(current.skippedVersion ? { skippedVersion: current.skippedVersion } : {}),
          ...(current.dismissedUpgradeVersion ? { dismissedUpgradeVersion: current.dismissedUpgradeVersion } : {}),
        },
        current.version,
      );

      if (nextChannel !== current.channel) {
        // Invalidate callbacks before cancellation, which may synchronously emit progress.
        channelGeneration++;
        nativeBusy = false;
        checkingPromise = undefined;
        downloadingPromise = undefined;
        abortPrewarm();
        errorCode = undefined;
        errorMessage = undefined;
        lastCheckedAt = undefined;
        backend.cancelDownload?.(true);
        availableRelease = undefined;
        downloadedRelease = undefined;
        downloadProgress = undefined;
        status = options.isPackaged || options.backend ? 'idle' : 'unsupported';
      }

      notifyChange();
      return getState();
    },
    'updates.skipVersion': (input) => {
      const current = readPreferences();
      const raw = typeof input.version === 'string' ? input.version.trim().replace(/^v/i, '') : '';
      persistPreferences(
        {
          sourceMode: 'official',
          autoCheck: current.autoCheck,
          autoDownload: current.autoDownload,
          autoInstallOnIdle: current.autoInstallOnIdle,
          installOnQuit: current.installOnQuit,
          channel: current.channel,
          ...(raw ? { skippedVersion: raw } : {}),
          ...(current.dismissedUpgradeVersion ? { dismissedUpgradeVersion: current.dismissedUpgradeVersion } : {}),
        },
        current.version,
      );
      notifyChange();
      return getState();
    },
    'updates.dismissSucceededUpgrade': (input) => {
      const current = readPreferences();
      const raw =
        typeof input.version === 'string' && input.version.trim()
          ? input.version.trim().replace(/^v/i, '')
          : (options.succeededUpgrade?.targetVersion ?? '');
      persistPreferences(
        {
          sourceMode: 'official',
          autoCheck: current.autoCheck,
          autoDownload: current.autoDownload,
          autoInstallOnIdle: current.autoInstallOnIdle,
          installOnQuit: current.installOnQuit,
          channel: current.channel,
          ...(current.skippedVersion ? { skippedVersion: current.skippedVersion } : {}),
          ...(raw ? { dismissedUpgradeVersion: raw } : {}),
        },
        current.version,
      );
      notifyChange();
      return getState();
    },
    'updates.moveToApplications': async () => {
      if (!options.moveToApplications) {
        throw new HostError('ACTION_UNSUPPORTED');
      }
      const moved = Boolean(await options.moveToApplications());
      notifyChange();
      return { moved };
    },
    'updates.scheduleInstallWhenIdle': async (input) => {
      if (!options.scheduleInstallWhenIdle) {
        throw new HostError('ACTION_UNSUPPORTED');
      }
      const expectedVersion =
        typeof input.expectedVersion === 'string' && input.expectedVersion.trim()
          ? input.expectedVersion.trim()
          : (downloadedRelease?.version ?? availableRelease?.version ?? '');
      if (!expectedVersion) {
        throw new HostError('UPDATE_NO_AVAILABLE_RELEASE');
      }
      await options.scheduleInstallWhenIdle(expectedVersion);
      notifyChange();
      return getState();
    },
    'updates.cancelScheduledInstall': async () => {
      if (!options.cancelScheduledInstall) {
        throw new HostError('ACTION_UNSUPPORTED');
      }
      await options.cancelScheduledInstall();
      notifyChange();
      return getState();
    },
    'updates.check': () => checkForUpdates(),
    'updates.download': () => downloadAvailableUpdate(false),
    'updates.pauseDownload': () => pauseDownload(),
    'updates.resumeDownload': () => downloadAvailableUpdate(false),
    'updates.cancelDownload': () => cancelDownload(),
    'updates.installAndRestart': (input) => installAndRestart(input),
    'updates.openReleasePage': async () => {
      const target =
        requiredUpdate?.installUrl ?? availableRelease?.releaseUrl ?? `https://github.com/${githubRepo}/releases`;
      const parsed = new URL(target);
      if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
      await options.openExternalUrl(parsed.href);
      return { opened: true, url: parsed.href };
    },
  };

  return {
    handlers,
    getState,
    noteRunActivity(): void {
      lastBusyAtMs = now();
    },
    getDownloadedVersion(): string | undefined {
      if (status !== 'downloaded' || !backend.nativeInstallSupported) return undefined;
      const version = downloadedRelease?.version ?? availableRelease?.version;
      const prefs = readPreferences();
      if (isVersionSkipped(prefs, version)) return undefined;
      if (prefs.autoInstallOnIdle && !options.autoInstallSuppressed) computeReadiness(true);
      return version;
    },
    checkForUpdates,
    downloadAvailableUpdate,
    pauseDownload,
    cancelDownload,
    installAndRestart,
    canInstallOnQuit,
    installOnQuit,
    maybeInstallOnIdle,
    startBackgroundPolling,
    onSystemResume,
    dispose,
    subscribe(listener: (state: UpdateState) => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    maybeAutoCheck(): void {
      if (!options.isPackaged && !options.backend) return;
      const prefs = readPreferences();
      if (!prefs.autoCheck) return;
      void checkForUpdates();
    },
    applyNativeEvent(nextStatus: UpdateStatusKind, release?: UpdateReleaseInfo, err?: string): void {
      nativeRevision++;
      nativeBusy = isUpdateBusy(nextStatus);
      if (nativeBusy) {
        abortPrewarm();
      }
      status = nextStatus;
      if (release) {
        availableRelease = release;
        if (nextStatus === 'downloaded') downloadedRelease = release;
      }
      if (err) {
        const classified = classifyDesktopUpdateError(new Error(err));
        errorCode = classified.code;
        errorMessage = classified.code;
      } else {
        errorCode = undefined;
        errorMessage = undefined;
      }
      if (nextStatus === 'up_to_date' || nextStatus === 'available' || nextStatus === 'downloaded') {
        lastCheckedAt = now();
      }
      notifyChange();
    },
  };
}

export type UpdateService = ReturnType<typeof createUpdateService>;
