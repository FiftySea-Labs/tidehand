/**
 * Override-only telemetry preference model and three-state consent gate.
 *
 * Key invariants:
 * - Persisted storage records ONLY explicit user overrides so future default
 *   changes reach users who have not customized a toggle.
 * - Any corrupt or unparseable persisted file fails CLOSED (both toggles OFF)
 *   so a previously opted-out user is never silently flipped back ON.
 * - Three-state gate (`allowed` | `denied` | `unknown`): explicit `denied`
 *   triggers immediate queue purge, whereas transient `unknown` (early-startup
 *   read error) pauses sending without destroying pending state.
 */

import { generateAnonymousInstallId, isInstallIdExpired, isValidInstallId } from './install-id';

export type TelemetryChannel = 'diagnostics' | 'crash';

export interface PersistedTelemetryPreferences {
  version: 1;
  /** User explicit override for Layer B+C anonymous diagnostics & usage. Absent = follow region default. */
  diagnosticsEnabled?: boolean;
  /** User explicit override for Layer A crash reports. Absent = default false (explicit opt-in). */
  crashReportsEnabled?: boolean;
  /** Whether the user has dismissed the one-time non-blocking onboarding notice. */
  noticeAcknowledged?: boolean;
  /** Anonymous UUIDv4 rotated every 180 days. */
  installId?: string;
  installIdCreatedAt?: number;
  /** Last observed native app version for `app_upgraded` detection. */
  lastSeenAppVersion?: string;
  /** Last observed mobile OTA update ID for OTA `app_upgraded` detection. */
  lastSeenOtaId?: string;
  /** Deduplicated onboarding milestones already emitted for this install. */
  completedOnboardingSteps?: string[];
  /** Local YYYY-MM-DD date key of the last emitted `feature_used_daily` bitmap. */
  lastFeatureDailyDate?: string;
}

export interface ParsedPreferencesResult {
  preferences: PersistedTelemetryPreferences;
  /** True when a record existed on disk/storage but failed validation (fail-closed). */
  corrupt: boolean;
  /** True when a record existed on disk/storage. */
  stored: boolean;
}

export interface EffectiveTelemetryPreferences {
  diagnosticsEnabled: boolean;
  diagnosticsCustomized: boolean;
  crashReportsEnabled: boolean;
  crashReportsCustomized: boolean;
  noticeAcknowledged: boolean;
  regionRestricted: boolean;
  installId: string;
  installIdCreatedAt: number;
  corrupt: boolean;
}

export type GateVerdict =
  | { kind: 'allowed' }
  | {
      kind: 'denied';
      reason:
        | 'not-configured'
        | 'env-disabled'
        | 'corrupt-preferences'
        | 'user-disabled'
        | 'region-default-off'
        | 'crash-opt-in-off';
    }
  | { kind: 'unknown' };

export interface TelemetryGateDeps {
  isConfigured(channel: TelemetryChannel): boolean;
  isEnvDisabled(): boolean;
  readPreferences(): ParsedPreferencesResult;
  isRegionRestricted(): boolean;
}

export function createEmptyPreferences(): PersistedTelemetryPreferences {
  return { version: 1 };
}

const SAFE_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_TRACKED_VERSION_RE = /^[0-9A-Za-z._-]{1,40}$/;
const ALLOWED_ONBOARDING_STEP_SET = new Set(['opened', 'model_configured', 'first_turn_sent', 'mobile_paired']);

