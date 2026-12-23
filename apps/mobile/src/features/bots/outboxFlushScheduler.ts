import type { DurableOutboxEntry, DurableOutboxFlushResult, DurableOutboxStore } from './durableOutbox';

export const OUTBOX_ONLINE_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000] as const;

export type OutboxTimerHandle = ReturnType<typeof setTimeout>;

export interface OutboxFlushSchedulerOptions {
  /** Returns true when `hostId` still has at least one unaccepted `queued_offline` entry. */
  hasQueuedEntries: (hostId: string) => boolean;
  /** Returns true when `hostId` is the active host with an attached live RPC client. */
  canFlush: (hostId: string) => boolean;
  /** Executes a single host outbox flush pass and returns its summary when executed. */
  flushHost: (hostId: string) => Promise<DurableOutboxFlushResult | undefined>;
  backoffStepsMs?: readonly number[];
  setTimer?: (fn: () => void, ms: number) => OutboxTimerHandle;
  clearTimer?: (handle: OutboxTimerHandle) => void;
}

/**
 * Bounded exponential-backoff auto-retry scheduler for durable BOT outbox entries
 * while the active host connection is already `online`.
 *
 * Prevents entries that fell back to `queued_offline` on a transient error (such as
 * `RPC_TIMEOUT` over a jittery cellular link whose liveness probe later succeeded)
 * from waiting indefinitely for a full reconnect.
 */
