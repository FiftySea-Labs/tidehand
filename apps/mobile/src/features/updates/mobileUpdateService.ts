import { compareRemoteVersion } from '@tidehand/remote-protocol';
import { resolveMobileBuildInfo } from '../diagnostics/buildInfo';
import {
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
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
  | { kind: 'store_available'; id: string; version: string; installUrl: string; notes?: string };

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
  pendingUpdate: MobilePendingUpdate | null;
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
  openUrl: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  throttleMs?: number;
  policyThrottleMs?: number;
  allowLoopbackHttp?: boolean;
  onChange?: (snapshot: MobileUpdateSnapshot) => void;
}

const DEFAULT_THROTTLE_MS = 15 * 60 * 1_000;
const DEFAULT_POLICY_THROTTLE_MS = 60 * 60 * 1_000;

interface PolicySurfaceLike {
  latestVersion?: string;
  minimumVersion?: string | null;
  storeUrl?: string;
  releaseUrl?: string;
  apkUrl?: string;
  notes?: string;
}

function isSafeOpenableUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'itms-apps:' || parsed.protocol === 'market:';
  } catch {
    return false;
  }
}

/**
 * Mobile update coordinator uniting:
 * - Zero cold-start-blocking background OTA checks (`expo-updates` RSA-verified);
 * - Persisted anti-loop `otaReloadGuard` + `isEmergencyLaunch` safe background recovery;
 * - Optional fail-open static `policy.json` check for cold store updates and memory-only forced gating;
 * - Strict `disabled` / `custom` source isolation (zero official outbound calls when disabled/custom).
 */
