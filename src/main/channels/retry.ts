/**
 * Cancellable exponential backoff scheduler for local IM channel transports
 * (1s base -> 30s cap with +/-20% jitter, plus explicit retry-after override).
 */
export class ConnectionRetry {
  private attempt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private cancelled = false;

  constructor(
    private readonly baseMs = 1_000,
    private readonly maxMs = 30_000,
  ) {}

  reset(): void {
    this.attempt = 0;
    this.clearTimer();
  }

  cancel(): void {
    this.cancelled = true;
    this.clearTimer();
  }

  arm(): void {
    this.cancelled = false;
    this.attempt = 0;
    this.clearTimer();
  }

  nextDelayMs(overrideMs?: number): number {
    if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
      return Math.min(Math.max(overrideMs, 250), 120_000);
    }
    const exp = Math.min(this.baseMs * Math.pow(2, this.attempt), this.maxMs);
    this.attempt = Math.min(this.attempt + 1, 10);
    const jitter = exp * (0.8 + Math.random() * 0.4);
    return Math.round(jitter);
  }

  schedule(work: () => void, overrideMs?: number): number | null {
    if (this.cancelled) return null;
    this.clearTimer();
    const delay = this.nextDelayMs(overrideMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.cancelled) work();
    }, delay);
    this.timer.unref();
    return delay;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
