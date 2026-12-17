/**
 * Shared timeout helpers for Playwright / Electron CDP browser calls that do not
 * honor `page.setDefaultTimeout()` (such as `page.evaluate()`, CDP `sendCommand`,
 * and session teardown).
 */
export class BrowserTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly operation: string;

  constructor(operation: string, timeoutMs: number) {
    super(`Browser operation "${operation}" timed out after ${timeoutMs}ms`);
    this.name = 'BrowserTimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export function isBrowserTimeoutError(error: unknown): boolean {
  if (error instanceof BrowserTimeoutError) return true;
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  return name === 'TimeoutError' || /\btimed?\s*out\b/i.test(message);
}

/**
 * Races `promise` against a bounded timer. Clears the timer on settlement,
 * unrefs it so shutdown is never blocked, and attaches a no-op rejection handler
 * to the underlying promise if abandoned so Node never emits unhandled rejections.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Prevent unhandled rejection if the underlying operation fails after timeout.
      void promise.catch(() => {});
      reject(new BrowserTimeoutError(operation, timeoutMs));
    }, timeoutMs);
    timer.unref?.();

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}
