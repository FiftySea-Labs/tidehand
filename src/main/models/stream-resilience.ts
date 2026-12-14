import { Readable } from 'node:stream';
import { HostError } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import { summarizeProxyError } from './pi-proxy-helpers';

export const MAX_FIRST_HOP_CONNECT_RETRIES = 1;
export const MAX_TRANSIENT_STEP_RETRIES = 2;
export const MAX_TRANSIENT_RUN_RETRIES = 3;
export const TRANSIENT_RETRY_BASE_DELAYS_MS = [1_500, 3_500] as const;
export const TRANSIENT_UPSTREAM_HTTP_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 529]);

const TRANSIENT_SSE_ERROR_TYPES = new Set(['api_error', 'overloaded_error', 'server_error']);
const TRANSIENT_SSE_ERROR_MESSAGE_RE =
  /\b(?:internal\s+server\s+error|overloaded|temporarily\s+unavailable|server\s+error|service\s+unavailable)\b/iu;

export function isTransientUpstreamHttpStatus(status: number): boolean {
  return TRANSIENT_UPSTREAM_HTTP_STATUSES.has(status);
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) clamped to `maxMs`.
 */
export function parseBoundedRetryAfterMs(header: string | null | undefined, maxMs = 5_000): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxMs, Math.max(0, Math.round(seconds * 1_000)));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(maxMs, delta);
  }
  return undefined;
}

/**
 * Identifies transient server-side SSE error frames (`api_error`, `overloaded_error`,
 * `server_error`) emitted before any visible output or tool dispatch.
 */
export function isTransientSseApiError(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const rec = payload as Record<string, unknown>;
  const err =
    rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)
      ? (rec.error as Record<string, unknown>)
      : undefined;
  if (!err) return false;
  const errType = typeof err.type === 'string' ? err.type.trim().toLowerCase() : '';
  const errCode = typeof err.code === 'string' ? err.code.trim().toLowerCase() : '';
  if (TRANSIENT_SSE_ERROR_TYPES.has(errType) || TRANSIENT_SSE_ERROR_TYPES.has(errCode)) {
    return true;
  }
  const message = typeof err.message === 'string' ? err.message : '';
  return message.length > 0 && TRANSIENT_SSE_ERROR_MESSAGE_RE.test(message);
}

function isSubstantiveSseEvent(parsed: Record<string, unknown>): boolean {
  const type = typeof parsed.type === 'string' ? parsed.type : '';
  if (
    type === 'content_block_start' ||
    type === 'content_block_delta' ||
    type === 'response.output_item.added' ||
    type === 'response.output_text.delta' ||
    type === 'response.function_call_arguments.delta' ||
    type === 'response.reasoning_summary_text.delta'
  ) {
    return true;
  }
  if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
    const first = parsed.choices[0];
    if (first && typeof first === 'object') {
      const delta = (first as Record<string, unknown>).delta;
      if (delta && typeof delta === 'object') {
        const d = delta as Record<string, unknown>;
        if (
          (typeof d.content === 'string' && d.content.length > 0) ||
          (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0) ||
          (Array.isArray(d.tool_calls) && d.tool_calls.length > 0)
        ) {
          return true;
        }
      }
    }
  }
  if (Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
    return true;
  }
  return false;
}

function toAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  if (reason !== undefined) return new DOMException(String(reason), 'AbortError');
  return new DOMException('The operation was aborted.', 'AbortError');
}

export type PreOutputSseProbeResult = { kind: 'transient_error'; reason: string } | { kind: 'pass'; stream: Readable };

export interface ProbePreOutputSseStreamOptions {
  maxProbeBytes?: number;
  signal?: AbortSignal;
  onActivity?: () => void;
}

/**
 * Inspects only the initial pre-output SSE frame(s) of a `200 text/event-stream`
 * upstream response before headers are committed downstream. If the provider emits
 * a transient `api_error` / `overloaded_error` before any substantive text, thinking,
 * or tool call event, cancels the upstream reader so the caller can retry cleanly;
 * otherwise replays buffered bytes seamlessly into a Node `Readable` stream.
 */
