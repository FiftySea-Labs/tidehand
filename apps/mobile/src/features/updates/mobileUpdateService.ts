import type {
  ApkActiveSource,
  ApkPauseReason,
  DirectApkInstallResult,
  DirectApkProgressDetails,
  NativeCachedApkInspection,
} from './androidApkInstallerFlow';
import { compareRemoteVersion } from '@tidehand/remote-protocol';
import { resolveMobileBuildInfo } from '../diagnostics/buildInfo';
import {
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
  getForcedUpdateTarget,
  type ForcedUpdateTarget,
} from './forcedUpdateStore';
import { createOtaReloadGuard, type KeyValueStoreLike } from './otaReloadGuard';
import {
  DEFAULT_MOBILE_UPDATE_PREFS,
  loadMobileUpdatePreferences,
  saveMobileUpdatePreferences,
  validateMobileHttpsBaseUrl,
  type MobileUpdatePreferences,
  type MobileUpdateSourceMode,
} from './updatePreferences';

export interface ExpoUpdatesAdapter {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly isEmergencyLaunch: boolean;
  readonly updateId: string | null;
  readonly runtimeVersion: string | null;
  readonly channel: string | null;
  readonly manifestCommit?: string | null;
  checkForUpdateAsync(): Promise<{
    isAvailable: boolean;
    isRollBackToEmbedded?: boolean;
    manifest?: { id?: string };
  }>;
  fetchUpdateAsync(): Promise<{
    isNew: boolean;
    manifest?: { id?: string };
  }>;
  reloadAsync(): Promise<void>;
}

export type MobilePendingUpdate =
  | { kind: 'ota_ready'; id: string; isRollback?: boolean }
  | {
      kind: 'store_available';
      id: string;
      version: string;
      installUrl: string;
      apkUrl?: string;
      fallbackApkUrl?: string;
      apkSha256?: string;
      apkSize?: number;
      canInstallInApp?: boolean;
      notes?: string;
    };

export type MobileUpdateCheckOutcome = 'idle' | 'update_available' | 'up_to_date' | 'failed';

export type MobileApkInstallStage =
  | 'idle'
  | 'requesting_permission'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'ready_to_install';

export type MobileApplyUpdateResult =
  | { applied: true; method: 'ota_reload' | 'in_app_apk' | 'external_url'; fallbackCode?: string }
  | { applied: false; blockedByGuard?: boolean; paused?: boolean; code?: string };

export interface MobileUpdateSnapshot {
  appVersion: string;
  buildNumber: string | null;
  gitCommit: string;
  platform: 'ios' | 'android';
  otaEnabledInBinary: boolean;
  isEmbeddedLaunch: boolean;
  isEmergencyLaunch: boolean;
  currentUpdateId: string | null;
  runtimeVersion: string | null;
  channel: string | null;
  preferences: MobileUpdatePreferences;
  checking: boolean;
  lastCheckedAt: number | null;
  lastCheckOutcome: MobileUpdateCheckOutcome;
  pendingUpdate: MobilePendingUpdate | null;
  installingApk: boolean;
  apkInstallStage: MobileApkInstallStage;
  apkDownloadProgress: number | null;
  apkDownloadedBytes: number;
  apkTotalBytes: number | null;
  apkBytesPerSecond: number;
  apkResumedFromBytes: number;
  apkActiveSource: ApkActiveSource | null;
  apkFailedOver: boolean;
  apkPauseReason: ApkPauseReason | null;
  lastApplyErrorCode: string | null;
  errorMessage: string | null;
}

export interface MobileUpdateServiceOptions {
  appVersion: string;
  buildNumber?: string | null;
  gitCommit?: string;
  platform: 'ios' | 'android';
  storage: KeyValueStoreLike;
  updates: ExpoUpdatesAdapter;
  officialPolicyBaseUrl?: string;
  inAppApkInstallerSupported?: boolean;
  inspectCachedApk?: (params: {
    version: string;
    sha256: string;
    expectedSize?: number;
  }) => Promise<NativeCachedApkInspection | null>;
  pauseApkDownload?: (
    reason?: ApkPauseReason,
  ) => Promise<{ paused: boolean; downloadedBytes: number; totalBytes?: number | null } | null>;
  cancelApkDownload?: (deletePartial: boolean, target?: { version: string; sha256: string }) => Promise<boolean>;
  installApk?: (params: {
    version: string;
    apkUrl: string;
    fallbackApkUrl?: string;
    sha256: string;
    expectedSize?: number;
    onProgress: (percent: number | null, details?: DirectApkProgressDetails) => void;
    onStage?: (stage: Exclude<MobileApkInstallStage, 'idle'>) => void;
  }) => Promise<DirectApkInstallResult>;
  openUrl: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  throttleMs?: number;
  policyThrottleMs?: number;
  policyTimeoutMs?: number;
  allowLoopbackHttp?: boolean;
  onChange?: (snapshot: MobileUpdateSnapshot) => void;
}

