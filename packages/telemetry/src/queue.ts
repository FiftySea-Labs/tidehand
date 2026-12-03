/**
 * Persistent bounded offline telemetry queue with exponential backoff,
 * HTTP 429 `Retry-After` handling, atomic revocation purge, and a read-only
 * transparency ring buffer of recently dispatched payloads.
 */

import {
  MAX_BATCH_BYTES,
  MAX_EVENTS_PER_BATCH,
  sanitizeTelemetryEnvelope,
  sanitizeTelemetryEvent,
  TELEMETRY_ENVELOPE_VERSION,
  type TelemetryEnvelope,
  type TelemetryEvent,
} from './schema';

export const QUEUE_MAX_EVENTS = 500;
export const QUEUE_MAX_BYTES = 512 * 1024;
export const QUEUE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const TRANSPARENCY_RING_CAPACITY = 20;

const FLUSH_PACE_MS = 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1_000;
const BACKOFF_STEPS_MS = [5_000, 30_000, 120_000, 600_000] as const;

export interface TelemetryQueueStorage {
  read(): Promise<string | null> | string | null;
  write(serialized: string): Promise<void> | void;
  clear(): Promise<void> | void;
}

export interface TelemetryTransportResult {
  status: number;
  retryAfterMs?: number;
}

export type TelemetryTransport = (
  envelope: TelemetryEnvelope,
  signal: AbortSignal,
) => Promise<TelemetryTransportResult>;

export type TelemetryEnvelopeMetadata = Omit<TelemetryEnvelope, 'schemaVersion' | 'events'>;

export interface DispatchedTelemetryRecord {
  dispatchedAt: number;
  kind: 'telemetry' | 'crash';
  payload: unknown;
}

export interface TelemetryQueueOptions {
  storage: TelemetryQueueStorage;
  transport: TelemetryTransport;
  getMetadata: () => TelemetryEnvelopeMetadata;
  now?: () => number;
  random?: () => number;
  onDispatched?: () => void;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as unknown as { unref?: () => void };
  if (typeof handle.unref === 'function') handle.unref();
}

export function createFetchTelemetryTransport(
  endpointUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): TelemetryTransport {
  return async (envelope, signal) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    unrefTimer(timeout);
    try {
      const response = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      const retryAfterRaw = response.headers.get('retry-after');
      let retryAfterMs: number | undefined;
      if (retryAfterRaw) {
        const seconds = Number(retryAfterRaw);
        if (Number.isFinite(seconds) && seconds > 0) {
          retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1_000)));
        }
      }
      return { status: response.status, retryAfterMs };
    } catch {
      return { status: 0 };
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
  };
}

export class TelemetryQueue {
  private readonly storage: TelemetryQueueStorage;
  private readonly transport: TelemetryTransport;
  private readonly getMetadata: () => TelemetryEnvelopeMetadata;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onDispatched?: () => void;

  private events: TelemetryEvent[] = [];
  private recentDispatched: DispatchedTelemetryRecord[] = [];
  private enabled = false;
  private hydrated = false;
  private flushing = false;
  private closed = false;
  private generation = 0;
  private retryCount = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private activeAbort: AbortController | undefined;
  private storageOp: Promise<void> = Promise.resolve();

  constructor(options: TelemetryQueueOptions) {
    this.storage = options.storage;
    this.transport = options.transport;
    this.getMetadata = options.getMetadata;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.onDispatched = options.onDispatched;
  }

  getPendingCount(): number {
    return this.events.length;
  }

  getRecentDispatched(): DispatchedTelemetryRecord[] {
    return [...this.recentDispatched];
  }

  recordExternalDispatched(kind: 'telemetry' | 'crash', payload: unknown): void {
    this.recentDispatched.push({ dispatchedAt: this.now(), kind, payload });
    if (this.recentDispatched.length > TRANSPARENCY_RING_CAPACITY) {
      this.recentDispatched.splice(0, this.recentDispatched.length - TRANSPARENCY_RING_CAPACITY);
    }
    try {
      this.onDispatched?.();
    } catch {
      // Isolate observer errors.
    }
  }

  async hydrate(): Promise<void> {
    if (this.hydrated || this.closed || !this.enabled) return;
    this.hydrated = true;
    try {
      const raw = await this.storage.read();
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const cutoff = this.now() - QUEUE_TTL_MS;
      const valid: TelemetryEvent[] = [];
      for (const item of parsed) {
        const clean = sanitizeTelemetryEvent(item);
        if (clean && clean.ts >= cutoff) {
          valid.push(clean);
        }
      }
      this.events = [...valid, ...this.events];
      this.enforceBounds();
    } catch {
      // Ignore corrupt queue files.
    }
  }

  /**
   * Enables or disables sending. Disabling immediately aborts any in-flight
   * request, invalidates stale generations, and purges memory + disk queues
   * (even if already disabled, so stale queues from prior runs are purged).
   */
  async setEnabled(enabled: boolean): Promise<void> {
    if (this.closed) return;
    if (!enabled) {
      this.enabled = false;
      this.hydrated = false;
      this.generation += 1;
      this.retryCount = 0;
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.activeAbort?.abort();
      this.activeAbort = undefined;
      this.events = [];
      await this.clearStorageSerialized();
      return;
    }
    if (this.enabled) return;
    this.enabled = true;
    this.generation += 1;
    this.retryCount = 0;
    await this.hydrate();
    if (this.events.length > 0) {
      this.scheduleFlush(0);
    }
  }

  enqueue(rawEvent: unknown): boolean {
    if (!this.enabled || this.closed) return false;
    const clean = sanitizeTelemetryEvent(rawEvent);
    if (!clean) return false;
    this.events.push(clean);
    this.enforceBounds();
    void this.persistSafe(this.generation);
    if (this.events.length >= MAX_EVENTS_PER_BATCH) {
      this.scheduleFlush(0);
    } else {
      this.scheduleFlush(FLUSH_PACE_MS);
    }
    return true;
  }

