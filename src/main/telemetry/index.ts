/**
 * Desktop Main telemetry & crash reporting service.
 *
 * Responsibilities:
 * - Resolves compile-time injected telemetry endpoint & Sentry DSN (fail-closed);
 * - Persists override-only preferences (`telemetry-preferences.json`, mode 0600);
 * - Enforces global `DO_NOT_TRACK` / `TIDEHAND_TELEMETRY_DISABLED` kill-switches
 *   and offline EEA/UK/CH region-aware defaults;
 * - Manages `TelemetryQueue` (Layer B+C) and `SentryCrashReporter` (Layer A);
 * - Synchronizes Electron's built-in `crashReporter` minidump upload setting;
 * - Exposes IPC handlers for Settings UI and Renderer ErrorBoundary forwarding.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release as osRelease } from 'node:os';
import { join } from 'node:path';
import {
  ActivityTracker,
  type AppActiveTrigger,
  buildPairingOutcomeEvent,
  type CaptureCrashContext,
  createFetchTelemetryTransport,
  type DailyFeatureKey,
  DailyFeatureTracker,
  detectAppUpgrade,
  ensureInstallId,
  evaluateTelemetryGate,
  formatInstallIdPreview,
  generateAnonymousInstallId,
  isRestrictedPrivacyRegion,
  isTelemetryDisabledByEnv,
  normalizeTelemetryEnvironment,
  normalizeTelemetryLanguage,
  normalizeTelemetryThemeMode,
  normalizeTelemetryThemePreset,
  type OnboardingStepName,
  OnboardingTracker,
  type ParsedSentryDsn,
  type ParsedTelemetryEndpoint,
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
  type TelemetryOs,
  TelemetryQueue,
} from '@tidehand/telemetry';
import type { Handlers } from '../../shared/host';
import { type RendererCrashReportInput, TELEMETRY_POLICY_URL, type TelemetryPublicState } from '../../shared/telemetry';
import { createLogger } from '../diagnostics/logger';

declare const __TIDEHAND_TELEMETRY_ENDPOINT__: string | undefined;
declare const __TIDEHAND_SENTRY_DSN__: string | undefined;
declare const __TIDEHAND_TELEMETRY_ENV__: string | undefined;

const PREFERENCES_FILENAME = 'telemetry-preferences.json';
const QUEUE_FILENAME = 'telemetry-queue-v1.json';

const telemetryLog = createLogger('telemetry');

export interface CrashReporterSyncPayload {
  uploadToServer: boolean;
  minidumpUrl?: string;
  release?: string;
  environment?: TelemetryEnvironment;
}

export interface CreateDesktopTelemetryOptions {
  root: string;
  appVersion: string;
  gitCommit: string;
  isPackaged: boolean;
  /** Optional explicit overrides (intended for unit tests and local dev capture). */
  endpointOverride?: string;
  sentryDsnOverride?: string;
  environmentOverride?: string;
  env?: NodeJS.ProcessEnv;
  regionRestrictedOverride?: boolean;
  fetchImpl?: typeof fetch;
  getLanguage?: () => string | undefined;
  getAppearance?: () => { mode?: string; preset?: string } | undefined;
  openExternalUrl?: (url: string) => Promise<void>;
  onSyncCrashReporter?: (payload: CrashReporterSyncPayload) => void;
  now?: () => number;
}

function readInjectedEndpoint(): string {
  return typeof __TIDEHAND_TELEMETRY_ENDPOINT__ === 'string' ? __TIDEHAND_TELEMETRY_ENDPOINT__ : '';
}

function readInjectedSentryDsn(): string {
  return typeof __TIDEHAND_SENTRY_DSN__ === 'string' ? __TIDEHAND_SENTRY_DSN__ : '';
}

function readInjectedEnvironment(): string {
  return typeof __TIDEHAND_TELEMETRY_ENV__ === 'string' ? __TIDEHAND_TELEMETRY_ENV__ : '';
}

function resolveBuildChannel(appVersion: string, isPackaged: boolean): TelemetryBuildChannel {
  if (!isPackaged) return 'dev';
  if (/-(?:alpha|beta|rc|test|dev|canary|staging|preview)(?:\.[0-9A-Za-z-]+)?$/i.test(appVersion)) {
    return 'beta';
  }
  return 'stable';
}

function resolveTelemetryOs(platform: string): TelemetryOs {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') return platform;
  return 'linux';
}

