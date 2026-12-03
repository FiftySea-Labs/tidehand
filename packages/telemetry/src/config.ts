/**
 * Compile-time telemetry target parsing, host pinning, and environment kill-switches.
 *
 * Security invariants:
 * - Fail-closed: any missing, malformed, or untrusted URL/DSN resolves to `null`,
 *   silently disabling outbound reporting (0 bytes emitted).
 * - Host pinning prevents accidental misconfiguration or injection from diverting
 *   telemetry or crash payloads to untrusted third-party domains.
 * - Standard `DO_NOT_TRACK=1` and `TIDEHAND_TELEMETRY_DISABLED=1` kill-switches
 *   always override all other preferences.
 */

export type TelemetryEnvironment = 'production' | 'staging' | 'development';

export interface ParsedTelemetryEndpoint {
  readonly url: string;
  readonly host: string;
  readonly isLoopback: boolean;
}

export interface ParsedSentryDsn {
  readonly raw: string;
  readonly host: string;
  readonly publicKey: string;
  readonly projectId: string;
  readonly envelopeUrl: string;
  readonly minidumpUrl: string;
  readonly authHeader: string;
  readonly isLoopback: boolean;
}

export interface TelemetryTargetValidationOptions {
  /** Allow `http://127.0.0.1:<port>` loopback capture endpoints strictly in local dev/tests. */
  allowLoopbackDev?: boolean;
}

const TRUSTED_TELEMETRY_ENDPOINT_RE = /^https:\/\/telemetry(?:-staging)?\.tidehand\.app\/v1\/ingest$/;
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d{2,5}(\/[A-Za-z0-9_./-]*)?$/;
const TRUSTED_SENTRY_HOST_RE =
  /^(?:[a-z0-9-]+\.ingest(?:\.[a-z]{2})?\.sentry\.io|sentry(?:-staging)?\.tidehand\.app)$/i;
const SENTRY_KEY_RE = /^[a-f0-9]{16,64}$/i;
const SENTRY_PROJECT_RE = /^\d{1,20}$/;

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * Checks standard environment kill-switches (`DO_NOT_TRACK` and `TIDEHAND_TELEMETRY_DISABLED`).
 */
export function isTelemetryDisabledByEnv(env?: Record<string, string | undefined>): boolean {
  if (!env) return false;
  return isTruthyFlag(env.DO_NOT_TRACK) || isTruthyFlag(env.TIDEHAND_TELEMETRY_DISABLED);
}

/**
 * Parses and validates the telemetry ingest endpoint. Returns `null` on any invalid or untrusted input.
 */
export function parseTelemetryEndpoint(
  raw: string | undefined | null,
  options: TelemetryTargetValidationOptions = {},
): ParsedTelemetryEndpoint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (TRUSTED_TELEMETRY_ENDPOINT_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return { url: trimmed, host: parsed.host, isLoopback: false };
    } catch {
      return null;
    }
  }

  if (options.allowLoopbackDev && LOOPBACK_URL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return { url: trimmed, host: parsed.host, isLoopback: true };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Parses and validates a Sentry-compatible DSN (compatible with both Sentry Cloud and self-hosted GlitchTip).
 * Derives standard Envelope v4 and Crashpad Minidump upload URLs.
 */
export function parseSentryDsn(
  raw: string | undefined | null,
  options: TelemetryTargetValidationOptions = {},
): ParsedSentryDsn | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const isLoopback =
    Boolean(options.allowLoopbackDev) &&
    parsed.protocol === 'http:' &&
    parsed.hostname === '127.0.0.1' &&
    Boolean(parsed.port);

  if (!isLoopback) {
    if (parsed.protocol !== 'https:') return null;
    if (!TRUSTED_SENTRY_HOST_RE.test(parsed.hostname)) return null;
  }

  const publicKey = parsed.username;
  if (!SENTRY_KEY_RE.test(publicKey)) return null;

  const pathParts = parsed.pathname.split('/').filter(Boolean);
  if (pathParts.length === 0) return null;
  const projectId = pathParts.at(-1) ?? '';
  if (!SENTRY_PROJECT_RE.test(projectId)) return null;
  const prefixParts = pathParts.slice(0, -1);
  const pathPrefix = prefixParts.length > 0 ? `/${prefixParts.join('/')}` : '';
  const origin = `${parsed.protocol}//${parsed.host}`;

  return {
    raw: trimmed,
    host: parsed.host,
    publicKey,
    projectId,
    envelopeUrl: `${origin}${pathPrefix}/api/${projectId}/envelope/`,
    minidumpUrl: `${origin}${pathPrefix}/api/${projectId}/minidump/?sentry_key=${publicKey}`,
    authHeader: `Sentry sentry_version=7, sentry_client=tidehand-telemetry/1.0, sentry_key=${publicKey}`,
    isLoopback,
  };
}

export function normalizeTelemetryEnvironment(raw: string | undefined | null): TelemetryEnvironment {
  const lower = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (lower === 'production' || lower === 'prod') return 'production';
  if (lower === 'staging' || lower === 'stage' || lower === 'beta') return 'staging';
  return 'development';
}