function sanitizeOnboardingSteps(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && ALLOWED_ONBOARDING_STEP_SET.has(item) && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parses serialized preference JSON. Malformed existing data fails CLOSED.
 */
export function parsePersistedPreferences(raw: string | null | undefined): ParsedPreferencesResult {
  if (raw === null || raw === undefined) {
    return { preferences: createEmptyPreferences(), corrupt: false, stored: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        preferences: { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false },
        corrupt: true,
        stored: true,
      };
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.diagnosticsEnabled !== undefined && typeof rec.diagnosticsEnabled !== 'boolean') {
      return {
        preferences: { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false },
        corrupt: true,
        stored: true,
      };
    }
    if (rec.crashReportsEnabled !== undefined && typeof rec.crashReportsEnabled !== 'boolean') {
      return {
        preferences: { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false },
        corrupt: true,
        stored: true,
      };
    }
    const completedOnboardingSteps = sanitizeOnboardingSteps(rec.completedOnboardingSteps);
    const prefs: PersistedTelemetryPreferences = {
      version: 1,
      ...(typeof rec.diagnosticsEnabled === 'boolean' ? { diagnosticsEnabled: rec.diagnosticsEnabled } : {}),
      ...(typeof rec.crashReportsEnabled === 'boolean' ? { crashReportsEnabled: rec.crashReportsEnabled } : {}),
      ...(rec.noticeAcknowledged === true ? { noticeAcknowledged: true } : {}),
      ...(isValidInstallId(rec.installId) ? { installId: rec.installId } : {}),
      ...(typeof rec.installIdCreatedAt === 'number' && Number.isFinite(rec.installIdCreatedAt)
        ? { installIdCreatedAt: rec.installIdCreatedAt }
        : {}),
      ...(typeof rec.lastSeenAppVersion === 'string' && SAFE_TRACKED_VERSION_RE.test(rec.lastSeenAppVersion)
        ? { lastSeenAppVersion: rec.lastSeenAppVersion }
        : {}),
      ...(typeof rec.lastSeenOtaId === 'string' && SAFE_TRACKED_VERSION_RE.test(rec.lastSeenOtaId)
        ? { lastSeenOtaId: rec.lastSeenOtaId }
        : {}),
      ...(completedOnboardingSteps ? { completedOnboardingSteps } : {}),
      ...(typeof rec.lastFeatureDailyDate === 'string' && SAFE_DATE_KEY_RE.test(rec.lastFeatureDailyDate)
        ? { lastFeatureDailyDate: rec.lastFeatureDailyDate }
        : {}),
    };
    return { preferences: prefs, corrupt: false, stored: true };
  } catch {
    return {
      preferences: { version: 1, diagnosticsEnabled: false, crashReportsEnabled: false },
      corrupt: true,
      stored: true,
    };
  }
}

/**
 * Serializes ONLY explicit overrides and install metadata.
 */