export async function probePreOutputSseStream(
  body: ReadableStream<Uint8Array>,
  maxProbeBytesOrOptions: number | ProbePreOutputSseStreamOptions = 16_384,
  extraOptions?: Omit<ProbePreOutputSseStreamOptions, 'maxProbeBytes'>,
): Promise<PreOutputSseProbeResult> {
  const opts = typeof maxProbeBytesOrOptions === 'number' ? extraOptions : maxProbeBytesOrOptions;
  const maxProbeBytes =
    typeof maxProbeBytesOrOptions === 'number'
      ? maxProbeBytesOrOptions
      : (maxProbeBytesOrOptions.maxProbeBytes ?? 16_384);
  const { signal, onActivity } = opts ?? {};

  const reader = body.getReader();
  if (signal?.aborted) {
    const abortErr = toAbortError(signal);
    await reader.cancel(abortErr).catch(() => {});
    throw abortErr;
  }

  const buffered: Uint8Array[] = [];
  let totalBytes = 0;
  const decoder = new TextDecoder();
  let sseBuffer = '';

  let aborted = false;
  let rejectAbort: ((err: Error) => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      })
    : undefined;
  abortPromise?.catch(() => {});

  const onAbort = () => {
    aborted = true;
    const abortErr = toAbortError(signal);
    void reader.cancel(abortErr).catch(() => {});
    rejectAbort?.(abortErr);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const buildPassStream = (doneAlready: boolean): Readable => {
    let idx = 0;
    let finished = doneAlready;
    return new Readable({
      async read() {
        try {
          if (idx < buffered.length) {
            this.push(Buffer.from(buffered[idx]!));
            idx += 1;
            return;
          }
          if (finished) {
            this.push(null);
            return;
          }
          const next = await reader.read();
          if (next.done) {
            finished = true;
            reader.releaseLock();
            this.push(null);
            return;
          }
          this.push(Buffer.from(next.value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      },
      destroy(err, cb) {
        if (!finished) {
          finished = true;
          void reader.cancel(err ?? undefined).catch(() => {});
        }
        cb(err);
      },
    });
  };

  const inspectFrame = (frame: string): { kind: 'transient_error'; reason: string } | 'pass' | 'continue' => {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return 'continue';
    const rawData = dataLines.join('\n').trim();
    if (!rawData || rawData === '[DONE]') return 'pass';
    try {
      const parsed = JSON.parse(rawData) as Record<string, unknown>;
      if (isTransientSseApiError(parsed)) {
        const errObj = parsed.error as Record<string, unknown> | undefined;
        const errType = typeof errObj?.type === 'string' ? errObj.type : 'api_error';
        const errMsg = typeof errObj?.message === 'string' ? errObj.message : '';
        return {
          kind: 'transient_error',
          reason: redactText(errMsg ? `${errType}: ${errMsg}` : errType, { maxLength: 256 }),
        };
      }
      if (parsed.type === 'error' || parsed.error || isSubstantiveSseEvent(parsed)) {
        return 'pass';
      }
      return 'continue';
    } catch {
      return 'pass';
    }
  };

  try {
    while (totalBytes < maxProbeBytes) {
      const chunk = abortPromise ? await Promise.race([reader.read(), abortPromise]) : await reader.read();
      if (aborted || signal?.aborted) {
        throw toAbortError(signal);
      }
      if (chunk.done) {
        sseBuffer += decoder.decode();
        if (sseBuffer.trim().length > 0) {
          const tailVerdict = inspectFrame(sseBuffer);
          if (tailVerdict !== 'pass' && tailVerdict !== 'continue') {
            reader.releaseLock();
            return tailVerdict;
          }
        }
        reader.releaseLock();
        return { kind: 'pass', stream: buildPassStream(true) };
      }
      buffered.push(chunk.value);
      totalBytes += chunk.value.byteLength;
      sseBuffer += decoder.decode(chunk.value, { stream: true });

      const frames = sseBuffer.split(/\r?\n\r?\n/u);
      sseBuffer = frames.pop() ?? '';
      if (frames.length === 0 && chunk.value.byteLength > 0) {
        onActivity?.();
      }
      for (const frame of frames) {
        const verdict = inspectFrame(frame);
        if (verdict === 'continue') {
          onActivity?.();
          continue;
        }
        if (verdict === 'pass') {
          return { kind: 'pass', stream: buildPassStream(false) };
        }
        await reader.cancel().catch(() => {});
        return verdict;
      }
    }
    return { kind: 'pass', stream: buildPassStream(false) };
  } catch (err) {
    if (!aborted) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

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
    return Promise.reject(toAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal));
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
  const isTransientConnectBreak =
    faultSource === 'upstream_connect_error' &&
    !localProxyUnreachable &&
    !hasUnconfirmedSideEffect &&
    isTransientUpstreamStreamError(primaryError);

  const providerError = localProxyUnreachable
    ? 'MODEL_ENDPOINT_FAILED'
    : isPureTransientStreamBreak || isTransientConnectBreak
      ? 'MODEL_STREAM_INTERRUPTED'
      : 'EXECUTION_UNKNOWN';
  const rejectionProven = !params.accepted && (localProxyUnreachable || isTransientConnectBreak);
  const grantTransientRetry =
    isPureTransientStreamBreak &&
    !params.emittedVisibleText &&
    params.transientStepRetries < MAX_TRANSIENT_STEP_RETRIES &&
    params.transientRunRetries < MAX_TRANSIENT_RUN_RETRIES;

  const codeTag = summary.causeCode ?? summary.errorCode ?? summary.errorName;
  const retryTag =
    (isPureTransientStreamBreak || isTransientConnectBreak) && params.transientRunRetries > 0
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
 * Evaluates whether a pre-header upstream retry is permitted under active
 * step/run retry budgets and cancellation/tool-flight guards.
 *
 * First-hop (`accepted === false`) requests allow bounded connect retries
 * (`MAX_FIRST_HOP_CONNECT_RETRIES`) for transient socket/transport drops while
 * leaving HTTP `5xx` and pre-output SSE retries to accepted continuation hops
 * so initial HTTP `502` responses continue fast dispatch-level failover.
 */
export function canRetryPreHeaderStep(params: {
  kind: 'connect' | 'http_or_sse';
  accepted: boolean;
  closed: boolean;
  aborted: boolean;
  inFlightToolCalls: number;
  transientStepRetries: number;
  transientRunRetries: number;
}): boolean {
  if (params.closed || params.aborted || params.inFlightToolCalls > 0) return false;
  if (params.transientRunRetries >= MAX_TRANSIENT_RUN_RETRIES) return false;
  if (params.kind === 'http_or_sse') {
    return params.accepted && params.transientStepRetries < MAX_TRANSIENT_STEP_RETRIES;
  }
  const stepLimit = params.accepted ? MAX_TRANSIENT_STEP_RETRIES : MAX_FIRST_HOP_CONNECT_RETRIES;
  return params.transientStepRetries < stepLimit;
}

/**
 * Retries transient pre-header upstream connect errors transparently while
 * respecting retry budgets and abort signals.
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
