import { shouldKeepAcpRuntimeWarm } from '../acp-sandbox';
import type { ProtocolClient } from '../process';
import type { AcpToolBridge } from './http-mcp-bridge';
import type { AcpAgentCapabilities } from './protocol';
import type { SpilloverReadOnlyRoot } from './spillover-guard';

export type WarmAcpSession = {
  key: string;
  connectionId: string;
  identityEpoch: number;
  sessionId: string;
  sessionCwd: string;
  resolveSpilloverReadOnlyDirs?: (sessionId: string) => SpilloverReadOnlyRoot[];
  protectedRuntimeDirs?: string[];
  accountFingerprint?: string;
  client: ProtocolClient;
  bridge?: AcpToolBridge;
  capabilities: AcpAgentCapabilities;
  modelConfigId?: string;
  currentModel?: string;
  effortConfigId?: string;
  currentEffort?: string;
  modeConfigId?: string;
  currentMode?: string;
  modes?: string[];
  lastUsedAt: number;
  shortestActiveScheduleIntervalMs?: number;
  cleanup?: () => Promise<void> | void;
};

export type AcpSessionPoolOptions = {
  maxEntries?: number;
  sweepIntervalMs?: number;
  now?: () => number;
};

const DEFAULT_MAX_WARM_SESSIONS = 8;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

/**
 * Bounded LRU pool for warm ACP subprocess sessions.
 * Reuses live sessions across consecutive turns on the same connection, epoch,
 * and working directory, honoring `shouldKeepAcpRuntimeWarm` idle release policy.
 */
export class AcpSessionPool {
  private readonly entries = new Map<string, WarmAcpSession>();
  private readonly maxEntries: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private timer?: NodeJS.Timeout;

  constructor(options: AcpSessionPoolOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_WARM_SESSIONS);
    this.now = options.now ?? (() => Date.now());
    this.sweepIntervalMs = Math.max(1_000, options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
  }

  private ensureTimer(): void {
    if (this.timer || this.entries.size === 0) return;
    this.timer = setInterval(() => this.sweepIdle(), this.sweepIntervalMs);
    this.timer.unref();
  }

  private stopTimerIfEmpty(): void {
    if (this.timer && this.entries.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  take(key: string, expectedSessionId?: string): WarmAcpSession | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (!entry.client.isAlive()) {
      this.entries.delete(key);
      this.stopTimerIfEmpty();
      this.disposeEntry(entry);
      return undefined;
    }
    if (expectedSessionId && entry.sessionId !== expectedSessionId) {
      // Do not evict or kill an unrelated live session occupying a different conversation.
      return undefined;
    }
    this.entries.delete(key);
    this.stopTimerIfEmpty();
    // Clear idle disconnect handler before handing ownership back to the caller.
    entry.client.disconnect = undefined;
    return entry;
  }

  put(entry: WarmAcpSession): void {
    if (!entry.client.isAlive()) {
      this.disposeEntry(entry);
      return;
    }

    const existing = this.entries.get(entry.key);
    if (existing && existing !== entry) {
      this.entries.delete(entry.key);
      this.disposeEntry(existing);
    }

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.disposeEntry(oldest);
    }

    // Disarm turn callbacks while idle so stray tool or protocol requests fail closed.
    entry.bridge?.unbindTurn();
    entry.client.setActiveLogContext?.(undefined);
    entry.client.notify = undefined;
    entry.client.request = async () => ({ outcome: { outcome: 'cancelled' } });
    entry.client.disconnect = () => {
      if (this.entries.get(entry.key) === entry) {
        this.entries.delete(entry.key);
        this.stopTimerIfEmpty();
        this.disposeEntry(entry);
      }
    };
    entry.lastUsedAt = this.now();
    this.entries.set(entry.key, entry);
    this.ensureTimer();
  }

  sweepIdle(): number {
    const currentNow = this.now();
    let evicted = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      const keep =
        entry.client.isAlive() &&
        shouldKeepAcpRuntimeWarm({
          idleMs: Math.max(0, currentNow - entry.lastUsedAt),
          shortestActiveScheduleIntervalMs: entry.shortestActiveScheduleIntervalMs,
        });
      if (!keep) {
        this.entries.delete(key);
        this.disposeEntry(entry);
        evicted += 1;
      }
    }
    this.stopTimerIfEmpty();
    return evicted;
  }

  evictConnection(connectionId: string): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.connectionId === connectionId) {
        this.entries.delete(key);
        this.disposeEntry(entry);
      }
    }
    this.stopTimerIfEmpty();
  }

  evictSession(sessionId: string): number {
    if (!sessionId) return 0;
    let evicted = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.sessionId === sessionId) {
        this.entries.delete(key);
        this.disposeEntry(entry);
        evicted += 1;
      }
    }
    this.stopTimerIfEmpty();
    return evicted;
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const entry of this.entries.values()) {
      this.disposeEntry(entry);
    }
    this.entries.clear();
  }

  private disposeEntry(entry: WarmAcpSession): void {
    entry.client.disconnect = undefined;
    entry.client.notify = undefined;
    entry.client.request = undefined;
    try {
      if (entry.client.isAlive() && entry.capabilities.closeSession) {
        entry.client.tell('session/close', { sessionId: entry.sessionId });
      }
    } catch {
      // Best-effort graceful session close before terminating the subprocess.
    }
    try {
      entry.client.close();
    } catch {
      // Ignore already-closed client errors.
    }
    try {
      entry.bridge?.close();
    } catch {
      // Ignore bridge shutdown errors.
    }
    if (entry.cleanup) {
      void Promise.resolve(entry.cleanup()).catch(() => {});
    }
  }
}