export function createMobileUpdateService(options: MobileUpdateServiceOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const policyThrottleMs = options.policyThrottleMs ?? DEFAULT_POLICY_THROTTLE_MS;
  const guard = createOtaReloadGuard(options.storage);

  let preferences: MobileUpdatePreferences = { ...DEFAULT_MOBILE_UPDATE_PREFS };
  let checking = false;
  let lastCheckedAt: number | null = null;
  let lastPolicyCheckedAt: number | null = null;
  let pendingUpdate: MobilePendingUpdate | null = null;
  let errorMessage: string | null = null;
  let initialized = false;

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
      pendingUpdate:
        pendingUpdate && pendingUpdate.id === preferences.dismissedUpdateId ? null : pendingUpdate,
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
      const checked = validateMobileHttpsBaseUrl(
        preferences.customPolicyBaseUrl ?? '',
        options.allowLoopbackHttp,
      );
      return checked.ok ? checked.url : null;
    }
    if (!options.officialPolicyBaseUrl) return null;
    const checked = validateMobileHttpsBaseUrl(options.officialPolicyBaseUrl, options.allowLoopbackHttp);
    return checked.ok ? checked.url : null;
  }

  async function checkStaticPolicy(force = false): Promise<void> {
    const base = resolvePolicyBaseUrl();
    if (!base) {
      if (preferences.sourceMode === 'disabled') clearForcedUpdate();
      return;
    }
    if (!force && lastPolicyCheckedAt !== null && now() - lastPolicyCheckedAt < policyThrottleMs) {
      return;
    }
    const rev = getForcedUpdateRevision();
    try {
      const res = await fetchImpl(`${base}/policy.json`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 404) {
        lastPolicyCheckedAt = now();
        return;
      }
      if (!res.ok) return;
      lastPolicyCheckedAt = now();
      const body = (await res.json()) as { schemaVersion?: number; surfaces?: Record<string, PolicySurfaceLike> };
      if (body?.schemaVersion !== 1 || !body.surfaces) return;
      const surface = body.surfaces[options.platform];
      if (!surface?.latestVersion) return;

      const installUrl = isSafeOpenableUrl(surface.storeUrl)
        ? surface.storeUrl
        : isSafeOpenableUrl(surface.apkUrl)
          ? surface.apkUrl
          : isSafeOpenableUrl(surface.releaseUrl)
            ? surface.releaseUrl
            : null;

      // Four anti-lockout invariants before activating memory-only forced gate.
      if (
        surface.minimumVersion &&
        installUrl &&
        compareRemoteVersion(surface.minimumVersion, surface.latestVersion) <= 0 &&
        compareRemoteVersion(options.appVersion, surface.minimumVersion) < 0
      ) {
        const target: ForcedUpdateTarget = {
          minimumVersion: surface.minimumVersion,
          latestVersion: surface.latestVersion,
          installUrl,
          notes: typeof surface.notes === 'string' ? surface.notes : undefined,
        };
        enterForcedUpdate(target, rev);
      } else {
        clearForcedUpdate(rev);
      }

      if (
        !pendingUpdate &&
        installUrl &&
        compareRemoteVersion(surface.latestVersion, options.appVersion) > 0
      ) {
        pendingUpdate = {
          kind: 'store_available',
          id: `store:${surface.latestVersion}`,
          version: surface.latestVersion,
          installUrl,
          notes: typeof surface.notes === 'string' ? surface.notes : undefined,
        };
      }
    } catch {
      // Fail-open on network/timeout/malformed policy.
    }
  }

  async function checkOta(): Promise<void> {
    if (!options.updates.isEnabled) return;
    if (preferences.sourceMode === 'disabled' || !preferences.autoOtaEnabled) return;

    const check = await options.updates.checkForUpdateAsync();
    if (check.isRollBackToEmbedded) {
      if (options.updates.isEmbeddedLaunch) return;
      await options.updates.fetchUpdateAsync();
      pendingUpdate = { kind: 'ota_ready', id: `ota:rollback:${now()}`, isRollback: true };
      return;
    }

    if (!check.isAvailable) return;
    const candidateId = check.manifest?.id;
    if (candidateId) {
      if (candidateId === options.updates.updateId) return;
      if (await guard.isBlocked(candidateId)) return;
    }

    const fetched = await options.updates.fetchUpdateAsync();
    if (!fetched.isNew) return;
    const targetId = fetched.manifest?.id ?? candidateId;
    if (targetId) {
      if (targetId === options.updates.updateId) return;
      if (await guard.isBlocked(targetId)) return;
    }

    // Emergency launch recovery: stage the healthy patch silently for next cold boot, never reload immediately.
    if (options.updates.isEmergencyLaunch) {
      if (targetId) {
        await guard.recordAttempt(targetId).catch(() => {});
      }
      return;
    }

    pendingUpdate = {
      kind: 'ota_ready',
      id: targetId ? `ota:${targetId}` : `ota:${now()}`,
    };
  }

  async function checkForUpdates(opts: { manual?: boolean } = {}): Promise<MobileUpdateSnapshot> {
    await initialize();
    if (checking) return getSnapshot();
    if (preferences.sourceMode === 'disabled') {
      errorMessage = null;
      pendingUpdate = null;
      clearForcedUpdate();
      emit();
      return getSnapshot();
    }
    if (!opts.manual && lastCheckedAt !== null && now() - lastCheckedAt < throttleMs) {
      return getSnapshot();
    }

    checking = true;
    errorMessage = null;
    emit();
    try {
      await Promise.all([
        checkStaticPolicy(opts.manual === true),
        checkOta().catch((err) => {
          errorMessage = err instanceof Error ? err.message : 'OTA check failed';
        }),
      ]);
      lastCheckedAt = now();
    } finally {
      checking = false;
      emit();
    }
    return getSnapshot();
  }

  async function applyPendingUpdate(): Promise<{ applied: boolean; blockedByGuard?: boolean }> {
    const current = getSnapshot().pendingUpdate;
    if (!current) return { applied: false };

    if (current.kind === 'store_available') {
      await options.openUrl(current.installUrl);
      return { applied: true };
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
    await options.updates.reloadAsync();
    return { applied: true };
  }

  async function dismissPendingUpdate(): Promise<void> {
    if (!pendingUpdate) return;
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
    dismissPendingUpdate,
    updatePreferences,
    guard,
  };
}

export type MobileUpdateService = ReturnType<typeof createMobileUpdateService>;