export function serializePersistedPreferences(prefs: PersistedTelemetryPreferences): string {
  const completedOnboardingSteps = sanitizeOnboardingSteps(prefs.completedOnboardingSteps);
  const payload: PersistedTelemetryPreferences = {
    version: 1,
    ...(typeof prefs.diagnosticsEnabled === 'boolean' ? { diagnosticsEnabled: prefs.diagnosticsEnabled } : {}),
    ...(typeof prefs.crashReportsEnabled === 'boolean' ? { crashReportsEnabled: prefs.crashReportsEnabled } : {}),
    ...(prefs.noticeAcknowledged === true ? { noticeAcknowledged: true } : {}),
    ...(isValidInstallId(prefs.installId) ? { installId: prefs.installId } : {}),
    ...(typeof prefs.installIdCreatedAt === 'number' && Number.isFinite(prefs.installIdCreatedAt)
      ? { installIdCreatedAt: prefs.installIdCreatedAt }
      : {}),
    ...(typeof prefs.lastSeenAppVersion === 'string' && SAFE_TRACKED_VERSION_RE.test(prefs.lastSeenAppVersion)
      ? { lastSeenAppVersion: prefs.lastSeenAppVersion }
      : {}),
    ...(typeof prefs.lastSeenOtaId === 'string' && SAFE_TRACKED_VERSION_RE.test(prefs.lastSeenOtaId)
      ? { lastSeenOtaId: prefs.lastSeenOtaId }
      : {}),
    ...(completedOnboardingSteps ? { completedOnboardingSteps } : {}),
    ...(typeof prefs.lastFeatureDailyDate === 'string' && SAFE_DATE_KEY_RE.test(prefs.lastFeatureDailyDate)
      ? { lastFeatureDailyDate: prefs.lastFeatureDailyDate }
      : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Ensures a valid, non-expired anonymous install ID exists on the preferences record.
 * Returns `{ preferences, rotated }` so callers persist when rotated.
 */
export function ensureInstallId(
  prefs: PersistedTelemetryPreferences,
  nowMs: number = Date.now(),
): { preferences: PersistedTelemetryPreferences; rotated: boolean } {
  if (isValidInstallId(prefs.installId) && !isInstallIdExpired(prefs.installIdCreatedAt, nowMs)) {
    return { preferences: prefs, rotated: false };
  }
  return {
    preferences: {
      ...prefs,
      installId: generateAnonymousInstallId(),
      installIdCreatedAt: nowMs,
    },
    rotated: true,
  };
}

/**
 * Resolves effective runtime settings by combining persisted overrides with
 * TideHand's tiered region-aware defaults:
 * - Layer B+C (`diagnostics`): ON outside EEA/UK/CH, OFF inside EEA/UK/CH
 * - Layer A (`crash`): OFF everywhere (explicit opt-in)
 */
export function resolveEffectivePreferences(
  parsed: ParsedPreferencesResult,
  options: { regionRestricted: boolean; nowMs?: number },
): EffectiveTelemetryPreferences {
  const nowMs = options.nowMs ?? Date.now();
  const ensured = ensureInstallId(parsed.preferences, nowMs).preferences;
  if (parsed.corrupt) {
    return {
      diagnosticsEnabled: false,
      diagnosticsCustomized: false,
      crashReportsEnabled: false,
      crashReportsCustomized: false,
      noticeAcknowledged: Boolean(ensured.noticeAcknowledged),
      regionRestricted: options.regionRestricted,
      installId: ensured.installId!,
      installIdCreatedAt: ensured.installIdCreatedAt!,
      corrupt: true,
    };
  }
  const diagnosticsCustomized = typeof ensured.diagnosticsEnabled === 'boolean';
  const crashReportsCustomized = typeof ensured.crashReportsEnabled === 'boolean';
  return {
    diagnosticsEnabled: diagnosticsCustomized ? ensured.diagnosticsEnabled! : !options.regionRestricted,
    diagnosticsCustomized,
    crashReportsEnabled: crashReportsCustomized ? ensured.crashReportsEnabled! : false,
    crashReportsCustomized,
    noticeAcknowledged: Boolean(ensured.noticeAcknowledged),
    regionRestricted: options.regionRestricted,
    installId: ensured.installId!,
    installIdCreatedAt: ensured.installIdCreatedAt!,
    corrupt: false,
  };
}

/**
 * Evaluates whether a given telemetry channel (`diagnostics` or `crash`) is allowed to emit.
 */
export function evaluateTelemetryGate(channel: TelemetryChannel, deps: TelemetryGateDeps): GateVerdict {
  if (!deps.isConfigured(channel)) {
    return { kind: 'denied', reason: 'not-configured' };
  }
  if (deps.isEnvDisabled()) {
    return { kind: 'denied', reason: 'env-disabled' };
  }

  let parsed: ParsedPreferencesResult;
  try {
    parsed = deps.readPreferences();
  } catch {
    return { kind: 'unknown' };
  }

  if (parsed.corrupt) {
    return { kind: 'denied', reason: 'corrupt-preferences' };
  }

  if (channel === 'crash') {
    if (parsed.preferences.crashReportsEnabled === true) {
      return { kind: 'allowed' };
    }
    if (parsed.preferences.crashReportsEnabled === false) {
      return { kind: 'denied', reason: 'user-disabled' };
    }
    return { kind: 'denied', reason: 'crash-opt-in-off' };
  }

  if (parsed.preferences.diagnosticsEnabled === true) {
    return { kind: 'allowed' };
  }
  if (parsed.preferences.diagnosticsEnabled === false) {
    return { kind: 'denied', reason: 'user-disabled' };
  }
  if (deps.isRegionRestricted()) {
    return { kind: 'denied', reason: 'region-default-off' };
  }
  return { kind: 'allowed' };
}
