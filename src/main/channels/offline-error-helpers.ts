import { resolveLocale, type SupportedLocale } from '@tidehand/i18n';
import { translateForMain, type MainStaticKey } from '@tidehand/i18n/main';
import { HostError, type Item, type RunErrorDetail, type Store } from '../../shared/host';
import { isReasoningDominatedOutputLimit } from '../../shared/models/output-limit';
import { STORE_TABLES } from '../../shared/store-tables';

export type ImFailureCategory =
  | 'host_offline'
  | 'connection_disabled'
  | 'auth_required'
  | 'rate_limited'
  | 'timeout'
  | 'model_unavailable'
  | 'provider_failed'
  | 'start_failed'
  | 'generic';

const HOST_OFFLINE_CODES = new Set([
  'HOST_OFFLINE',
  'REMOTE_HOST_OFFLINE',
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_OFFLINE',
  'REMOTE_UNREACHABLE',
  'PEER_OFFLINE',
  'LINK_NOT_OPEN',
]);

const CONNECTION_DISABLED_CODES = new Set([
  'CONNECTION_DISABLED',
  'MODEL_CONNECTION_DISABLED',
  'MODEL_ACCOUNT_PAUSED',
  'MODEL_ACCESS_REVOKED',
  'REMOTE_ACCESS_REVOKED',
  'ACCESS_REVOKED',
  'DEVICE_REVOKED',
  'DEVICE_DISABLED',
  'REMOTE_DISABLED',
]);

const AUTH_REQUIRED_CODES = new Set([
  'CONNECTION_AUTH_REQUIRED',
  'MODEL_AUTH_REQUIRED',
  'MODEL_AUTH_FAILED',
  'MODEL_ACCOUNT_CHANGED',
  'MODEL_LOCAL_ACCOUNT_MISSING',
  'MODEL_LOCAL_ACCOUNT_REAUTHORIZE',
  'UNAUTHORIZED',
]);

const RATE_LIMITED_CODES = new Set([
  'MODEL_RATE_LIMITED',
  'MODEL_QUOTA_EXHAUSTED',
  'MODEL_QUOTA_BELOW_RESERVE',
  'MODEL_PAYMENT_REQUIRED',
  'MODEL_CREDITS_DISABLED',
  'MODEL_CONCURRENCY_LIMIT',
  'RATE_LIMITED',
]);

const TIMEOUT_CODES = new Set(['MODEL_PROTOCOL_TIMEOUT', 'MODEL_TIMEOUT', 'RPC_TIMEOUT', 'REMOTE_TIMEOUT', 'TIMEOUT']);

const MODEL_UNAVAILABLE_CODES = new Set([
  'MODEL_UNAVAILABLE',
  'MODEL_NOT_FOUND',
  'MODEL_ROUTE_UNAVAILABLE',
  'MODEL_DISABLED',
  'MODEL_UNVERIFIED',
  'MODEL_RUNTIME_MISSING',
  'MODEL_CONNECTION_MISSING',
  'MODEL_SOURCE_INCOMPATIBLE',
  'MODEL_TOOLS_UNVERIFIED',
  'MODEL_EFFORT_UNAVAILABLE',
  'MODEL_FAST_UNAVAILABLE',
  'NO_MODEL_CONFIGURED',
]);

const PROVIDER_FAILED_CODES = new Set([
  'MODEL_PROVIDER_FAILED',
  'MODEL_OUTPUT_TRUNCATED',
  'MODEL_CONTENT_FILTERED',
  'MODEL_STREAM_INTERRUPTED',
  'MODEL_OVERLOADED',
  'UPSTREAM_OVERLOADED',
  'PROVIDER_ERROR',
  'EXECUTION_FAILED',
  'MODEL_PROTOCOL_ERROR',
]);

const CATEGORY_TO_MESSAGE_KEY: Record<ImFailureCategory, MainStaticKey> = {
  host_offline: 'main.im.error.hostOffline',
  connection_disabled: 'main.im.error.connectionDisabled',
  auth_required: 'main.im.error.authRequired',
  rate_limited: 'main.im.error.rateLimited',
  timeout: 'main.im.error.timeout',
  model_unavailable: 'main.im.error.modelUnavailable',
  provider_failed: 'main.im.error.providerFailed',
  start_failed: 'main.im.error.startFailed',
  generic: 'main.im.error.generic',
};

const KNOWN_ERROR_CODE_SETS: ReadonlyArray<{ codes: ReadonlySet<string>; category: ImFailureCategory }> = [
  { codes: HOST_OFFLINE_CODES, category: 'host_offline' },
  { codes: CONNECTION_DISABLED_CODES, category: 'connection_disabled' },
  { codes: AUTH_REQUIRED_CODES, category: 'auth_required' },
  { codes: RATE_LIMITED_CODES, category: 'rate_limited' },
  { codes: TIMEOUT_CODES, category: 'timeout' },
  { codes: MODEL_UNAVAILABLE_CODES, category: 'model_unavailable' },
  { codes: PROVIDER_FAILED_CODES, category: 'provider_failed' },
];