  /**
   * Sends a single bounded-timeout final event (such as `telemetry_preference_changed`)
   * without keeping anything buffered afterwards.
   */
  async sendFinalEvent(rawEvent: unknown, timeoutMs = 1_500): Promise<boolean> {
    if (this.closed) return false;
    const clean = sanitizeTelemetryEvent(rawEvent);
    if (!clean) return false;
    const envelope = sanitizeTelemetryEnvelope({
      schemaVersion: TELEMETRY_ENVELOPE_VERSION,
      ...this.getMetadata(),
      events: [clean],
    });
    if (!envelope) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs));
    unrefTimer(timer);
    try {
      const result = await this.transport(envelope, controller.signal);
      if (result.status >= 200 && result.status < 300) {
        this.recordExternalDispatched('telemetry', envelope);
        return true;
      }
    } catch {
      // Best-effort final preference notification.
    } finally {
      clearTimeout(timer);
    }
    return false;
  }

  async flushNow(): Promise<void> {
    if (!this.enabled || this.closed || this.flushing) return;
    await this.hydrate();
    this.pruneExpired();
    if (this.events.length === 0) return;

    this.flushing = true;
    const gen = this.generation;
    try {
      while (this.enabled && !this.closed && gen === this.generation && this.events.length > 0) {
        const batch = this.takeBatch();
        if (batch.length === 0) break;
        const envelope = sanitizeTelemetryEnvelope({
          schemaVersion: TELEMETRY_ENVELOPE_VERSION,
          ...this.getMetadata(),
          events: batch,
        });
        if (!envelope) {
          // Drop malformed batch so poison events never stall the queue.
          this.events.splice(0, batch.length);
          await this.persistSafe();
          continue;
        }

        const controller = new AbortController();
        this.activeAbort = controller;
        const result = await this.transport(envelope, controller.signal);
        if (this.activeAbort === controller) this.activeAbort = undefined;

        if (!this.enabled || this.closed || gen !== this.generation) {
          break;
        }

        if (result.status >= 200 && result.status < 300) {
          this.events.splice(0, batch.length);
          this.retryCount = 0;
          this.recordExternalDispatched('telemetry', envelope);
          await this.persistSafe();
          if (this.events.length > 0) {
            this.scheduleFlush(FLUSH_PACE_MS);
            break;
          }
          continue;
        }

        if (result.status === 400 || result.status === 413 || result.status === 422) {
          // Permanent client validation error: drop poison batch and continue.
          this.events.splice(0, batch.length);
          this.retryCount = 0;
          await this.persistSafe();
          continue;
        }

        if (result.status === 429) {
          const delay = result.retryAfterMs ?? MIN_RETRY_AFTER_MS;
          this.scheduleFlush(delay);
          break;
        }

        // Transient network / 5xx error: exponential backoff with ±20% jitter.
        const base = BACKOFF_STEPS_MS[Math.min(this.retryCount, BACKOFF_STEPS_MS.length - 1)]!;
        this.retryCount += 1;
        const jitterFactor = 0.8 + this.random() * 0.4;
        this.scheduleFlush(Math.round(base * jitterFactor));
        break;
      }
    } finally {
      this.flushing = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.generation += 1;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    if (this.enabled && this.events.length > 0) {
      await this.persistSafe(this.generation, true);
    } else {
      await this.storageOp;
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (!this.enabled || this.closed) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushTimer = setTimeout(
      () => {
        this.flushTimer = undefined;
        void this.flushNow();
      },
      Math.max(0, delayMs),
    );
    unrefTimer(this.flushTimer);
  }

  private pruneExpired(): void {
    const cutoff = this.now() - QUEUE_TTL_MS;
    if (this.events.some((ev) => ev.ts < cutoff)) {
      this.events = this.events.filter((ev) => ev.ts >= cutoff);
    }
  }

  private enforceBounds(): void {
    this.pruneExpired();
    if (this.events.length > QUEUE_MAX_EVENTS) {
      this.events.splice(0, this.events.length - QUEUE_MAX_EVENTS);
    }
    while (this.events.length > 0 && JSON.stringify(this.events).length > QUEUE_MAX_BYTES) {
      this.events.shift();
    }
  }

  private takeBatch(): TelemetryEvent[] {
    const slice = this.events.slice(0, MAX_EVENTS_PER_BATCH);
    const budget = MAX_BATCH_BYTES - 2_048;
    const batch: TelemetryEvent[] = [];
    let bytes = 0;
    for (const ev of slice) {
      const size = JSON.stringify(ev).length + 2;
      if (batch.length > 0 && bytes + size > budget) break;
      batch.push(ev);
      bytes += size;
    }
    return batch;
  }

  private clearStorageSerialized(): Promise<void> {
    const run = this.storageOp.then(async () => {
      try {
        await this.storage.clear();
      } catch {
        // Never throw on revocation cleanup.
      }
    });
    this.storageOp = run.catch(() => {});
    return run;
  }

  private persistSafe(expectedGen = this.generation, allowWhenClosed = false): Promise<void> {
    const snapshot = this.events.length > 0 ? JSON.stringify(this.events) : null;
    const run = this.storageOp.then(async () => {
      if (expectedGen !== this.generation) return;
      if (!allowWhenClosed && (!this.enabled || this.closed)) return;
      try {
        if (!snapshot) {
          await this.storage.clear();
        } else {
          await this.storage.write(snapshot);
        }
      } catch {
        // Never disturb app flows if queue storage fails.
      }
    });
    this.storageOp = run.catch(() => {});
    return run;
  }
}