export function createOutboxFlushScheduler(options: OutboxFlushSchedulerOptions) {
  const steps = options.backoffStepsMs?.length ? options.backoffStepsMs : OUTBOX_ONLINE_RETRY_BACKOFF_MS;
  const setTimer: (fn: () => void, ms: number) => OutboxTimerHandle =
    options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer: (handle: OutboxTimerHandle) => void = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let activeHostId: string | undefined;
  let online = false;
  let backoffIndex = 0;
  let timer: OutboxTimerHandle | null = null;
  let inFlightHostId: string | null = null;
  let flushSeq = 0;
  let activeFlushToken = 0;
  let generation = 0;
  let immediateRequested = false;
  let disposed = false;

  function cancelTimer(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function resetBackoff(): void {
    cancelTimer();
    backoffIndex = 0;
  }

  function invalidateInFlightGeneration(): void {
    generation += 1;
    inFlightHostId = null;
    activeFlushToken = 0;
    immediateRequested = false;
    resetBackoff();
  }

  function scheduleNextRetry(hostId: string): void {
    if (disposed || !online || activeHostId !== hostId) return;
    if (inFlightHostId === hostId || timer !== null) return;
    if (!options.hasQueuedEntries(hostId) || !options.canFlush(hostId)) return;

    const delayMs = steps[Math.min(backoffIndex, steps.length - 1)] ?? 20_000;
    const capturedGeneration = generation;
    timer = setTimer(() => {
      timer = null;
      if (disposed || generation !== capturedGeneration || !online || activeHostId !== hostId) return;
      void runFlush(hostId);
    }, delayMs);
  }

  async function runFlush(
    hostId: string,
    runOptions?: { bypassOnlineGate?: boolean },
  ): Promise<DurableOutboxFlushResult | undefined> {
    const bypassOnlineGate = runOptions?.bypassOnlineGate === true;
    if (disposed || !hostId) return undefined;
    if (!bypassOnlineGate && (activeHostId !== hostId || !online)) return undefined;
    if (!options.hasQueuedEntries(hostId) || !options.canFlush(hostId)) {
      if (!options.hasQueuedEntries(hostId)) resetBackoff();
      return undefined;
    }

    cancelTimer();
    if (inFlightHostId === hostId && activeFlushToken !== 0) {
      immediateRequested = true;
      return undefined;
    }

    const capturedGeneration = generation;
    const token = ++flushSeq;
    activeFlushToken = token;
    inFlightHostId = hostId;
    immediateRequested = false;
    let result: DurableOutboxFlushResult | undefined;
    let threw = false;
    try {
      result = await options.flushHost(hostId);
    } catch {
      // Transient scheduler flush errors keep entries queued for bounded backoff retry.
      threw = true;
    } finally {
      if (activeFlushToken === token) {
        inFlightHostId = null;
        activeFlushToken = 0;
      }
    }

    // Ignore completions from stale generations (host switch / disconnect) or superseded flush tokens.
    if (disposed || generation !== capturedGeneration || token !== flushSeq) {
      return result;
    }

    if (activeHostId !== hostId || !online) {
      if (!online || activeHostId !== hostId) resetBackoff();
      return result;
    }

    if (!options.hasQueuedEntries(hostId)) {
      resetBackoff();
      return result;
    }

    if (immediateRequested) {
      immediateRequested = false;
      backoffIndex = 0;
      void runFlush(hostId);
      return result;
    }

    if (!threw && result && result.sent > 0) {
      backoffIndex = 0;
    } else {
      backoffIndex = Math.min(backoffIndex + 1, steps.length - 1);
    }
    scheduleNextRetry(hostId);
    return result;
  }

  return {
    /**
     * Syncs active host and online state; transitions into `online` immediately flush
     * any queued outbox entries without waiting for backoff.
     */
    notifyConnectionState(hostId: string | undefined, isOnline: boolean): void {
      if (disposed) return;
      const hostChanged = hostId !== activeHostId;
      const becameOnline = isOnline && (!online || hostChanged);
      activeHostId = hostId;
      online = isOnline;

      if (!hostId || !isOnline) {
        invalidateInFlightGeneration();
        return;
      }

      if (hostChanged) {
        invalidateInFlightGeneration();
      }

      if (becameOnline && options.hasQueuedEntries(hostId) && options.canFlush(hostId)) {
        backoffIndex = 0;
        void runFlush(hostId);
      } else if (options.hasQueuedEntries(hostId)) {
        scheduleNextRetry(hostId);
      }
    },

    /**
     * Reacts to durable outbox mutations (new fallback enqueue, retry, cancellation,
     * or cold-start load) and arms bounded retry while online.
     */
    notifyOutboxChanged(hostId: string): void {
      if (disposed || !hostId || hostId !== activeHostId) return;
      if (!options.hasQueuedEntries(hostId)) {
        resetBackoff();
        return;
      }
      if (!online) return;
      scheduleNextRetry(hostId);
    },

    /**
     * Cancels any armed backoff timer, resets backoff, and immediately attempts a flush
     * (used for manual Retry, foreground resume, reconnect hydration, and pull-to-refresh).
     */
    triggerImmediateFlush(hostId: string): Promise<DurableOutboxFlushResult | undefined> {
      if (disposed || !hostId || !options.canFlush(hostId)) {
        return Promise.resolve(undefined);
      }
      resetBackoff();
      return runFlush(hostId, { bypassOnlineGate: true });
    },

    dispose(): void {
      disposed = true;
      invalidateInFlightGeneration();
    },
  };
}

export type OutboxFlushScheduler = ReturnType<typeof createOutboxFlushScheduler>;

export interface OutboxStatusPresentation {
  labelKey: 'mobile.bots.outboxSending' | 'mobile.bots.outboxWaitingToRetry' | 'mobile.bots.outboxWaitingForConnection';
  showRetry: boolean;
  showRemove: boolean;
}

/**
 * Resolves the inline caption key and available actions for non-failed outbox rows
 * (`sending` and `queued_offline`) based on whether the active host is currently online.
 */
export function resolvePendingOutboxStatusPresentation(params: {
  status: 'queued_offline' | 'sending';
  isOnline: boolean;
  hasEntryId: boolean;
  hasRetryHandler: boolean;
  hasCancelHandler: boolean;
}): OutboxStatusPresentation {
  if (params.status === 'sending') {
    return {
      labelKey: 'mobile.bots.outboxSending',
      showRetry: false,
      showRemove: false,
    };
  }
  return {
    labelKey: params.isOnline ? 'mobile.bots.outboxWaitingToRetry' : 'mobile.bots.outboxWaitingForConnection',
    showRetry: Boolean(params.isOnline && params.hasEntryId && params.hasRetryHandler),
    showRemove: Boolean(params.hasEntryId && params.hasCancelHandler),
  };
}

/**
 * Resolves a manual Retry tap on an outbox row:
 * - `'failed'` entries transition back to `'queued_offline'` via `outbox.retryEntry(id)`;
 * - unaccepted `'queued_offline'` entries are returned directly for immediate flush while
 *   preserving `retryEntry`'s strict `'failed'`-only contract;
 * - `'sending'` or already-accepted entries return `undefined`.
 */
export async function resolveManualOutboxRetryTarget(
  outbox: Pick<DurableOutboxStore, 'getEntry' | 'retryEntry'>,
  entryId: string,
): Promise<DurableOutboxEntry | undefined> {
  const existing = outbox.getEntry(entryId);
  if (!existing || existing.deliveryAcceptedAt !== undefined) return undefined;
  if (existing.status === 'failed') return outbox.retryEntry(entryId);
  if (existing.status === 'queued_offline') return existing;
  return undefined;
}