function isKnownImErrorCode(code: string): boolean {
  return KNOWN_ERROR_CODE_SETS.some((entry) => entry.codes.has(code));
}

const EMBEDDED_CODE_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;

function extractCodeFromString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed)) return trimmed;
  let firstMatch: string | undefined;
  for (const match of trimmed.matchAll(EMBEDDED_CODE_RE)) {
    const token = match[1];
    if (!token) continue;
    if (!firstMatch) firstMatch = token;
    if (isKnownImErrorCode(token)) return token;
  }
  return firstMatch;
}

/**
 * Extracts a normalized uppercase internal error code from a string, HostError,
 * nested `{ error: { code } }`, or unknown thrown error without leaking raw details.
 */
export function extractImErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  if (error instanceof HostError && typeof error.code === 'string' && error.code.trim()) {
    return error.code.trim().toUpperCase();
  }
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; error?: unknown; message?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && record.code.trim()) {
      return record.code.trim().toUpperCase();
    }
    if (record.error !== undefined) {
      const fromError = extractImErrorCode(record.error, depth + 1);
      if (fromError) return fromError;
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      const fromMessage = extractCodeFromString(record.message);
      if (fromMessage) return fromMessage;
    }
    if (record.cause !== undefined) {
      return extractImErrorCode(record.cause, depth + 1);
    }
    return undefined;
  }
  if (typeof error !== 'string') return undefined;
  return extractCodeFromString(error);
}

/**
 * Classifies an error code or raw runtime failure text into a concise IM failure category.
 */
export function classifyImFailure(error: unknown, phase: 'start' | 'finish' = 'finish'): ImFailureCategory {
  const code = extractImErrorCode(error);
  if (code) {
    if (HOST_OFFLINE_CODES.has(code)) return 'host_offline';
    if (CONNECTION_DISABLED_CODES.has(code)) return 'connection_disabled';
    if (AUTH_REQUIRED_CODES.has(code)) return 'auth_required';
    if (RATE_LIMITED_CODES.has(code)) return 'rate_limited';
    if (TIMEOUT_CODES.has(code)) return 'timeout';
    if (MODEL_UNAVAILABLE_CODES.has(code)) return 'model_unavailable';
    if (PROVIDER_FAILED_CODES.has(code)) return 'provider_failed';
  }

  const rawText =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : '';
  const lower = rawText.toLowerCase();
  if (lower) {
    if (/\b(offline|unreachable|econnrefused|ehostunreach|link_not_open)\b/.test(lower)) return 'host_offline';
    if (/\b(revoked|disabled|paused)\b/.test(lower)) return 'connection_disabled';
    if (/\b(unauthorized|auth_required|re-?auth|sign in|login required|401)\b/.test(lower)) return 'auth_required';
    if (/\b(rate limit|quota|429|too many requests|credits|billing|402)\b/.test(lower)) return 'rate_limited';
    if (/\b(timeout|timed out|etimedout|504)\b/.test(lower)) return 'timeout';
    if (/\b(model.*unavailable|model_not_found|no model)\b/.test(lower)) return 'model_unavailable';
    if (/\b(overloaded|502|503|529|provider.*failed)\b/.test(lower)) return 'provider_failed';
  }

  return phase === 'start' ? 'start_failed' : 'generic';
}

/**
 * Resolves the active TideHand host locale from the persistent settings store.
 */
export function resolveHostLocale(store: Store): SupportedLocale {
  const stored = store.get<Item & { language?: string }>(STORE_TABLES.settings, 'desktop');
  return resolveLocale(stored?.language);
}

/**
 * Formats a concise, human-readable localized IM failure notice with actionable
 * next steps while never exposing raw internal error codes or stack traces.
 */
export function formatImFailureNotice(params: {
  error: unknown;
  errorDetail?: RunErrorDetail;
  locale?: SupportedLocale;
  store?: Store;
  phase?: 'start' | 'finish';
  targetLabel?: string;
}): string {
  const locale = params.locale ?? (params.store ? resolveHostLocale(params.store) : 'en');
  const code = extractImErrorCode(params.error);
  const t = translateForMain(locale);
  const body =
    code === 'MODEL_OUTPUT_TRUNCATED' && isReasoningDominatedOutputLimit(params.errorDetail?.outputLimit)
      ? t('main.im.error.outputTruncatedReasoning')
      : t(CATEGORY_TO_MESSAGE_KEY[classifyImFailure(params.error, params.phase ?? 'finish')]);
  const label = params.targetLabel?.trim();
  if (!label) return body;
  return `[${label}] ${body}`;
}
