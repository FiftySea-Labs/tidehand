/**
 * Mobile telemetry & crash reporting controller.
 *
 * Uses `@tidehand/telemetry` with serialized SecureStore persistence (write
 * before mutating in-memory state), fail-closed corrupt handling, offline
 * EEA/UK/CH defaults, Layer C activity/feature/upgrade/onboarding trackers,
 * and zero-dependency Sentry Envelope v4 crash capture.
 */

import {
  ActivityTracker,
  type AppActiveTrigger,
  buildPairingOutcomeEvent,
  type CaptureCrashContext,
  createFetchTelemetryTransport,
  type DailyFeatureKey,
  DailyFeatureTracker,
  detectAppUpgrade,
  type DispatchedTelemetryRecord,
  ensureInstallId,
  evaluateTelemetryGate,
  formatInstallIdPreview,
  generateAnonymousInstallId,
  isRestrictedPrivacyRegion,
  normalizeTelemetryEnvironment,
  normalizeTelemetryLanguage,
  normalizeTelemetryThemeMode,
  normalizeTelemetryThemePreset,
  type OnboardingStepName,
  OnboardingTracker,
  parsePersistedPreferences,
  parseSentryDsn,
  parseTelemetryEndpoint,
  type PersistedTelemetryPreferences,
  resolveEffectivePreferences,
  SentryCrashReporter,
  serializePersistedPreferences,
  SURFACE_SCHEMA_VERSIONS,
  type TelemetryBuildChannel,
  type TelemetryEnvironment,
  type TelemetryLocaleLang,
  TelemetryQueue,
} from '@tidehand/telemetry';

export const MOBILE_TELEMETRY_STORAGE_KEY = 'tidehand.telemetry.preferences.v1';
export const MOBILE_TELEMETRY_POLICY_URL = 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md';

export interface MobileTelemetryStorageAdapter {
  readPreferences(): Promise<string | null>;
  writePreferences(raw: string): Promise<void>;
  readQueue(): Promise<string | null>;
  writeQueue(raw: string): Promise<void>;
  clearQueue(): Promise<void>;
}

export interface MobileTelemetryPublicState {
  hydrated: boolean;
  configured: boolean;
  sentryConfigured: boolean;
  anyConfigured: boolean;
  regionRestricted: boolean;
  diagnosticsEnabled: boolean;
  diagnosticsCustomized: boolean;
  crashReportsEnabled: boolean;
  crashReportsCustomized: boolean;
  noticeAcknowledged: boolean;
  installIdPreview: string;
  recentDispatched: DispatchedTelemetryRecord[];
}

