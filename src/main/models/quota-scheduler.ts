/**
 * Controlled background and event-driven account quota refresh scheduler.
 *
 * Design guardrails:
 * - Warm-up on host startup is delayed and non-blocking, respecting per-connection
 *   auto-refresh TTLs, single-flight deduplication, and exponential failure backoff.
 * - Settled model runs schedule a debounced, non-blocking refresh for the used
 *   connection so external HTTP providers (xAI, DeepSeek, OpenRouter, Kimi, etc.),
 *   Claude OAuth, and Antigravity stay fresh after actual usage without delaying dispatch.
 * - Low-frequency periodic keep-fresh explicitly excludes `kind === 'antigravity'` so
 *   idle background timers never spawn official `agy -p /usage` CLI subprocesses.
 */

import type { Run, Store } from '../../shared/host';
import { supportsAccountFingerprintDedupe } from '../../shared/runtime-descriptors';
import { supportsConnectionQuota } from './quota-providers';
import { readQuotaSnapshot, TABLE } from './routes';
import type { Connection } from './types';

export type QuotaRefreshReason = 'startup' | 'run_settled' | 'periodic' | 'usage_view' | 'provider_detail' | 'manual';

export const DEFAULT_QUOTA_STARTUP_DELAY_MS = 8_000;
export const DEFAULT_QUOTA_PERIODIC_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_QUOTA_POST_RUN_DEBOUNCE_MS = 1_500;
export const DEFAULT_QUOTA_STARTUP_CONCURRENCY = 3;
export const DEFAULT_QUOTA_PERIODIC_CONCURRENCY = 2;

export interface QuotaRefreshErrorEntry {
  code: string;
  backoff: boolean;
}

export interface QuotaRefreshSchedulerOptions {
  store: Store;
  refreshConnectionQuota: (connectionId: string, force?: boolean) => Promise<void>;
  reportsQuotaFor?: (connection: Connection) => boolean;
  startupDelayMs?: number;
  periodicIntervalMs?: number;
  postRunDebounceMs?: number;
  startupConcurrency?: number;
  periodicConcurrency?: number;
  now?: () => number;
  log?: { debug?: (message: string, details?: Record<string, unknown>) => void };
}

function extractRefreshError(reason: unknown): QuotaRefreshErrorEntry {
  const code =
    reason && typeof reason === 'object' && 'code' in reason && typeof (reason as { code?: unknown }).code === 'string'
      ? (reason as { code: string }).code
      : 'MODEL_QUOTA_UNAVAILABLE';
  const details =
    reason && typeof reason === 'object' && 'details' in reason
      ? (reason as { details?: Record<string, unknown> }).details
      : undefined;
  const backoff = details?.backoff === true;
  return { code, backoff };
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const current = items[index++];
      if (current === undefined) break;
      await worker(current);
    }
  });
  await Promise.all(workers);
}

interface EligibleQuotaTarget {
  connectionId: string;
  harness: Connection['kind'];
  stale: boolean;
  windowCount: number;
}