const DEFAULT_THROTTLE_MS = 15 * 60 * 1_000;
const DEFAULT_POLICY_THROTTLE_MS = 60 * 60 * 1_000;
const DEFAULT_POLICY_TIMEOUT_MS = 8_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
// Strict allowlist of transient/environment installer error codes permitted to fall back
// to an external browser download. Verification, checksum, path-confinement, and unexpected
// installer failures must NEVER bypass verification by opening an external download.
const BROWSER_FALLBACK_CODES = new Set(['APK_DOWNLOAD_FAILED', 'CACHE_DIR_UNAVAILABLE', 'INSTALLER_UNSUPPORTED']);

/**
 * Hermes / React Native 0.79 ships `abort-controller@3.0.0`, which lacks the static
 * `AbortSignal.timeout()` method. Always bound policy fetches with an explicit
 * `AbortController` + timer so mobile builds never throw synchronously before `fetch()`.
 */
async function fetchWithAbortTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number,
): Promise<Response> {
  const boundedMs = Math.max(100, timeoutMs);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
      reject(new Error('Policy request timed out'));
    }, boundedMs);
  });
  try {
    const requestPromise = fetchImpl(url, controller ? { ...init, signal: controller.signal } : init);
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      throw new Error('Policy request timed out');
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

interface PolicySurfaceLike {
  latestVersion?: string;
  minimumVersion?: string | null;
  storeUrl?: string;
  releaseUrl?: string;
  apkUrl?: string;
  fallbackApkUrl?: string;
  apkSha256?: string;
  apkSize?: number;
  notes?: string;
}

type PolicyCheckResult = 'updated' | 'up_to_date' | 'not_configured' | 'skipped' | 'error';
type OtaCheckResult = 'updated' | 'up_to_date' | 'skipped' | 'error';

function isSafeOpenableUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'itms-apps:' || parsed.protocol === 'market:';
  } catch {
    return false;
  }
}

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function normalizeSha256(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : undefined;
}

function resolveInstallTarget(
  surface: PolicySurfaceLike,
  platform: 'ios' | 'android',
  inAppApkInstallerSupported: boolean,
): {
  installUrl: string | null;
  apkUrl?: string;
  fallbackApkUrl?: string;
  apkSha256?: string;
  apkSize?: number;
  canInstallInApp: boolean;
} {
  const safeStoreUrl = isSafeOpenableUrl(surface.storeUrl) ? surface.storeUrl.trim() : null;
  const safeReleaseUrl = isSafeOpenableUrl(surface.releaseUrl) ? surface.releaseUrl.trim() : null;
  const safeApkUrl = isSafeHttpsUrl(surface.apkUrl) ? surface.apkUrl.trim() : undefined;
  const rawFallbackApkUrl = isSafeHttpsUrl(surface.fallbackApkUrl) ? surface.fallbackApkUrl.trim() : undefined;
  const safeFallbackApkUrl = rawFallbackApkUrl && rawFallbackApkUrl !== safeApkUrl ? rawFallbackApkUrl : undefined;
  const apkSha256 = normalizeSha256(surface.apkSha256);
  const apkSize =
    typeof surface.apkSize === 'number' && Number.isSafeInteger(surface.apkSize) && surface.apkSize > 0
      ? surface.apkSize
      : undefined;

  if (platform === 'android') {
    // Google Play AAB binaries (lacking REQUEST_INSTALL_PACKAGES) must never offer
    // external APK sideloading and only honor Play storeUrl links.
    if (!inAppApkInstallerSupported) {
      return { installUrl: safeStoreUrl, canInstallInApp: false };
    }
    const installUrl = safeApkUrl ?? safeFallbackApkUrl ?? safeStoreUrl ?? safeReleaseUrl ?? null;
    return {
      installUrl,
      ...(safeApkUrl ? { apkUrl: safeApkUrl } : {}),
      ...(safeFallbackApkUrl ? { fallbackApkUrl: safeFallbackApkUrl } : {}),
      ...(apkSha256 ? { apkSha256 } : {}),
      ...(apkSize !== undefined ? { apkSize } : {}),
      canInstallInApp: Boolean(safeApkUrl && apkSha256),
    };
  }

  return {
    installUrl: safeStoreUrl ?? safeReleaseUrl ?? null,
    canInstallInApp: false,
  };
}

