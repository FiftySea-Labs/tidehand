import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import {
  compareSemver,
  evaluatePolicyMinimumVersion,
  parseUpdatePolicyDocument,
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
import {
  evaluateUpdateReadiness,
  getIdleAutoInstallBlockReason,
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
  beforeInstall?: (targetVersion: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  backend?: UpdateBackend;
  githubRepo?: string;
  officialMirrorUrl?: string;
  policyBaseUrl?: string;
  allowLoopbackCustomUrl?: boolean;
  previousFailedVersion?: string | null;
  autoInstallSuppressed?: boolean;
  initialCheckDelayMs?: number;
  pollIntervalMs?: number;
  wakeRecheckThresholdMs?: number;
  checkTimeoutMs?: number;
  downloadTimeoutMs?: number;
  onChange?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

type StoredUpdatePreferences = Item & UpdatePreferences & { version: number };

const PREFS_RECORD_ID = 'desktop-updates';
const DEFAULT_GITHUB_REPO = 'FiftySea-Labs/tidehand';
const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1_000;
const DEFAULT_WAKE_RECHECK_THRESHOLD_MS = 60 * 60 * 1_000;
const DEFAULT_CHECK_TIMEOUT_MS = 90_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

const DEFAULT_PREFERENCES: UpdatePreferences = {
  sourceMode: 'official',
  autoCheck: true,
  autoDownload: true,
  autoInstallOnIdle: false,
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
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const wakeRecheckThresholdMs = options.wakeRecheckThresholdMs ?? DEFAULT_WAKE_RECHECK_THRESHOLD_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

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
  let installing = false;
  let disposed = false;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastBusyAtMs: number | null = null;
  let lastResumeAtMs: number | null = null;
  const stateListeners = new Set<(state: UpdateState) => void>();

  function notifyChange(): void {
    options.onChange?.();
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
      channel: stored?.channel === 'beta' ? 'beta' : 'stable',
    };
  }

  function buildBackendConfig(prefs: UpdatePreferences): UpdateBackendConfig {
    return {
      sourceMode: prefs.sourceMode,
      channel: prefs.channel,
      customFeedUrl: prefs.customFeedUrl,
      githubRepo,
      officialMirrorUrl: options.officialMirrorUrl,
    };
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
    };
  }

  async function refreshStaticPolicy(): Promise<void> {
    const base = options.policyBaseUrl ?? options.officialMirrorUrl;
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

    const previousDownloaded = downloadedRelease;
    status = isSuperseding ? 'superseding' : 'downloading';
    downloadProgress = { percent: 0, transferredBytes: 0, totalBytes: 0, bytesPerSecond: 0 };
    errorMessage = undefined;
    errorCode = undefined;
    notifyChange();

    downloadingPromise = (async () => {
      try {
        const result = await withTimeout(
          backend.download!(buildBackendConfig(prefs), (progress) => {
            downloadProgress = progress;
            notifyChange();
          }),
          downloadTimeoutMs,
          'UPDATE_DOWNLOAD_TIMEOUT',
        );
        const completed = result.release ?? availableRelease;
        downloadedRelease = completed;
        availableRelease = completed;
        downloadProgress = undefined;
        status = 'downloaded';
      } catch (error) {
        downloadProgress = undefined;
        if (isSuperseding && previousDownloaded) {
          // Preserve previously verified downloaded patch if the newer patch download fails.
          downloadedRelease = previousDownloaded;
          availableRelease = previousDownloaded;
          status = 'downloaded';
        } else {
          const classified = classifyDesktopUpdateError(error);
          status = 'error';
          errorCode = classified.code === 'UPDATE_CHECK_FAILED' ? 'UPDATE_DOWNLOAD_FAILED' : classified.code;
          errorMessage = errorCode;
          options.onLog?.('warn', 'Desktop update download failed', {
            errorCode,
            summary: sanitizeUpdateErrorSummary(error),
            channel: prefs.channel,
            currentVersion: options.currentVersion,
          });
        }
      } finally {
        downloadingPromise = undefined;
        notifyChange();
      }
      return getState();
    })();

    return downloadingPromise;
  }

  async function checkForUpdates(): Promise<UpdateState> {
    if (checkingPromise) return checkingPromise;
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
          } else if (prefs.autoDownload && backend.download && backend.nativeInstallSupported) {
            checkingPromise = undefined;
            notifyChange();
            return await downloadAvailableUpdate(false);
          } else {
            status = 'available';
          }
        }
      } catch (error) {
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
        checkingPromise = undefined;
        notifyChange();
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

    installing = true;
    status = 'installing';
    notifyChange();
    const targetVersion = downloadedRelease?.version ?? availableRelease?.version ?? 'latest';
    try {
      await backend.prepareInstall?.();
      await options.beforeInstall?.(targetVersion);
      await backend.quitAndInstall();
      return { started: true };
    } catch (error) {
      installing = false;
      status = 'error';
      errorCode = error instanceof HostError ? error.code : 'UPDATE_INSTALL_FAILED';
      errorMessage = error instanceof Error ? error.message : 'UPDATE_INSTALL_FAILED';
      notifyChange();
      throw error;
    }
  }

  async function maybeInstallOnIdle(): Promise<{ triggered: boolean; blockReason: string | null }> {
    const prefs = readPreferences();
    const idle = options.getSystemIdle?.() ?? { state: 'unknown' as UpdateSystemIdleState, idleSeconds: 0 };
    const readiness = computeReadiness(true);
    const blockReason = getIdleAutoInstallBlockReason({
      enabled: prefs.autoInstallOnIdle,
      status,
      isInstalling: installing,
      suppressedByFailure: Boolean(options.autoInstallSuppressed),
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
    if (!prefs.autoCheck) return;
    if (!lastCheckedAt || now() - lastCheckedAt >= wakeRecheckThresholdMs) {
      void checkForUpdates();
    }
  }

  function dispose(): void {
    disposed = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearInterval(pollTimer);
    initialTimer = undefined;
    pollTimer = undefined;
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
      const nextChannel: UpdateChannel =
        input.channel === 'beta' || input.channel === 'stable' ? input.channel : current.channel;

      options.store.put<StoredUpdatePreferences>(STORE_TABLES.settings, {
        id: PREFS_RECORD_ID,
        version: current.version + 1,
        // Always pin to official source (legacy sourceMode/customFeedUrl fields are ignored).
        sourceMode: 'official',
        autoCheck: nextAutoCheck,
        autoDownload: nextAutoDownload,
        autoInstallOnIdle: nextAutoInstallOnIdle,
        channel: nextChannel,
      });

      if (nextChannel !== current.channel) {
        // Drop cached release metadata when switching channels.
        backend.cancelDownload?.();
        availableRelease = undefined;
        downloadedRelease = undefined;
        downloadProgress = undefined;
        status = options.isPackaged || options.backend ? 'idle' : 'unsupported';
      }

      notifyChange();
      return getState();
    },
    'updates.check': () => checkForUpdates(),
    'updates.download': () => downloadAvailableUpdate(false),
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
    checkForUpdates,
    downloadAvailableUpdate,
    installAndRestart,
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