function listEligibleQuotaTargets(
  store: Store,
  reportsQuotaFor: (connection: Connection) => boolean,
  now: number,
): EligibleQuotaTarget[] {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter((c) => !c.removed && !c.pendingLogin && c.enabled && !c.disconnected);

  type Candidate = {
    conn: Connection;
    target: EligibleQuotaTarget;
    score: number;
    observedAt: number;
  };

  const candidates: Candidate[] = [];
  for (const conn of connections) {
    if (!reportsQuotaFor(conn)) continue;
    const snap = readQuotaSnapshot(store, conn, now);
    if (
      supportsAccountFingerprintDedupe(conn.kind) &&
      !conn.accountFingerprint &&
      conn.authStatus !== 'passed' &&
      !snap.quota
    ) {
      continue;
    }
    const windowCount = snap.quota?.windows.length ?? 0;
    const score =
      (conn.authStatus === 'passed' ? 1000 : 0) +
      (!snap.stale && windowCount > 0 ? 200 : windowCount > 0 ? 100 : 0) +
      (snap.quota?.observedAt ? 10 : 0);
    candidates.push({
      conn,
      score,
      observedAt: snap.quota?.observedAt ?? 0,
      target: {
        connectionId: conn.id,
        harness: conn.kind,
        stale: snap.stale,
        windowCount,
      },
    });
  }

  const bestByFingerprint = new Map<string, Candidate>();
  for (const cand of candidates) {
    if (supportsAccountFingerprintDedupe(cand.conn.kind) && cand.conn.accountFingerprint) {
      const key = `${cand.conn.kind}:${cand.conn.accountFingerprint}`;
      const prev = bestByFingerprint.get(key);
      if (
        !prev ||
        cand.score > prev.score ||
        (cand.score === prev.score && cand.observedAt > prev.observedAt) ||
        (cand.score === prev.score &&
          cand.observedAt === prev.observedAt &&
          (cand.conn.createdAt ?? 0) > (prev.conn.createdAt ?? 0))
      ) {
        bestByFingerprint.set(key, cand);
      }
    }
  }

  const emitted = new Set<string>();
  const result: EligibleQuotaTarget[] = [];
  for (const cand of candidates) {
    if (supportsAccountFingerprintDedupe(cand.conn.kind) && cand.conn.accountFingerprint) {
      const key = `${cand.conn.kind}:${cand.conn.accountFingerprint}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      result.push(bestByFingerprint.get(key)!.target);
      continue;
    }
    result.push(cand.target);
  }
  return result;
}

export function createQuotaRefreshScheduler(options: QuotaRefreshSchedulerOptions) {
  const { store, refreshConnectionQuota } = options;
  const reportsQuotaFor = options.reportsQuotaFor ?? supportsConnectionQuota;
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_QUOTA_STARTUP_DELAY_MS;
  const periodicIntervalMs = options.periodicIntervalMs ?? DEFAULT_QUOTA_PERIODIC_INTERVAL_MS;
  const postRunDebounceMs = options.postRunDebounceMs ?? DEFAULT_QUOTA_POST_RUN_DEBOUNCE_MS;
  const startupConcurrency = options.startupConcurrency ?? DEFAULT_QUOTA_STARTUP_CONCURRENCY;
  const periodicConcurrency = options.periodicConcurrency ?? DEFAULT_QUOTA_PERIODIC_CONCURRENCY;
  const now = options.now ?? (() => Date.now());

  let closed = false;
  let started = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicTimer: ReturnType<typeof setInterval> | undefined;
  const postRunTimers = new Map<string, ReturnType<typeof setTimeout>>();

  async function refreshConnection(
    connectionId: string,
    opts?: { force?: boolean; reason?: QuotaRefreshReason },
  ): Promise<void> {
    if (closed) return;
    await refreshConnectionQuota(connectionId, opts?.force === true);
  }

  async function refreshEligible(opts?: {
    force?: boolean;
    includeAntigravity?: boolean;
    reason?: QuotaRefreshReason;
    concurrency?: number;
  }): Promise<Map<string, QuotaRefreshErrorEntry>> {
    const errors = new Map<string, QuotaRefreshErrorEntry>();
    if (closed) return errors;
    const force = opts?.force === true;
    const includeAntigravity = opts?.includeAntigravity !== false;
    const concurrency = opts?.concurrency ?? startupConcurrency;

    const current = listEligibleQuotaTargets(store, reportsQuotaFor, now());
    const targets = current.filter((item) => {
      if (!includeAntigravity && item.harness === 'antigravity') return false;
      if (force) return true;
      return item.stale || item.windowCount === 0;
    });
    if (targets.length === 0) return errors;

    options.log?.debug?.('Refreshing eligible account quotas', {
      reason: opts?.reason ?? (force ? 'manual' : 'usage_view'),
      force,
      count: targets.length,
    });

    await runBounded(targets, concurrency, async (item) => {
      if (closed) return;
      try {
        await refreshConnectionQuota(item.connectionId, force);
      } catch (reason) {
        errors.set(item.connectionId, extractRefreshError(reason));
      }
    });
    return errors;
  }

  function onRunSettled(run: Run): void {
    if (closed) return;
    const rawConnectionId = run.actualModel?.connectionId;
    if (typeof rawConnectionId !== 'string' || !rawConnectionId) return;
    const connectionId = rawConnectionId;
    const connection = store.get<Connection>(TABLE.connection, connectionId);
    if (
      !connection ||
      connection.removed ||
      connection.pendingLogin ||
      !connection.enabled ||
      connection.disconnected
    ) {
      return;
    }
    if (!reportsQuotaFor(connection)) return;

    // Codex streams live rate-limit updates during execution via `onQuota`.
    // Skip redundant post-run probing when the snapshot is already fresh.
    if (connection.kind === 'codex') {
      const snap = readQuotaSnapshot(store, connection, now());
      if (snap.quota && !snap.stale) return;
    }

    const existing = postRunTimers.get(connectionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      postRunTimers.delete(connectionId);
      if (closed) return;
      void refreshConnection(connectionId, { force: false, reason: 'run_settled' }).catch(() => {
        // Post-run quota refresh is best-effort and never interrupts run settlement.
      });
    }, postRunDebounceMs);
    timer.unref?.();
    postRunTimers.set(connectionId, timer);
  }

  function start(): void {
    if (closed || started) return;
    started = true;
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (closed) return;
      void refreshEligible({
        force: false,
        includeAntigravity: true,
        reason: 'startup',
        concurrency: startupConcurrency,
      }).catch(() => {});
    }, startupDelayMs);
    startupTimer.unref?.();

    periodicTimer = setInterval(() => {
      if (closed) return;
      // Never spawn Antigravity CLI subprocesses on idle background timers.
      void refreshEligible({
        force: false,
        includeAntigravity: false,
        reason: 'periodic',
        concurrency: periodicConcurrency,
      }).catch(() => {});
    }, periodicIntervalMs);
    periodicTimer.unref?.();
  }

  function close(): void {
    closed = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = undefined;
    }
    for (const timer of postRunTimers.values()) {
      clearTimeout(timer);
    }
    postRunTimers.clear();
  }

  return {
    refreshConnection,
    refreshEligible,
    onRunSettled,
    start,
    close,
  };
}

export type QuotaRefreshScheduler = ReturnType<typeof createQuotaRefreshScheduler>;
