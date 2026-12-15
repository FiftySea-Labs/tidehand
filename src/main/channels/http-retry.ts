/**
 * Shared safe JSON parsing and bounded HTTP 429 `Retry-After` retry helper for
 * IM channel REST drivers (Discord, Slack, DingTalk).
 */

type FetchFn = typeof fetch;

export interface RateLimitRetryOptions {
  maxRetries?: number;
  maxDelayMs?: number;
  defaultDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_DELAY_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Parses a JSON response body safely without throwing `SyntaxError` on empty
 * responses or upstream 502/503 HTML error pages.
 */
export async function readJsonBodySafe<T = Record<string, unknown>>(res: Response): Promise<T | null> {
  try {
    const raw = await res.text();
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Extracts a bounded retry delay in milliseconds from an HTTP `Retry-After`
 * header or JSON `retry_after` field (used by Discord REST rate limits).
 */
export function parseRetryAfterMs(
  res: Response,
  body: Record<string, unknown> | null,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  defaultDelayMs = DEFAULT_RETRY_DELAY_MS,
): number {
  const headerVal = res.headers.get('retry-after');
  if (headerVal !== null && headerVal.trim() !== '') {
    const numeric = Number(headerVal.trim());
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Math.min(maxDelayMs, Math.max(0, Math.round(numeric * 1000)));
    }
    const parsedDate = Date.parse(headerVal);
    if (Number.isFinite(parsedDate)) {
      return Math.min(maxDelayMs, Math.max(0, parsedDate - Date.now()));
    }
  }
  const bodyVal = body?.retry_after;
  if (typeof bodyVal === 'number' && Number.isFinite(bodyVal) && bodyVal >= 0) {
    return Math.min(maxDelayMs, Math.max(0, Math.round(bodyVal * 1000)));
  }
  return Math.min(maxDelayMs, defaultDelayMs);
}

/**
 * Executes an HTTP request with bounded retries on `HTTP 429` honoring
 * `Retry-After` backoff, returning both the final `Response` and safely parsed
 * JSON body (or `null` when non-JSON / empty).
 */
export async function fetchJsonWithRateLimitRetry<T = Record<string, unknown>>(
  fetchImpl: FetchFn,
  url: string,
  initOrFactory: RequestInit | (() => RequestInit),
  options: RateLimitRetryOptions = {},
): Promise<{ res: Response; data: T | null }> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const defaultDelayMs = options.defaultDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    const init = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
    const res = await fetchImpl(url, init);
    const data = await readJsonBodySafe<T>(res);
    if (res.status !== 429 || attempt >= maxRetries) {
      return { res, data };
    }
    const bodyObj = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
    const delayMs = parseRetryAfterMs(res, bodyObj, maxDelayMs, defaultDelayMs);
    await sleep(delayMs);
  }
}