export interface CreateMobileTelemetryControllerOptions {
  platform: 'ios' | 'android';
  appVersion: string;
  gitCommit: string;
  buildNumber?: string | null;
  otaUpdateId?: string | null;
  buildChannel?: TelemetryBuildChannel;
  osVersionMajor?: string;
  endpointRaw?: string;
  sentryDsnRaw?: string;
  environmentRaw?: string;
  allowLoopbackDev?: boolean;
  regionRestrictedOverride?: boolean;
  getLanguage?: () => string | undefined;
  getAppearance?: () => { mode?: string; preset?: string } | undefined;
  storage: MobileTelemetryStorageAdapter;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function resolveLang(raw: string | undefined): TelemetryLocaleLang {
  if (raw === 'en' || raw === 'zh-CN') return raw;
  return 'other';
}

export function createMobileTelemetryController(options: CreateMobileTelemetryControllerOptions) {
  const now = options.now ?? Date.now;
  const endpoint = parseTelemetryEndpoint(options.endpointRaw, { allowLoopbackDev: options.allowLoopbackDev });
  const sentryDsn = parseSentryDsn(options.sentryDsnRaw, { allowLoopbackDev: options.allowLoopbackDev });
  const anyConfigured = Boolean(endpoint || sentryDsn);
  const environment: TelemetryEnvironment = normalizeTelemetryEnvironment(options.environmentRaw || 'production');
  const regionRestricted = options.regionRestrictedOverride ?? isRestrictedPrivacyRegion();
  const surface = options.platform === 'ios' ? 'mobile_ios' : 'mobile_android';
  const release = `tidehand-mobile@${options.appVersion}+${options.gitCommit}`;
  const dist =
    options.otaUpdateId && options.otaUpdateId !== 'embedded'
      ? options.otaUpdateId
      : (options.buildNumber ?? undefined);

  let cachedRaw: string | null = null;
  let readFailed = false;
  let cachedInstallId = '';
  let cachedInstallIdCreatedAt = 0;
  let hydrated = false;
  let hydratePromise: Promise<MobileTelemetryPublicState> | null = null;
  let mutationQueue: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();
  const recentCrashFallback: DispatchedTelemetryRecord[] = [];

  const activityTracker = new ActivityTracker();
  const dailyFeatureTracker = new DailyFeatureTracker();
  const onboardingTracker = new OnboardingTracker();

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate listener failures.
      }
    }
  }

  function currentParsed() {
    const parsed = parsePersistedPreferences(cachedRaw);
    if (!parsed.corrupt && !parsed.preferences.installId && cachedInstallId) {
      return {
        ...parsed,
        preferences: {
          ...parsed.preferences,
          installId: cachedInstallId,
          installIdCreatedAt: cachedInstallIdCreatedAt,
        },
      };
    }
    return parsed;
  }

  function ensureStableInstallId(): { installId: string; installIdCreatedAt: number; rotated: boolean } {
    const parsed = currentParsed();
    const ensured = ensureInstallId(parsed.preferences, now());
    cachedInstallId = ensured.preferences.installId!;
    cachedInstallIdCreatedAt = ensured.preferences.installIdCreatedAt!;
    return {
      installId: cachedInstallId,
      installIdCreatedAt: cachedInstallIdCreatedAt,
      rotated: ensured.rotated,
    };
  }

  function currentAppearance() {
    const snap = options.getAppearance?.();
    return {
      themeMode: normalizeTelemetryThemeMode(snap?.mode),
      themePreset: normalizeTelemetryThemePreset(snap?.preset),
      language: normalizeTelemetryLanguage(options.getLanguage?.()),
    };
  }

  function currentGate(channel: 'diagnostics' | 'crash') {
    if (!hydrated || readFailed) return { kind: 'unknown' as const };
    return evaluateTelemetryGate(channel, {
      isConfigured: (ch) => (ch === 'crash' ? Boolean(sentryDsn) : Boolean(endpoint)),
      isEnvDisabled: () => false,
      readPreferences: currentParsed,
      isRegionRestricted: () => regionRestricted,
    });
  }

  const queue: TelemetryQueue | null = endpoint
    ? new TelemetryQueue({
        storage: {
          read: () => options.storage.readQueue(),
          write: (s) => options.storage.writeQueue(s),
          clear: () => options.storage.clearQueue(),
        },
        transport: createFetchTelemetryTransport(endpoint.url, options.fetchImpl ?? globalThis.fetch),
        getMetadata: () => {
          const { installId } = ensureStableInstallId();
          return {
            surface,
            surfaceSchemaVersion: SURFACE_SCHEMA_VERSIONS[surface],
            installId,
            appVersion: options.appVersion,
            gitCommit: options.gitCommit,
            buildChannel: options.buildChannel ?? (options.platform === 'ios' ? 'testflight' : 'apk'),
            os: options.platform,
            osVersionMajor: options.osVersionMajor ?? '0',
            arch: 'arm64',
            localeLang: resolveLang(options.getLanguage?.()),
            ...(options.otaUpdateId ? { otaUpdateId: options.otaUpdateId } : {}),
          };
        },
        now,
        onDispatched: () => notify(),
      })
    : null;

  const crashReporter: SentryCrashReporter | null = sentryDsn
    ? new SentryCrashReporter({
        dsn: sentryDsn,
        platform: 'javascript',
        release,
        ...(dist ? { dist } : {}),
        environment,
        defaultTags: {
          surface,
          platform: options.platform,
          ...(options.otaUpdateId ? { ota_update_id: options.otaUpdateId } : {}),
        },
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        now,
        onDispatched: (event) => {
          if (queue) {
            queue.recordExternalDispatched('crash', event);
          } else {
            recentCrashFallback.push({ dispatchedAt: now(), kind: 'crash', payload: event });
            if (recentCrashFallback.length > 20) recentCrashFallback.shift();
          }
          notify();
        },
      })
    : null;

  function getSnapshot(): MobileTelemetryPublicState {
    const parsed = currentParsed();
    const { installId, installIdCreatedAt } = ensureStableInstallId();
    const effective = resolveEffectivePreferences(
      {
        ...parsed,
        preferences: { ...parsed.preferences, installId, installIdCreatedAt },
      },
      { regionRestricted, nowMs: now() },
    );
    const activeReady = hydrated && !readFailed;
    return {
      hydrated,
      configured: Boolean(endpoint),
      sentryConfigured: Boolean(sentryDsn),
      anyConfigured,
      regionRestricted,
      diagnosticsEnabled: Boolean(endpoint) && activeReady && effective.diagnosticsEnabled,
      diagnosticsCustomized: effective.diagnosticsCustomized,
      crashReportsEnabled: Boolean(sentryDsn) && activeReady && effective.crashReportsEnabled,
      crashReportsCustomized: effective.crashReportsCustomized,
      noticeAcknowledged: effective.noticeAcknowledged,
      installIdPreview: anyConfigured ? formatInstallIdPreview(effective.installId) : 'none',
      recentDispatched: queue ? queue.getRecentDispatched() : [...recentCrashFallback],
    };
  }

  async function syncGates(): Promise<void> {
    const diagVerdict = currentGate('diagnostics');
    const crashVerdict = currentGate('crash');
    if (diagVerdict.kind === 'allowed') {
      await queue?.setEnabled(true);
    } else if (diagVerdict.kind === 'denied') {
      await queue?.setEnabled(false);
    }
    // Note: on transient `unknown` (Keychain locked), pause without destroying pending queue.
    crashReporter?.setEnabled(crashVerdict.kind === 'allowed');
  }

  function scheduleMetadataPatch(patch: Partial<PersistedTelemetryPreferences>): void {
    if (!anyConfigured) return;
    const run = mutationQueue.then(async () => {
      const parsed = currentParsed();
      if (parsed.corrupt) return;
      const ensured = ensureInstallId(parsed.preferences, now()).preferences;
      const next: PersistedTelemetryPreferences = { ...ensured, ...patch };
      const serialized = serializePersistedPreferences(next);
      try {
        await options.storage.writePreferences(serialized);
        cachedRaw = serialized;
      } catch {
        // Non-critical Layer C dedup persistence should never disrupt UX.
      }
    });
    mutationQueue = run.catch(() => {});
  }

  function recordEvent(rawEvent: unknown): boolean {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return false;
    return queue.enqueue(rawEvent);
  }

  function recordActivity(trigger: AppActiveTrigger): boolean {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return false;
    const event = activityTracker.record(trigger, now());
    if (!event) return false;
    return queue.enqueue(event);
  }

  function recordFeatureUsed(feature: DailyFeatureKey): void {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return;
    const rollover = dailyFeatureTracker.mark(feature, currentAppearance(), now());
    if (rollover && queue.enqueue(rollover.event)) {
      scheduleMetadataPatch({ lastFeatureDailyDate: rollover.dateKey });
    }
  }

  function flushDailyFeatures(): boolean {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return false;
    const emission = dailyFeatureTracker.flush(currentAppearance(), now());
    if (!emission) return false;
    const enqueued = queue.enqueue(emission.event);
    if (enqueued) {
      scheduleMetadataPatch({ lastFeatureDailyDate: emission.dateKey });
    }
    return enqueued;
  }

  function recordOnboardingStep(step: OnboardingStepName): boolean {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return false;
    const result = onboardingTracker.mark(step, now());
    if (!result) return false;
    const enqueued = queue.enqueue(result.event);
    if (enqueued) {
      scheduleMetadataPatch({ completedOnboardingSteps: result.completedSteps });
    }
    return enqueued;
  }

  function recordPairingOutcome(input: {
    route: 'lan' | 'relay';
    method: 'qr' | 'manual';
    outcome: 'succeeded' | 'failed';
    failCode?: string;
  }): boolean {
    if (!queue || currentGate('diagnostics').kind !== 'allowed') return false;
    const event = buildPairingOutcomeEvent({ ...input, nowMs: now() });
    if (!event) return false;
    return queue.enqueue(event);
  }

  async function hydrate(): Promise<MobileTelemetryPublicState> {
    if (hydrated) return getSnapshot();
    if (!hydratePromise) {
      hydratePromise = (async () => {
        if (anyConfigured) {
          try {
            cachedRaw = await options.storage.readPreferences();
            readFailed = false;
          } catch {
            // Transient Keychain/SecureStore failure -> fail CLOSED (`unknown`) without overwriting storage.
            readFailed = true;
          }
        }
        hydrated = true;
        const parsed = currentParsed();
        if (anyConfigured && !readFailed && !parsed.corrupt) {
          const stable = ensureStableInstallId();
          const diagAllowed = currentGate('diagnostics').kind === 'allowed';
          if ((stable.rotated && parsed.stored) || (!parsed.stored && diagAllowed)) {
            const nextPrefs: PersistedTelemetryPreferences = {
              ...parsed.preferences,
              installId: stable.installId,
              installIdCreatedAt: stable.installIdCreatedAt,
            };
            const serialized = serializePersistedPreferences(nextPrefs);
            try {
              await options.storage.writePreferences(serialized);
              cachedRaw = serialized;
            } catch {
              // Non-fatal persistence failure during hydrate.
            }
          }
        }
        await syncGates();

        const synced = currentParsed();
        if (!readFailed && !synced.corrupt) {
          dailyFeatureTracker.setLastEmittedDateKey(synced.preferences.lastFeatureDailyDate ?? null);
          onboardingTracker.hydrate(synced.preferences.completedOnboardingSteps ?? []);
          if (anyConfigured && currentGate('diagnostics').kind === 'allowed') {
            const metaPatch: Partial<PersistedTelemetryPreferences> = {};
            if (synced.preferences.lastSeenAppVersion !== options.appVersion) {
              const upgrade = detectAppUpgrade({
                prevVersion: synced.preferences.lastSeenAppVersion,
                currentVersion: options.appVersion,
                source: 'native',
                nowMs: now(),
              });
              if (upgrade) recordEvent(upgrade);
              metaPatch.lastSeenAppVersion = options.appVersion;
            }
            const otaId = options.otaUpdateId && options.otaUpdateId !== 'embedded' ? options.otaUpdateId : undefined;
            if (otaId && synced.preferences.lastSeenOtaId !== otaId) {
              const otaUpgrade = detectAppUpgrade({
                prevVersion: synced.preferences.lastSeenAppVersion ?? options.appVersion,
                currentVersion: options.appVersion,
                source: 'ota',
                prevOtaId: synced.preferences.lastSeenOtaId,
                currentOtaId: otaId,
                nowMs: now(),
              });
              if (otaUpgrade) recordEvent(otaUpgrade);
              metaPatch.lastSeenOtaId = otaId;
            }
            if (Object.keys(metaPatch).length > 0) {
              scheduleMetadataPatch(metaPatch);
            }
            recordActivity('launch');
            recordOnboardingStep('opened');
          }
        }
        notify();
        return getSnapshot();
      })();
    }
    return hydratePromise;
  }

  function commitUpdate(
    updater: (current: PersistedTelemetryPreferences) => PersistedTelemetryPreferences,
  ): Promise<MobileTelemetryPublicState> {
    const run = mutationQueue.then(async () => {
      await hydrate();
      const parsed = currentParsed();
      const base: PersistedTelemetryPreferences = parsed.corrupt
        ? { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false }
        : { ...parsed.preferences };
      const ensured = ensureInstallId(base, now()).preferences;
      cachedInstallId = ensured.installId!;
      cachedInstallIdCreatedAt = ensured.installIdCreatedAt!;
      const next = updater(ensured);
      if (next.installId) {
        cachedInstallId = next.installId;
        cachedInstallIdCreatedAt = next.installIdCreatedAt ?? now();
      }
      const serialized = serializePersistedPreferences(next);
      // Persist to SecureStore BEFORE mutating in-memory state.
      await options.storage.writePreferences(serialized);
      cachedRaw = serialized;
      readFailed = false;
      await syncGates();
      notify();
    });
    mutationQueue = run.catch(() => {});
    return run.then(() => getSnapshot());
  }

  async function setDiagnosticsEnabled(enabled: boolean): Promise<MobileTelemetryPublicState> {
    const wasAllowed = currentGate('diagnostics').kind === 'allowed';
    const nextState = await commitUpdate((prev) => ({ ...prev, diagnosticsEnabled: enabled }));
    if (queue && wasAllowed && !enabled) {
      // Fire-and-forget bounded opt-out ping AFTER persisting & purging queue so offline toggling never stalls.
      void queue.sendFinalEvent(
        {
          name: 'telemetry_preference_changed',
          ts: now(),
          props: { target: 'diagnostics', to: 'off' },
        },
        1_500,
      );
    }
    if (queue && !wasAllowed && enabled && currentGate('diagnostics').kind === 'allowed') {
      queue.enqueue({
        name: 'telemetry_preference_changed',
        ts: now(),
        props: { target: 'diagnostics', to: 'on' },
      });
    }
    return nextState;
  }

  async function setCrashReportsEnabled(enabled: boolean): Promise<MobileTelemetryPublicState> {
    return commitUpdate((prev) => ({ ...prev, crashReportsEnabled: enabled }));
  }

  async function acknowledgeNotice(): Promise<MobileTelemetryPublicState> {
    return commitUpdate((prev) => ({ ...prev, noticeAcknowledged: true }));
  }

  async function resetInstallId(): Promise<MobileTelemetryPublicState> {
    return commitUpdate((prev) => ({
      ...prev,
      installId: generateAnonymousInstallId(),
      installIdCreatedAt: now(),
    }));
  }

  async function captureException(error: unknown, context: CaptureCrashContext = {}): Promise<boolean> {
    if (!crashReporter || currentGate('crash').kind !== 'allowed') return false;
    return crashReporter.captureException(error, context);
  }

  async function flushNow(): Promise<void> {
    if (!queue) return;
    await queue.flushNow();
    notify();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    hydrate,
    getSnapshot,
    subscribe,
    setDiagnosticsEnabled,
    setCrashReportsEnabled,
    acknowledgeNotice,
    resetInstallId,
    recordEvent,
    recordActivity,
    recordFeatureUsed,
    flushDailyFeatures,
    recordOnboardingStep,
    recordPairingOutcome,
    captureException,
    flushNow,
  };
}
