import { HostError } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import { summarizeProxyError } from './pi-proxy-helpers';

export const MAX_TRANSIENT_STEP_RETRIES = 2;
export const MAX_TRANSIENT_RUN_RETRIES = 3;
export const TRANSIENT_RETRY_BASE_DELAYS_MS = [1_500, 3_500] as const;

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

const NON_RETRYABLE_ERROR_RE =
  /\b(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT)\w*|Proxy response \((?:403|407)\)|Proxy Authentication Required|SOCKS5 (?:username\/password authentication failed|proxy rejected offered authentication|proxy requested username\/password authentication|CONNECT rejected: connection not allowed)/iu;

const SPECIFIC_TRANSIENT_MESSAGE_RE =
  /(?:net::)?ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_INTERNET_DISCONNECTED|ERR_TIMED_OUT|\b(?:ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED)\b|socket hang up|socket connection was closed|other side closed|premature close|network error|upstream stream (?:error|interrupted)|stream interrupted|stream idle timeout/iu;

const GENERIC_TRANSIENT_WRAPPER_RE = /^(?:fetch failed|terminated)\.?$/iu;

function readStringField(obj: unknown, key: string): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Returns true when an error was tagged as a refused local loopback outbound proxy.
 */
export function isLocalProxyUnreachableError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if (readStringField(current, 'code') === 'LOCAL_PROXY_UNREACHABLE') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Classifies whether an upstream connect/stream error represents a transient
 * network or transport interruption eligible for bounded single-step retry.
 */
export function isTransientUpstreamStreamError(error: unknown): boolean {
  if (!error || error instanceof HostError) return false;
  if (isLocalProxyUnreachableError(error)) return false;

  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  let matchedTransient = false;
  let steps = 0;

  while (queue.length > 0 && steps < 16) {
    steps += 1;
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);

    if (typeof current === 'string') {
      if (NON_RETRYABLE_ERROR_RE.test(current)) return false;
      if (SPECIFIC_TRANSIENT_MESSAGE_RE.test(current) || GENERIC_TRANSIENT_WRAPPER_RE.test(current.trim())) {
        matchedTransient = true;
      }
      continue;
    }
    if (typeof current !== 'object') continue;

    const name = readStringField(current, 'name');
    const code = readStringField(current, 'code');
    const message = readStringField(current, 'message');

    if (name === 'AbortError' || code === 'ABORT_ERR') return false;
    if (code === 'ECONNREFUSED') return false;
    if ((code && NON_RETRYABLE_ERROR_RE.test(code)) || (message && NON_RETRYABLE_ERROR_RE.test(message))) {
      return false;
    }

    const cause = (current as { cause?: unknown }).cause;
    const errors = (current as { errors?: unknown }).errors;
    const hasNested = cause !== undefined || (Array.isArray(errors) && errors.length > 0);

    if (code && TRANSIENT_ERROR_CODES.has(code)) {
      matchedTransient = true;
    } else if (message && SPECIFIC_TRANSIENT_MESSAGE_RE.test(message)) {
      matchedTransient = true;
    } else if (!hasNested && message && GENERIC_TRANSIENT_WRAPPER_RE.test(message.trim())) {
      matchedTransient = true;
    }

    if (cause !== undefined) queue.push(cause);
    if (Array.isArray(errors)) {
      for (const nested of errors) queue.push(nested);
    }
  }

  return matchedTransient;
}

/**
 * Computes a bounded jittered backoff delay for a transient single-step retry.
 */
export function computeTransientRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const index = Math.max(0, Math.min(TRANSIENT_RETRY_BASE_DELAYS_MS.length - 1, attempt - 1));
  const base = TRANSIENT_RETRY_BASE_DELAYS_MS[index] ?? 3_500;
  const jitterFactor = 1 + (random() * 2 - 1) * 0.2;
  return Math.max(500, Math.min(5_000, Math.round(base * jitterFactor)));
}

/**
 * Sleeps for `delayMs` while resolving/rejecting immediately if `signal` aborts.
 */