function resolveTelemetryArch(arch: string): 'arm64' | 'x64' | 'unknown' {
  if (arch === 'arm64' || arch === 'x64') return arch;
  return 'unknown';
}

function resolveOsVersionMajor(): string {
  try {
    const raw = osRelease();
    const match = /^(\d{1,3})/.exec(raw);
    return match?.[1] ?? '0';
  } catch {
    return '0';
  }
}

function resolveLocaleLang(raw: string | undefined): TelemetryLocaleLang {
  if (raw === 'en' || raw === 'zh-CN') return raw;
  return 'other';
}

function writeAtomicJson(path: string, dir: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

export function createDesktopTelemetryService(options: CreateDesktopTelemetryOptions) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const allowLoopbackDev = !options.isPackaged && env.TIDEHAND_TELEMETRY_DEV === '1';

  const rawEndpoint =
    options.endpointOverride ??
    (allowLoopbackDev && env.TIDEHAND_TELEMETRY_ENDPOINT ? env.TIDEHAND_TELEMETRY_ENDPOINT : readInjectedEndpoint());
  const rawDsn =
    options.sentryDsnOverride ??
    (allowLoopbackDev && env.TIDEHAND_SENTRY_DSN_DESKTOP ? env.TIDEHAND_SENTRY_DSN_DESKTOP : readInjectedSentryDsn());
  const rawEnvironment =
    options.environmentOverride ??
    (allowLoopbackDev && env.TIDEHAND_TELEMETRY_ENV ? env.TIDEHAND_TELEMETRY_ENV : readInjectedEnvironment());

  const endpoint: ParsedTelemetryEndpoint | null = parseTelemetryEndpoint(rawEndpoint, { allowLoopbackDev });
  const sentryDsn: ParsedSentryDsn | null = parseSentryDsn(rawDsn, { allowLoopbackDev });
  const environment: TelemetryEnvironment = normalizeTelemetryEnvironment(
    rawEnvironment || (options.isPackaged ? 'production' : 'development'),
  );
  const regionRestricted = options.regionRestrictedOverride ?? isRestrictedPrivacyRegion();
  const buildChannel = resolveBuildChannel(options.appVersion, options.isPackaged);
  const release = `tidehand-desktop@${options.appVersion}+${options.gitCommit}`;

  const preferencesPath = join(options.root, PREFERENCES_FILENAME);
  const queuePath = join(options.root, QUEUE_FILENAME);

  function readRawPreferencesFile(): string | null {
    if (!existsSync(preferencesPath)) return null;
    return readFileSync(preferencesPath, 'utf8');
  }

  function loadParsedPreferences() {
    return parsePersistedPreferences(readRawPreferencesFile());
  }

  function persistPreferences(prefs: PersistedTelemetryPreferences): void {
    writeAtomicJson(preferencesPath, options.root, serializePersistedPreferences(prefs));
  }

  // Ensure install ID exists only when at least one channel is configured (never touch disk on OSS self-builds).
  const anyConfigured = Boolean(endpoint || sentryDsn);
  let cachedInstallId = '';
  let cachedInstallIdCreatedAt = 0;

  const activityTracker = new ActivityTracker();
  const dailyFeatureTracker = new DailyFeatureTracker();
  const onboardingTracker = new OnboardingTracker();

  function currentFeatureAppearance() {
    const snap = options.getAppearance?.();
    return {
      themeMode: normalizeTelemetryThemeMode(snap?.mode),
      themePreset: normalizeTelemetryThemePreset(snap?.preset),
      language: normalizeTelemetryLanguage(options.getLanguage?.()),
    };
  }

  function persistMetadataPatch(patch: Partial<PersistedTelemetryPreferences>): void {
    if (!anyConfigured) return;
    const parsed = loadParsedPreferences();
    if (parsed.corrupt) return;
    const seeded: PersistedTelemetryPreferences =
      !parsed.preferences.installId && cachedInstallId
        ? { ...parsed.preferences, installId: cachedInstallId, installIdCreatedAt: cachedInstallIdCreatedAt }
        : parsed.preferences;
    const ensured = ensureInstallId(seeded, now()).preferences;
    cachedInstallId = ensured.installId!;
    cachedInstallIdCreatedAt = ensured.installIdCreatedAt!;
    try {
      persistPreferences({ ...ensured, ...patch });
    } catch {
      // Never block app flow on non-critical metadata persistence.
    }
  }

  function resolveStateSnapshot(optionsArg: { persistIfAllowed?: boolean } = {}) {
    const nowMs = now();
    const parsed = loadParsedPreferences();
    if (parsed.corrupt) {
      const effective = resolveEffectivePreferences(parsed, { regionRestricted, nowMs });
      cachedInstallId = effective.installId;
      cachedInstallIdCreatedAt = effective.installIdCreatedAt;
      return { parsed, effective };
    }

    // Reuse in-memory cachedInstallId when disk has not persisted one yet so
    // multiple calls never mint distinct UUIDs during a single session.
    const seededPrefs: PersistedTelemetryPreferences =
      !parsed.preferences.installId && cachedInstallId
        ? { ...parsed.preferences, installId: cachedInstallId, installIdCreatedAt: cachedInstallIdCreatedAt }
        : parsed.preferences;

    const ensured = ensureInstallId(seededPrefs, nowMs);
    cachedInstallId = ensured.preferences.installId!;
    cachedInstallIdCreatedAt = ensured.preferences.installIdCreatedAt!;

    if (anyConfigured) {
      const shouldPersistNew =
        optionsArg.persistIfAllowed === true && !parsed.stored && checkGate('diagnostics').kind === 'allowed';
      const shouldPersistRotation = ensured.rotated && parsed.stored;
      if (shouldPersistNew || shouldPersistRotation) {
        try {
          persistPreferences(ensured.preferences);
        } catch {
          // Ignore disk persistence error during read.
        }
      }
    }

    const effective = resolveEffectivePreferences(
      { ...parsed, preferences: ensured.preferences },
      { regionRestricted, nowMs },
    );
    return { parsed: { ...parsed, preferences: ensured.preferences }, effective };
  }

  function checkGate(channel: 'diagnostics' | 'crash') {
    return evaluateTelemetryGate(channel, {
      isConfigured: (ch) => (ch === 'crash' ? Boolean(sentryDsn) : Boolean(endpoint)),
      isEnvDisabled: () => isTelemetryDisabledByEnv(env),
      readPreferences: loadParsedPreferences,
      isRegionRestricted: () => regionRestricted,
    });
  }

  const queue: TelemetryQueue | null = endpoint
    ? new TelemetryQueue({
        storage: {
          read: () => (existsSync(queuePath) ? readFileSync(queuePath, 'utf8') : null),
          write: (serialized) => writeAtomicJson(queuePath, options.root, serialized),
          clear: () => {
            try {
              rmSync(queuePath, { force: true });
            } catch {
              // Ignore missing file.
            }
          },
        },
        transport: createFetchTelemetryTransport(endpoint.url, options.fetchImpl ?? globalThis.fetch),
        getMetadata: () => ({
          surface: 'desktop_main',
          surfaceSchemaVersion: SURFACE_SCHEMA_VERSIONS.desktop_main,
          installId: cachedInstallId || resolveStateSnapshot().effective.installId,
          appVersion: options.appVersion,
          gitCommit: options.gitCommit,
          buildChannel,
          os: resolveTelemetryOs(process.platform),
          osVersionMajor: resolveOsVersionMajor(),
          arch: resolveTelemetryArch(process.arch),
          localeLang: resolveLocaleLang(options.getLanguage?.()),
        }),
        now,
      })
    : null;

  const crashReporter: SentryCrashReporter | null = sentryDsn
    ? new SentryCrashReporter({
        dsn: sentryDsn,
        platform: 'node',
        release,
        environment,
        defaultTags: {
          surface: 'desktop_main',
          os: process.platform,
          arch: process.arch,
          channel: buildChannel,
        },
        homeDir: homedir(),
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        now,
        onDispatched: (event) => {
          queue?.recordExternalDispatched('crash', event);
        },
      })
    : null;

  const recentCrashFallback: Array<{ dispatchedAt: number; kind: 'crash'; payload: unknown }> = [];
  const crashReporterWithFallback =
    !queue && sentryDsn
      ? new SentryCrashReporter({
          dsn: sentryDsn,
          platform: 'node',
          release,
          environment,
          defaultTags: {
            surface: 'desktop_main',
            os: process.platform,
            arch: process.arch,
            channel: buildChannel,
          },
          homeDir: homedir(),
          fetchImpl: options.fetchImpl ?? globalThis.fetch,
          now,
          onDispatched: (event) => {
            recentCrashFallback.push({ dispatchedAt: now(), kind: 'crash', payload: event });
            if (recentCrashFallback.length > 20) recentCrashFallback.shift();
          },
        })
      : crashReporter;

  async function syncRuntimeState(): Promise<void> {
    resolveStateSnapshot({ persistIfAllowed: true });
    const diagVerdict = checkGate('diagnostics');
    const crashVerdict = checkGate('crash');

    const diagAllowed = diagVerdict.kind === 'allowed';
    const crashAllowed = crashVerdict.kind === 'allowed';

    if (queue) {
      await queue.setEnabled(diagAllowed);
    }
    if (crashReporterWithFallback) {
      crashReporterWithFallback.setEnabled(crashAllowed);
    }
    options.onSyncCrashReporter?.({
      uploadToServer: Boolean(crashAllowed && sentryDsn),
      minidumpUrl: crashAllowed && sentryDsn ? sentryDsn.minidumpUrl : undefined,
      release: crashAllowed && sentryDsn ? release : undefined,
      environment: crashAllowed && sentryDsn ? environment : undefined,
    });
  }

  function getPublicState(): TelemetryPublicState {
    const { effective } = resolveStateSnapshot();
    const envDisabled = isTelemetryDisabledByEnv(env);
    return {
      configured: Boolean(endpoint),
      sentryConfigured: Boolean(sentryDsn),
      anyConfigured,
      envDisabled,
      regionRestricted,
      diagnosticsEnabled: Boolean(endpoint) && !envDisabled && effective.diagnosticsEnabled,
      diagnosticsCustomized: effective.diagnosticsCustomized,
      crashReportsEnabled: Boolean(sentryDsn) && !envDisabled && effective.crashReportsEnabled,
      crashReportsCustomized: effective.crashReportsCustomized,
      noticeAcknowledged: effective.noticeAcknowledged,
      installIdPreview: anyConfigured ? formatInstallIdPreview(effective.installId) : 'none',
      recentDispatched: queue ? queue.getRecentDispatched() : [...recentCrashFallback],
    };
  }

  async function updatePreferences(patch: {
    diagnosticsEnabled?: boolean;
    crashReportsEnabled?: boolean;
    noticeAcknowledged?: boolean;
  }): Promise<TelemetryPublicState> {
    const prevDiagAllowed = checkGate('diagnostics').kind === 'allowed';
    const parsed = loadParsedPreferences();
    const baseRaw: PersistedTelemetryPreferences = parsed.corrupt
      ? { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false }
      : { ...parsed.preferences };
    const base: PersistedTelemetryPreferences =
      !baseRaw.installId && cachedInstallId
        ? { ...baseRaw, installId: cachedInstallId, installIdCreatedAt: cachedInstallIdCreatedAt }
        : baseRaw;

    const ensured = ensureInstallId(base, now()).preferences;
    cachedInstallId = ensured.installId!;
    cachedInstallIdCreatedAt = ensured.installIdCreatedAt!;
    const next: PersistedTelemetryPreferences = {
      ...ensured,
      ...(typeof patch.diagnosticsEnabled === 'boolean' ? { diagnosticsEnabled: patch.diagnosticsEnabled } : {}),
      ...(typeof patch.crashReportsEnabled === 'boolean' ? { crashReportsEnabled: patch.crashReportsEnabled } : {}),
      ...(typeof patch.noticeAcknowledged === 'boolean' ? { noticeAcknowledged: patch.noticeAcknowledged } : {}),
    };

    // Persist synchronously and immediately apply runtime revocation (aborting
    // in-flight batches and purging disk queue) BEFORE any network notification.
    persistPreferences(next);
    await syncRuntimeState();

    // Best-effort non-blocking opt-out notification with a short 1.5s timeout.
    if (queue && prevDiagAllowed && patch.diagnosticsEnabled === false) {
      void queue.sendFinalEvent(
        {
          name: 'telemetry_preference_changed',
          ts: now(),
          props: { target: 'diagnostics', to: 'off' },
        },
        1_500,
      );
    }

    // If diagnostics was turned ON, record opt-in transition.
    if (queue && !prevDiagAllowed && patch.diagnosticsEnabled === true && checkGate('diagnostics').kind === 'allowed') {
      queue.enqueue({
        name: 'telemetry_preference_changed',
        ts: now(),
        props: { target: 'diagnostics', to: 'on' },
      });
    }

    telemetryLog.info('Updated telemetry preferences', {
      diagnosticsCustomized: typeof next.diagnosticsEnabled === 'boolean',
      crashCustomized: typeof next.crashReportsEnabled === 'boolean',
    });
    return getPublicState();
  }

  async function resetInstallId(): Promise<TelemetryPublicState> {
    const parsed = loadParsedPreferences();
    const base: PersistedTelemetryPreferences = parsed.corrupt
      ? { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false }
      : { ...parsed.preferences };
    const next: PersistedTelemetryPreferences = {
      ...base,
      installId: generateAnonymousInstallId(),
      installIdCreatedAt: now(),
    };
    persistPreferences(next);
    cachedInstallId = next.installId!;
    cachedInstallIdCreatedAt = next.installIdCreatedAt!;
    return getPublicState();
  }

  function recordEvent(rawEvent: unknown): boolean {
    if (!queue) return false;
    if (checkGate('diagnostics').kind !== 'allowed') return false;
    return queue.enqueue(rawEvent);
  }

  function recordActivity(trigger: AppActiveTrigger): boolean {
    if (!queue || checkGate('diagnostics').kind !== 'allowed') return false;
    const event = activityTracker.record(trigger, now());
    if (!event) return false;
    return queue.enqueue(event);
  }

  function recordFeatureUsed(feature: DailyFeatureKey): void {
    if (!queue || checkGate('diagnostics').kind !== 'allowed') return;
    const rollover = dailyFeatureTracker.mark(feature, currentFeatureAppearance(), now());
    if (rollover) {
      if (queue.enqueue(rollover.event)) {
        persistMetadataPatch({ lastFeatureDailyDate: rollover.dateKey });
      }
    }
  }

  function flushDailyFeatures(): boolean {
    if (!queue || checkGate('diagnostics').kind !== 'allowed') return false;
    const emission = dailyFeatureTracker.flush(currentFeatureAppearance(), now());
    if (!emission) return false;
    const enqueued = queue.enqueue(emission.event);
    if (enqueued) {
      persistMetadataPatch({ lastFeatureDailyDate: emission.dateKey });
    }
    return enqueued;
  }

  function recordOnboardingStep(step: OnboardingStepName): boolean {
    if (!queue || checkGate('diagnostics').kind !== 'allowed') return false;
    const result = onboardingTracker.mark(step, now());
    if (!result) return false;
    const enqueued = queue.enqueue(result.event);
    if (enqueued) {
      persistMetadataPatch({ completedOnboardingSteps: result.completedSteps });
    }
    return enqueued;
  }

  function recordPairingOutcome(input: {
    route: 'lan' | 'relay';
    method: 'qr' | 'manual';
    outcome: 'succeeded' | 'failed';
    failCode?: string;
  }): boolean {
    if (!queue || checkGate('diagnostics').kind !== 'allowed') return false;
    const event = buildPairingOutcomeEvent({ ...input, nowMs: now() });
    if (!event) return false;
    return queue.enqueue(event);
  }

  function addBreadcrumb(category: string, message: string, level: 'info' | 'warning' | 'error' = 'info'): void {
    if (!crashReporterWithFallback) return;
    if (checkGate('crash').kind !== 'allowed') return;
    crashReporterWithFallback.addBreadcrumb(category, message, level);
  }

  async function captureException(error: unknown, context: CaptureCrashContext = {}): Promise<boolean> {
    if (!crashReporterWithFallback) return false;
    if (checkGate('crash').kind !== 'allowed') return false;
    return crashReporterWithFallback.captureException(error, context);
  }

  async function captureRendererCrash(input: RendererCrashReportInput): Promise<boolean> {
    if (!crashReporterWithFallback) return false;
    if (checkGate('crash').kind !== 'allowed') return false;
    const err = new Error(input.message || 'Renderer crash');
    if (input.name) err.name = input.name;
    if (input.stack) err.stack = input.stack;
    return crashReporterWithFallback.captureException(err, {
      mechanism: input.mechanism ?? 'renderer.error_boundary',
      handled: false,
      level: 'error',
      errRef: input.errRef ?? 'renderer/ERROR_BOUNDARY',
      tags: { surface: 'desktop_renderer' },
    });
  }

  async function initialize(): Promise<void> {
    await syncRuntimeState();
    const parsed = loadParsedPreferences();
    if (!parsed.corrupt) {
      dailyFeatureTracker.setLastEmittedDateKey(parsed.preferences.lastFeatureDailyDate ?? null);
      onboardingTracker.hydrate(parsed.preferences.completedOnboardingSteps ?? []);
      if (anyConfigured && checkGate('diagnostics').kind === 'allowed') {
        const prevVersion = parsed.preferences.lastSeenAppVersion;
        if (prevVersion !== options.appVersion) {
          const upgradeEvent = detectAppUpgrade({
            prevVersion,
            currentVersion: options.appVersion,
            source: 'native',
            nowMs: now(),
          });
          if (upgradeEvent) {
            recordEvent(upgradeEvent);
          }
          persistMetadataPatch({ lastSeenAppVersion: options.appVersion });
        }
        recordActivity('launch');
        recordOnboardingStep('opened');
      }
    }
  }

  async function flushNow(): Promise<void> {
    await queue?.flushNow();
  }

  async function close(): Promise<void> {
    flushDailyFeatures();
    if (queue) {
      await Promise.race([
        queue.flushNow().catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_500);
          timer.unref?.();
        }),
      ]);
      await queue.close();
    }
    crashReporterWithFallback?.setEnabled(false);
  }

  const ALLOWED_RENDERER_FEATURES = new Set<DailyFeatureKey>(['bot', 'flow', 'groupChat', 'library', 'remoteMobile']);
  const ALLOWED_RENDERER_ONBOARDING = new Set<OnboardingStepName>([
    'opened',
    'model_configured',
    'first_turn_sent',
    'mobile_paired',
  ]);

  const handlers: Handlers = {
    'telemetry.getState': () => getPublicState(),
    'telemetry.updatePreferences': async (input) => {
      const patch: {
        diagnosticsEnabled?: boolean;
        crashReportsEnabled?: boolean;
        noticeAcknowledged?: boolean;
      } = {};
      if (typeof input.diagnosticsEnabled === 'boolean') patch.diagnosticsEnabled = input.diagnosticsEnabled;
      if (typeof input.crashReportsEnabled === 'boolean') patch.crashReportsEnabled = input.crashReportsEnabled;
      if (typeof input.noticeAcknowledged === 'boolean') patch.noticeAcknowledged = input.noticeAcknowledged;
      return updatePreferences(patch);
    },
    'telemetry.resetInstallId': () => resetInstallId(),
    'telemetry.recordRendererEvent': (input) => {
      const kind = typeof input.kind === 'string' ? input.kind : '';
      if (kind === 'interaction') {
        return { recorded: recordActivity('interaction') };
      }
      if (kind === 'feature') {
        const feature = typeof input.feature === 'string' ? (input.feature as DailyFeatureKey) : undefined;
        if (feature && ALLOWED_RENDERER_FEATURES.has(feature)) {
          recordFeatureUsed(feature);
          return { recorded: true };
        }
        return { recorded: false };
      }
      if (kind === 'onboarding') {
        const step = typeof input.step === 'string' ? (input.step as OnboardingStepName) : undefined;
        if (step && ALLOWED_RENDERER_ONBOARDING.has(step)) {
          return { recorded: recordOnboardingStep(step) };
        }
        return { recorded: false };
      }
      return { recorded: false };
    },
    'telemetry.reportRendererCrash': async (input) => {
      const message = typeof input.message === 'string' ? input.message : 'Renderer error';
      const sent = await captureRendererCrash({
        name: typeof input.name === 'string' ? input.name : undefined,
        message,
        stack: typeof input.stack === 'string' ? input.stack : undefined,
        mechanism: typeof input.mechanism === 'string' ? input.mechanism : undefined,
        errRef: typeof input.errRef === 'string' ? input.errRef : undefined,
      });
      return { sent };
    },
    'telemetry.openPolicy': async () => {
      if (options.openExternalUrl) {
        await options.openExternalUrl(TELEMETRY_POLICY_URL);
        return { opened: true };
      }
      return { opened: false };
    },
  };

  return {
    initialize,
    close,
    getPublicState,
    updatePreferences,
    resetInstallId,
    recordEvent,
    recordActivity,
    recordFeatureUsed,
    flushDailyFeatures,
    recordOnboardingStep,
    recordPairingOutcome,
    flushNow,
    addBreadcrumb,
    captureException,
    captureRendererCrash,
    handlers,
  };
}