/**
 * Mobile update coordinator uniting:
 * - Zero cold-start-blocking background OTA checks (`expo-updates` RSA-verified);
 * - Persisted anti-loop `otaReloadGuard` + `isEmergencyLaunch` safe background recovery;
 * - Optional fail-open `policy.json` check for cold updates, verified direct-APK installation,
 *   Google Play distribution isolation, and memory-only forced gating;
 * - Strict `disabled` / `custom` source isolation (zero official outbound calls when disabled/custom).
 */
export function createMobileUpdateService(options: MobileUpdateServiceOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const policyThrottleMs = options.policyThrottleMs ?? DEFAULT_POLICY_THROTTLE_MS;
  const policyTimeoutMs = options.policyTimeoutMs ?? DEFAULT_POLICY_TIMEOUT_MS;
  const inAppApkInstallerSupported = Boolean(options.inAppApkInstallerSupported);
  const guard = createOtaReloadGuard(options.storage);

  let preferences: MobileUpdatePreferences = { ...DEFAULT_MOBILE_UPDATE_PREFS };
  let checking = false;
  let lastCheckedAt: number | null = null;
  let lastPolicyCheckedAt: number | null = null;
  let lastCheckOutcome: MobileUpdateCheckOutcome = 'idle';
  let pendingUpdate: MobilePendingUpdate | null = null;
  let installingApk = false;
  let apkInstallStage: MobileApkInstallStage = 'idle';
  let apkDownloadProgress: number | null = null;
  let apkDownloadedBytes = 0;
  let apkTotalBytes: number | null = null;
  let apkBytesPerSecond = 0;
  let apkResumedFromBytes = 0;
  let apkActiveSource: ApkActiveSource | null = null;
  let apkFailedOver = false;
  let apkPauseReason: ApkPauseReason | null = null;
  let lastApplyErrorCode: string | null = null;
  let errorMessage: string | null = null;
  let initialized = false;

  function resetApkState(): void {
    apkInstallStage = 'idle';
    apkDownloadProgress = null;
    apkDownloadedBytes = 0;
    apkTotalBytes = null;
    apkBytesPerSecond = 0;
    apkResumedFromBytes = 0;
    apkActiveSource = null;
    apkFailedOver = false;
    apkPauseReason = null;
  }

  async function hydrateCachedApkState(target: {
    version: string;
    apkSha256?: string;
    apkSize?: number;
    canInstallInApp?: boolean;
  }): Promise<void> {
    if (installingApk || !target.canInstallInApp || !target.apkSha256 || !options.inspectCachedApk) return;
    const inspected = await options
      .inspectCachedApk({
        version: target.version,
        sha256: target.apkSha256,
        expectedSize: target.apkSize,
      })
      .catch(() => null);
    if (!inspected || installingApk) return;
    if (inspected.state === 'ready') {
      apkInstallStage = 'ready_to_install';
      apkDownloadProgress = 100;
      apkDownloadedBytes = inspected.downloadedBytes;
      apkTotalBytes = inspected.totalBytes ?? inspected.downloadedBytes;
      apkBytesPerSecond = 0;
      apkResumedFromBytes = inspected.downloadedBytes;
      apkActiveSource = 'cache';
      apkPauseReason = null;
      emit();
    } else if (inspected.state === 'partial' && inspected.downloadedBytes > 0) {
      const total = inspected.totalBytes ?? target.apkSize ?? null;
      apkInstallStage = 'paused';
      apkDownloadedBytes = inspected.downloadedBytes;
      apkTotalBytes = total;
      apkDownloadProgress =
        total && total > 0 ? Math.min(100, Math.round((inspected.downloadedBytes / total) * 100)) : null;
      apkBytesPerSecond = 0;
      apkResumedFromBytes = inspected.downloadedBytes;
      apkActiveSource = inspected.activeSource;
      apkPauseReason = inspected.pausedReason ?? (inspected.pausedByUser ? 'user' : 'network');
      emit();
    }
  }

  function emit(): void {
    options.onChange?.(getSnapshot());
  }

  function getSnapshot(): MobileUpdateSnapshot {
    const buildInfo = resolveMobileBuildInfo({
      appVersion: options.appVersion,
      platform: options.platform,
      iosBuildNumber: options.platform === 'ios' ? options.buildNumber : null,
      androidVersionCode: options.platform === 'android' ? options.buildNumber : null,
      envCommit: options.gitCommit,
      manifestCommit: options.updates.manifestCommit,
      isEmbeddedLaunch: options.updates.isEmbeddedLaunch,
    });
    return {
      appVersion: buildInfo.appVersion,
      buildNumber: buildInfo.buildNumber,
      gitCommit: buildInfo.gitCommit,
      platform: options.platform,
      otaEnabledInBinary: options.updates.isEnabled,
      isEmbeddedLaunch: options.updates.isEmbeddedLaunch,
      isEmergencyLaunch: options.updates.isEmergencyLaunch,
      currentUpdateId: options.updates.updateId,
      runtimeVersion: options.updates.runtimeVersion,
      channel: options.updates.channel,
      preferences: { ...preferences },
      checking,
      lastCheckedAt,
      lastCheckOutcome,
      pendingUpdate: pendingUpdate && pendingUpdate.id === preferences.dismissedUpdateId ? null : pendingUpdate,
      installingApk,
      apkInstallStage,
      apkDownloadProgress,
      apkDownloadedBytes,
      apkTotalBytes,
      apkBytesPerSecond,
      apkResumedFromBytes,
      apkActiveSource,
      apkFailedOver,
      apkPauseReason,
      lastApplyErrorCode,
      errorMessage,
    };
  }

  async function initialize(): Promise<MobileUpdateSnapshot> {
    if (!initialized) {
      preferences = await loadMobileUpdatePreferences(options.storage);
      initialized = true;
      // Confirm currently booted OTA bundle as healthy so its retry counter resets.
      if (!options.updates.isEmergencyLaunch && options.updates.updateId) {
        await guard.markConfirmedGood(options.updates.updateId).catch(() => {});
      }
      emit();
    }
    return getSnapshot();
  }

  function resolvePolicyBaseUrl(): string | null {
    if (preferences.sourceMode === 'disabled') return null;
    if (preferences.sourceMode === 'custom') {
      const checked = validateMobileHttpsBaseUrl(preferences.customPolicyBaseUrl ?? '', options.allowLoopbackHttp);
      return checked.ok ? checked.url : null;
    }
    if (!options.officialPolicyBaseUrl) return null;
    const checked = validateMobileHttpsBaseUrl(options.officialPolicyBaseUrl, options.allowLoopbackHttp);
    return checked.ok ? checked.url : null;
  }

  async function checkStaticPolicy(force = false): Promise<PolicyCheckResult> {
    const base = resolvePolicyBaseUrl();
    if (!base) {
      if (preferences.sourceMode === 'disabled') clearForcedUpdate();
      return 'skipped';
    }
    if (!force && lastPolicyCheckedAt !== null && now() - lastPolicyCheckedAt < policyThrottleMs) {
      return 'skipped';
    }
    const rev = getForcedUpdateRevision();
    try {
      const res = await fetchWithAbortTimeout(
        fetchImpl,
        `${base}/policy.json`,
        { headers: { accept: 'application/json' } },
        policyTimeoutMs,
      );
      if (res.status === 404) {
        lastPolicyCheckedAt = now();
        return 'not_configured';
      }
      if (!res.ok) {
        errorMessage = `Policy HTTP ${res.status}`;
        return 'error';
      }
      lastPolicyCheckedAt = now();
      const body = (await res.json()) as { schemaVersion?: number; surfaces?: Record<string, PolicySurfaceLike> };
      if (body?.schemaVersion !== 1 || !body.surfaces) {
        errorMessage = 'Invalid update policy payload';
        return 'error';
      }
      const surface = body.surfaces[options.platform];
      if (!surface?.latestVersion) {
        clearForcedUpdate(rev);
        if (pendingUpdate?.kind === 'store_available') pendingUpdate = null;
        return 'up_to_date';
      }

      const normalizedLatest = surface.latestVersion.trim().replace(/^v/i, '');
      const { installUrl, apkUrl, fallbackApkUrl, apkSha256, apkSize, canInstallInApp } = resolveInstallTarget(
        surface,
        options.platform,
        inAppApkInstallerSupported,
      );

      // Four anti-lockout invariants before activating memory-only forced gate.
      if (
        surface.minimumVersion &&
        installUrl &&
        compareRemoteVersion(surface.minimumVersion, normalizedLatest) <= 0 &&
        compareRemoteVersion(options.appVersion, surface.minimumVersion) < 0
      ) {
        const target: ForcedUpdateTarget = {
          minimumVersion: surface.minimumVersion,
          latestVersion: normalizedLatest,
          installUrl,
          ...(apkUrl ? { apkUrl } : {}),
          ...(fallbackApkUrl ? { fallbackApkUrl } : {}),
          ...(apkSha256 ? { apkSha256 } : {}),
          ...(apkSize !== undefined ? { apkSize } : {}),
          canInstallInApp: canInstallInApp && Boolean(options.installApk),
          notes: typeof surface.notes === 'string' ? surface.notes : undefined,
        };
        if (preferences.dismissedUpdateId === `store:${normalizedLatest}`) {
          const { dismissedUpdateId: _cleared, ...restPrefs } = preferences;
          preferences = restPrefs;
          await saveMobileUpdatePreferences(options.storage, preferences).catch(() => {});
        }
        enterForcedUpdate(target, rev);
        void hydrateCachedApkState({
          version: normalizedLatest,
          apkSha256,
          apkSize,
          canInstallInApp: target.canInstallInApp,
        });
      } else {
        clearForcedUpdate(rev);
      }

      if (installUrl && compareRemoteVersion(normalizedLatest, options.appVersion) > 0) {
        if (!pendingUpdate || pendingUpdate.kind === 'store_available') {
          pendingUpdate = {
            kind: 'store_available',
            id: `store:${normalizedLatest}`,
            version: normalizedLatest,
            installUrl,
            ...(apkUrl ? { apkUrl } : {}),
            ...(fallbackApkUrl ? { fallbackApkUrl } : {}),
            ...(apkSha256 ? { apkSha256 } : {}),
            ...(apkSize !== undefined ? { apkSize } : {}),
            canInstallInApp: canInstallInApp && Boolean(options.installApk),
            notes: typeof surface.notes === 'string' ? surface.notes : undefined,
          };
          void hydrateCachedApkState({
            version: normalizedLatest,
            apkSha256,
            apkSize,
            canInstallInApp: pendingUpdate.canInstallInApp,
          });
        }
        return 'updated';
      }

      if (pendingUpdate?.kind === 'store_available') {
        pendingUpdate = null;
      }
      return 'up_to_date';
    } catch (err) {
      // Fail-open on network/timeout/malformed policy while retaining diagnostics for UI feedback.
      errorMessage = err instanceof Error && err.message ? err.message : 'Policy check failed';
      return 'error';
    }
  }

  async function checkOta(): Promise<OtaCheckResult> {
    if (!options.updates.isEnabled) return 'skipped';
    if (preferences.sourceMode === 'disabled' || !preferences.autoOtaEnabled) return 'skipped';

    const check = await options.updates.checkForUpdateAsync();
    if (check.isRollBackToEmbedded) {
      if (options.updates.isEmbeddedLaunch) return 'up_to_date';
      await options.updates.fetchUpdateAsync();
      pendingUpdate = { kind: 'ota_ready', id: `ota:rollback:${now()}`, isRollback: true };
      return 'updated';
    }

    if (!check.isAvailable) return 'up_to_date';
    const candidateId = check.manifest?.id;
    if (candidateId) {
      if (candidateId === options.updates.updateId) return 'up_to_date';
      if (await guard.isBlocked(candidateId)) return 'up_to_date';
    }

    const fetched = await options.updates.fetchUpdateAsync();
    if (!fetched.isNew) return 'up_to_date';
    const targetId = fetched.manifest?.id ?? candidateId;
    if (targetId) {
      if (targetId === options.updates.updateId) return 'up_to_date';
      if (await guard.isBlocked(targetId)) return 'up_to_date';
    }

    // Emergency launch recovery: stage the healthy patch silently for next cold boot, never reload immediately.
    if (options.updates.isEmergencyLaunch) {
      if (targetId) {
        await guard.recordAttempt(targetId).catch(() => {});
      }
      return 'up_to_date';
    }

    pendingUpdate = {
      kind: 'ota_ready',
      id: targetId ? `ota:${targetId}` : `ota:${now()}`,
    };
    return 'updated';
  }

  async function checkForUpdates(opts: { manual?: boolean } = {}): Promise<MobileUpdateSnapshot> {
    await initialize();
    if (checking) return getSnapshot();
    if (preferences.sourceMode === 'disabled') {
      errorMessage = null;
      pendingUpdate = null;
      lastCheckOutcome = 'idle';
      clearForcedUpdate();
      emit();
      return getSnapshot();
    }
    if (!opts.manual && lastCheckedAt !== null && now() - lastCheckedAt < throttleMs) {
      return getSnapshot();
    }

    checking = true;
    errorMessage = null;
    lastApplyErrorCode = null;
    emit();
    try {
      const [policyResult, otaResult] = await Promise.all([
        checkStaticPolicy(opts.manual === true),
        checkOta().catch((err): OtaCheckResult => {
          errorMessage = err instanceof Error ? err.message : 'OTA check failed';
          return 'error';
        }),
      ]);

      // An explicit manual check always resurfaces a previously dismissed update banner.
      if (opts.manual && pendingUpdate && preferences.dismissedUpdateId === pendingUpdate.id) {
        const { dismissedUpdateId: _cleared, ...restPrefs } = preferences;
        preferences = restPrefs;
        await saveMobileUpdatePreferences(options.storage, preferences).catch(() => {});
      }

      const visiblePending = pendingUpdate && pendingUpdate.id === preferences.dismissedUpdateId ? null : pendingUpdate;
      const manualFailedWithoutFreshUpdate =
        opts.manual === true &&
        (policyResult === 'error' || otaResult === 'error') &&
        policyResult !== 'updated' &&
        otaResult !== 'updated';
      if (manualFailedWithoutFreshUpdate) {
        lastCheckOutcome = 'failed';
        if (!errorMessage) errorMessage = 'Update check failed';
      } else if (visiblePending) {
        lastCheckOutcome = 'update_available';
      } else if (policyResult === 'error' || otaResult === 'error') {
        lastCheckOutcome = 'failed';
        if (!errorMessage) errorMessage = 'Update check failed';
      } else {
        lastCheckOutcome = 'up_to_date';
      }

      lastCheckedAt = now();
    } finally {
      checking = false;
      emit();
    }
    return getSnapshot();
  }

  async function openExternalInstallUrl(url: string, fallbackCode?: string): Promise<MobileApplyUpdateResult> {
    try {
      await options.openUrl(url);
      lastApplyErrorCode = null;
      errorMessage = null;
      emit();
      return { applied: true, method: 'external_url', ...(fallbackCode ? { fallbackCode } : {}) };
    } catch (err) {
      lastApplyErrorCode = 'OPEN_URL_FAILED';
      errorMessage = err instanceof Error ? err.message : 'OPEN_URL_FAILED';
      emit();
      return { applied: false, code: 'OPEN_URL_FAILED' };
    }
  }

  async function applyStoreTarget(target: {
    version: string;
    installUrl: string;
    apkUrl?: string;
    fallbackApkUrl?: string;
    apkSha256?: string;
    apkSize?: number;
    canInstallInApp?: boolean;
  }): Promise<MobileApplyUpdateResult> {
    if (target.canInstallInApp && target.apkUrl && target.apkSha256 && options.installApk) {
      if (installingApk) return { applied: false, code: 'INSTALL_IN_PROGRESS' };
      installingApk = true;
      const keepProgress = apkInstallStage === 'paused' || apkInstallStage === 'ready_to_install';
      if (!keepProgress) {
        apkInstallStage = 'idle';
        apkDownloadProgress = null;
        apkDownloadedBytes = 0;
        apkTotalBytes = target.apkSize ?? null;
        apkBytesPerSecond = 0;
        apkResumedFromBytes = 0;
        apkActiveSource = null;
        apkFailedOver = false;
      } else if (apkTotalBytes === null && target.apkSize) {
        apkTotalBytes = target.apkSize;
      }
      apkPauseReason = null;
      lastApplyErrorCode = null;
      errorMessage = null;
      emit();
      let preservedPausedState = false;
      let preservedReadyState = false;
      try {
        const attemptInstall = (candidateUrl: string, fallbackUrl?: string) =>
          options.installApk!({
            version: target.version,
            apkUrl: candidateUrl,
            ...(fallbackUrl ? { fallbackApkUrl: fallbackUrl } : {}),
            sha256: target.apkSha256!,
            ...(target.apkSize !== undefined ? { expectedSize: target.apkSize } : {}),
            onStage: (stage) => {
              if (!installingApk) return;
              const nextProgress =
                stage === 'requesting_permission'
                  ? null
                  : stage === 'verifying' || stage === 'ready_to_install'
                    ? 100
                    : apkDownloadProgress;
              if (stage !== apkInstallStage || nextProgress !== apkDownloadProgress) {
                apkInstallStage = stage;
                apkDownloadProgress = nextProgress;
                emit();
              }
            },
            onProgress: (percent, details) => {
              if (!installingApk || apkInstallStage === 'verifying') return;
              const next = percent === null ? null : Math.max(0, Math.min(100, Math.round(percent)));
              apkInstallStage = details?.pauseReason ? 'paused' : 'downloading';
              apkDownloadProgress = next;
              if (details) {
                apkDownloadedBytes = details.downloadedBytes;
                apkTotalBytes = details.totalBytes ?? target.apkSize ?? apkTotalBytes;
                apkBytesPerSecond = details.bytesPerSecond;
                apkResumedFromBytes = details.resumedFromBytes;
                apkActiveSource = details.activeSource;
                apkFailedOver = details.failedOver === true || details.activeSource === 'fallback';
                apkPauseReason = details.pauseReason;
              }
              emit();
            },
          });

        let result = await attemptInstall(target.apkUrl, target.fallbackApkUrl);
        // Legacy fallback shells without native failover still get one-shot failover on download error.
        if (
          !result.ok &&
          !result.paused &&
          result.code === 'APK_DOWNLOAD_FAILED' &&
          target.fallbackApkUrl &&
          target.fallbackApkUrl !== target.apkUrl &&
          !options.inspectCachedApk
        ) {
          apkInstallStage = 'downloading';
          apkDownloadProgress = null;
          emit();
          result = await attemptInstall(target.fallbackApkUrl);
        }
        if (result.ok) {
          lastApplyErrorCode = null;
          preservedReadyState = true;
          apkInstallStage = 'ready_to_install';
          apkDownloadProgress = 100;
          apkBytesPerSecond = 0;
          return { applied: true, method: 'in_app_apk' };
        }
        if (result.paused) {
          preservedPausedState = true;
          apkInstallStage = 'paused';
          apkDownloadedBytes = result.downloadedBytes ?? apkDownloadedBytes;
          apkTotalBytes = result.totalBytes ?? target.apkSize ?? apkTotalBytes;
          apkDownloadProgress =
            apkTotalBytes && apkTotalBytes > 0
              ? Math.min(100, Math.round((apkDownloadedBytes / apkTotalBytes) * 100))
              : apkDownloadProgress;
          apkBytesPerSecond = 0;
          apkPauseReason = result.pauseReason ?? 'user';
          lastApplyErrorCode = result.code === 'APK_DOWNLOAD_PAUSED' ? null : result.code;
          return { applied: false, paused: true, code: result.code };
        }
        // Permission denial keeps the user in-flow so they can retry right after enabling Unknown Sources.
        if (result.code === 'INSTALL_PERMISSION_DENIED') {
          lastApplyErrorCode = result.code;
          return { applied: false, code: result.code };
        }
        // Strict allowlist: only transient download/environment codes may degrade to browser download.
        if (!BROWSER_FALLBACK_CODES.has(result.code)) {
          lastApplyErrorCode = result.code;
          errorMessage = result.code;
          return { applied: false, code: result.code };
        }
        const externalUrl =
          result.code === 'APK_DOWNLOAD_FAILED' ? (target.fallbackApkUrl ?? target.installUrl) : target.installUrl;
        return await openExternalInstallUrl(externalUrl, result.code);
      } catch (err) {
        lastApplyErrorCode = 'APK_INSTALL_FAILED';
        errorMessage = err instanceof Error && err.message ? err.message : 'APK_INSTALL_FAILED';
        return { applied: false, code: 'APK_INSTALL_FAILED' };
      } finally {
        installingApk = false;
        if (!preservedPausedState && !preservedReadyState) {
          resetApkState();
        }
        emit();
      }
    }

    return openExternalInstallUrl(target.installUrl);
  }

  function resolveActiveStoreTarget() {
    const forced = getForcedUpdateTarget();
    if (forced) {
      return {
        version: forced.latestVersion,
        installUrl: forced.installUrl,
        apkUrl: forced.apkUrl,
        fallbackApkUrl: forced.fallbackApkUrl,
        apkSha256: forced.apkSha256,
        apkSize: forced.apkSize,
        canInstallInApp: forced.canInstallInApp,
      };
    }
    const current = getSnapshot().pendingUpdate;
    if (current?.kind === 'store_available') return current;
    return null;
  }

  async function pauseApkDownload(reason: ApkPauseReason = 'user'): Promise<void> {
    if (!installingApk && apkInstallStage !== 'downloading') return;
    const paused = await options.pauseApkDownload?.(reason).catch(() => null);
    apkInstallStage = 'paused';
    apkPauseReason = reason;
    apkBytesPerSecond = 0;
    if (paused) {
      apkDownloadedBytes = paused.downloadedBytes;
      if (paused.totalBytes) apkTotalBytes = paused.totalBytes;
      if (apkTotalBytes && apkTotalBytes > 0) {
        apkDownloadProgress = Math.min(100, Math.round((apkDownloadedBytes / apkTotalBytes) * 100));
      }
    }
    emit();
  }

  async function cancelApkDownload(deletePartial = false): Promise<void> {
    const target = resolveActiveStoreTarget();
    await options
      .cancelApkDownload?.(
        deletePartial,
        target?.apkSha256 ? { version: target.version, sha256: target.apkSha256 } : undefined,
      )
      .catch(() => false);
    if (deletePartial) {
      resetApkState();
      lastApplyErrorCode = null;
      emit();
    }
  }

  async function resumeApkDownload(): Promise<MobileApplyUpdateResult> {
    const target = resolveActiveStoreTarget();
    if (!target) return { applied: false };
    return applyStoreTarget(target);
  }

  async function restartApkDownload(): Promise<MobileApplyUpdateResult> {
    await cancelApkDownload(true);
    const target = resolveActiveStoreTarget();
    if (!target) return { applied: false };
    return applyStoreTarget(target);
  }

  async function openExternalApkFallback(): Promise<MobileApplyUpdateResult> {
    const target = resolveActiveStoreTarget();
    if (!target) return { applied: false };
    const url = target.fallbackApkUrl ?? target.installUrl;
    return openExternalInstallUrl(url);
  }

  async function onNetworkBecameOnline(opts: { isWifi?: boolean } = {}): Promise<void> {
    if (installingApk || apkInstallStage !== 'paused') return;
    const canAutoResume = apkPauseReason === 'network' || (apkPauseReason === 'cellular' && opts.isWifi === true);
    if (!canAutoResume) return;
    const target = resolveActiveStoreTarget();
    if (!target?.canInstallInApp) return;
    await applyStoreTarget(target);
  }

  async function applyForcedUpdate(): Promise<MobileApplyUpdateResult> {
    const target = getForcedUpdateTarget();
    if (!target) return { applied: false };
    return applyStoreTarget({
      version: target.latestVersion,
      installUrl: target.installUrl,
      apkUrl: target.apkUrl,
      fallbackApkUrl: target.fallbackApkUrl,
      apkSha256: target.apkSha256,
      apkSize: target.apkSize,
      canInstallInApp: target.canInstallInApp,
    });
  }

  async function applyPendingUpdate(): Promise<MobileApplyUpdateResult> {
    const current = getSnapshot().pendingUpdate;
    if (!current) return { applied: false };

    if (current.kind === 'store_available') {
      return applyStoreTarget(current);
    }

    const rawId = current.id.startsWith('ota:') ? current.id.slice(4) : current.id;
    if (!current.isRollback && rawId) {
      if (await guard.isBlocked(rawId)) {
        pendingUpdate = null;
        emit();
        return { applied: false, blockedByGuard: true };
      }
      // Persist attempt count BEFORE reloadAsync so crash-before-boot is tracked reliably.
      await guard.recordAttempt(rawId);
    }
    try {
      lastApplyErrorCode = null;
      await options.updates.reloadAsync();
      return { applied: true, method: 'ota_reload' };
    } catch (err) {
      lastApplyErrorCode = 'OTA_RELOAD_FAILED';
      errorMessage = err instanceof Error ? err.message : 'OTA_RELOAD_FAILED';
      emit();
      return { applied: false, code: 'OTA_RELOAD_FAILED' };
    }
  }

  async function dismissPendingUpdate(): Promise<void> {
    if (!pendingUpdate) return;
    lastApplyErrorCode = null;
    preferences = { ...preferences, dismissedUpdateId: pendingUpdate.id };
    await saveMobileUpdatePreferences(options.storage, preferences);
    emit();
  }

  async function updatePreferences(patch: {
    sourceMode?: MobileUpdateSourceMode;
    customPolicyBaseUrl?: string;
    autoOtaEnabled?: boolean;
  }): Promise<MobileUpdateSnapshot> {
    await initialize();
    // Always pin mobile updates to the official source (ignore legacy sourceMode/customPolicyBaseUrl fields).
    preferences = {
      sourceMode: 'official',
      autoOtaEnabled: patch.autoOtaEnabled ?? preferences.autoOtaEnabled,
      ...(preferences.dismissedUpdateId ? { dismissedUpdateId: preferences.dismissedUpdateId } : {}),
    };
    await saveMobileUpdatePreferences(options.storage, preferences);
    emit();
    return getSnapshot();
  }

  return {
    initialize,
    getSnapshot,
    checkForUpdates,
    applyPendingUpdate,
    applyForcedUpdate,
    pauseApkDownload,
    resumeApkDownload,
    restartApkDownload,
    cancelApkDownload,
    openExternalApkFallback,
    onNetworkBecameOnline,
    dismissPendingUpdate,
    updatePreferences,
    guard,
  };
}

export type MobileUpdateService = ReturnType<typeof createMobileUpdateService>;