export function waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type PiProxyFaultSource = 'upstream_connect_error' | 'upstream_stream_error' | 'loopback_client_closed';

export interface PiProxyStreamFailureClassification {
  faultSource: PiProxyFaultSource;
  providerError: string;
  rejectionProven: boolean;
  grantTransientRetry: boolean;
  reason: string;
  protocolMessage: string;
  errorName?: string;
  errorCode?: string;
  causeCode?: string;
  errorSummary: string;
  retryAttempts?: number;
}

/**
 * Classifies a non-aborted upstream connect/stream failure inside `piProxy`
 * into structured error codes, retry authorization, and redacted diagnostics.
 */
export function classifyPiProxyStreamFailure(params: {
  streamStage: 'upstream_connect' | 'upstream_stream';
  firstStreamFault?: 'upstream_stream_error' | 'loopback_client_closed';
  upstreamStreamError?: unknown;
  caughtError: unknown;
  responseDestroyed: boolean;
  accepted: boolean;
  emittedToolCall: boolean;
  emittedServerToolUse?: boolean;
  stepToolDispatched?: boolean;
  emittedVisibleText?: boolean;
  inFlightToolCalls: number;
  transientStepRetries: number;
  transientRunRetries: number;
  bytesForwarded: number;
}): PiProxyStreamFailureClassification {
  const faultSource: PiProxyFaultSource =
    params.streamStage === 'upstream_connect'
      ? 'upstream_connect_error'
      : (params.firstStreamFault ??
        (params.upstreamStreamError !== undefined
          ? 'upstream_stream_error'
          : params.responseDestroyed
            ? 'loopback_client_closed'
            : 'upstream_stream_error'));
  const primaryError = params.upstreamStreamError ?? params.caughtError;
  const summary = summarizeProxyError(primaryError);
  const localProxyUnreachable = isLocalProxyUnreachableError(primaryError);
  // Incomplete client-side `tool_use` SSE declarations are buffered by the SDK and never executed
  // when the stream aborts before completion; only remote server-side tools (`server_tool_use` /
  // `mcp_tool_use`), actual `/tool` dispatches during this step, in-flight tool calls, legacy
  // callers passing only `emittedToolCall: true`, or a closed loopback client carry unconfirmed
  // side effects.
  const legacyToolSideEffect =
    params.emittedServerToolUse === undefined &&
    params.stepToolDispatched === undefined &&
    params.emittedToolCall === true;
  const hasUnconfirmedSideEffect =
    params.emittedServerToolUse === true ||
    params.stepToolDispatched === true ||
    legacyToolSideEffect ||
    params.inFlightToolCalls > 0 ||
    faultSource === 'loopback_client_closed';
  const isPureTransientStreamBreak =
    faultSource === 'upstream_stream_error' &&
    !localProxyUnreachable &&
    !hasUnconfirmedSideEffect &&
    isTransientUpstreamStreamError(primaryError);
  const isTransientAcceptedConnectBreak =
    faultSource === 'upstream_connect_error' &&
    params.accepted &&
    !localProxyUnreachable &&
    !hasUnconfirmedSideEffect &&
    isTransientUpstreamStreamError(primaryError);

  const providerError = localProxyUnreachable
    ? 'MODEL_ENDPOINT_FAILED'
    : isPureTransientStreamBreak || isTransientAcceptedConnectBreak
      ? 'MODEL_STREAM_INTERRUPTED'
      : 'EXECUTION_UNKNOWN';
  const rejectionProven = localProxyUnreachable && !params.accepted;
  const grantTransientRetry =
    isPureTransientStreamBreak &&
    !params.emittedVisibleText &&
    params.transientStepRetries < MAX_TRANSIENT_STEP_RETRIES &&
    params.transientRunRetries < MAX_TRANSIENT_RUN_RETRIES;

  const codeTag = summary.causeCode ?? summary.errorCode ?? summary.errorName;
  const retryTag =
    (isPureTransientStreamBreak || isTransientAcceptedConnectBreak) && params.transientRunRetries > 0
      ? `, after ${params.transientRunRetries} ${params.transientRunRetries === 1 ? 'retry' : 'retries'}`
      : '';
  const rawReason = localProxyUnreachable
    ? 'LOCAL_PROXY_UNREACHABLE'
    : faultSource === 'upstream_connect_error'
      ? codeTag
        ? `UPSTREAM_CONNECT_FAILED (${codeTag}${retryTag})`
        : retryTag
          ? `UPSTREAM_CONNECT_FAILED (${retryTag.slice(2)})`
          : 'UPSTREAM_CONNECT_FAILED'
      : faultSource === 'loopback_client_closed'
        ? codeTag
          ? `LOOPBACK_STREAM_CLOSED (${codeTag})`
          : 'LOOPBACK_STREAM_CLOSED'
        : codeTag
          ? `UPSTREAM_STREAM_INTERRUPTED (${codeTag}${retryTag})`
          : retryTag
            ? `UPSTREAM_STREAM_INTERRUPTED (${retryTag.slice(2)})`
            : 'UPSTREAM_STREAM_INTERRUPTED';
  const reason = redactText(rawReason, { maxLength: 256 });
  const protocolMessage = redactText(
    localProxyUnreachable
      ? summary.summary
      : faultSource === 'upstream_connect_error'
        ? `Upstream model request failed before response headers: ${summary.summary}`
        : faultSource === 'loopback_client_closed'
          ? `Model stream closed before completion (${params.bytesForwarded} bytes forwarded): ${summary.summary}`
          : `Upstream stream interrupted before completion (${params.bytesForwarded} bytes forwarded): ${summary.summary}`,
    { maxLength: 512 },
  );

  return {
    faultSource,
    providerError,
    rejectionProven,
    grantTransientRetry,
    reason,
    protocolMessage,
    ...(summary.errorName ? { errorName: summary.errorName } : {}),
    ...(summary.errorCode ? { errorCode: summary.errorCode } : {}),
    ...(summary.causeCode ? { causeCode: summary.causeCode } : {}),
    errorSummary: summary.summary,
    ...(params.transientRunRetries > 0 ? { retryAttempts: params.transientRunRetries } : {}),
  };
}

/**
 * Formats structured diagnostic log fields for a classified `piProxy` interruption.
 */
export function buildPiProxyFailureLogData(
  classified: PiProxyStreamFailureClassification,
  ctx: {
    stage: 'upstream_connect' | 'upstream_stream';
    providerError?: string;
    protocol: string;
    modelId: string;
    accepted: boolean;
    upstreamStatus?: number;
    upstreamTerminated: boolean;
    emittedToolCall: boolean;
    emittedServerToolUse?: boolean;
    stepToolDispatched?: boolean;
    emittedVisibleText: boolean;
    inFlightToolCalls: number;
    transientRetryPending: boolean;
    transientStepRetries: number;
    transientRunRetries: number;
    bytesForwarded: number;
    chunksForwarded: number;
    responseDestroyed: boolean;
  },
): Record<string, unknown> {
  return {
    ...ctx,
    faultSource: classified.faultSource,
    errorName: classified.errorName,
    errorCode: classified.errorCode,
    causeCode: classified.causeCode,
    errorMessage: classified.errorSummary,
  };
}

/**
 * Retries transient pre-header upstream connect errors transparently on accepted
 * continuation turns while respecting retry budgets and abort signals.
 */
export async function runWithPreHeaderTransientRetry<T>(params: {
  run: () => Promise<T>;
  canRetry: (err: unknown) => boolean;
  onRetry: (attempt: number, delayMs: number, errorSummary: string) => void;
  delayMsForAttempt?: (attempt: number) => number;
  signal?: AbortSignal;
}): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await params.run();
    } catch (err) {
      if (!params.canRetry(err)) throw err;
      attempt += 1;
      const delayMs = params.delayMsForAttempt
        ? params.delayMsForAttempt(attempt)
        : computeTransientRetryDelayMs(attempt);
      params.onRetry(attempt, delayMs, summarizeProxyError(err).summary);
      await waitWithSignal(delayMs, params.signal);
    }
  }
}
