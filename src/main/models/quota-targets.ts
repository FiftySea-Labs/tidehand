import type { Store } from '../../shared/host';
import { supportsAccountFingerprintDedupe } from '../../shared/runtime-descriptors';
import { supportsConnectionQuota } from './quota-providers';
import { readQuotaSnapshot, type StoredQuotaSnapshot, TABLE } from './routes';
import type { Connection } from './types';

export interface QuotaCandidateEntry {
  connection: Connection;
  reportsQuota: boolean;
  snapshot: StoredQuotaSnapshot;
}

export interface SelectQuotaCandidatesOptions {
  /** Include connections that do not report live quota when they still hold a cached snapshot. */
  includeNonReportingWithQuota?: boolean;
  /** Restrict candidates to authenticated (`authStatus === 'passed'`) connections (used for background timers). */
  requireAuthPassed?: boolean;
}

/**
 * Single source of truth for selecting active quota connections and deduplicating
 * multi-connection subscriptions sharing the same `accountFingerprint`.
 */
export function selectQuotaCandidates(
  store: Store,
  reportsQuotaFor: (connection: Connection) => boolean = supportsConnectionQuota,
  now = Date.now(),
  options?: SelectQuotaCandidatesOptions,
): QuotaCandidateEntry[] {
  const includeNonReportingWithQuota = options?.includeNonReportingWithQuota === true;
  const requireAuthPassed = options?.requireAuthPassed === true;

  const connections = store
    .list<Connection>(TABLE.connection)
    .filter((c) => !c.removed && !c.pendingLogin && c.enabled && !c.disconnected);

  type Ranked = {
    entry: QuotaCandidateEntry;
    score: number;
    observedAt: number;
  };

  const candidates: Ranked[] = [];
  for (const conn of connections) {
    if (requireAuthPassed && conn.authStatus !== 'passed') continue;
    const reportsQuota = reportsQuotaFor(conn);
    const snapshot = readQuotaSnapshot(store, conn, now);
    const quota = snapshot.quota;
    if (!reportsQuota && (!includeNonReportingWithQuota || !quota)) continue;
    // Skip incomplete subscription accounts that have never completed sign-in and have no cached quota.
    if (
      supportsAccountFingerprintDedupe(conn.kind) &&
      !conn.accountFingerprint &&
      conn.authStatus !== 'passed' &&
      !quota
    ) {
      continue;
    }
    const activeReadingCount = (quota?.windows.length ?? 0) + (quota?.balances?.length ?? 0);
    const score =
      (conn.authStatus === 'passed' ? 1000 : 0) +
      (!snapshot.stale && activeReadingCount > 0 ? 200 : activeReadingCount > 0 ? 100 : 0) +
      (quota?.observedAt ? 10 : 0);
    candidates.push({
      entry: { connection: conn, reportsQuota, snapshot },
      score,
      observedAt: quota?.observedAt ?? 0,
    });
  }

  // Deduplicate subscription connections pointing to the same authenticated accountFingerprint
  // (keeps the healthiest / freshest entry so the same subscription never appears twice).
  const bestByFingerprint = new Map<string, Ranked>();
  for (const cand of candidates) {
    const conn = cand.entry.connection;
    if (supportsAccountFingerprintDedupe(conn.kind) && conn.accountFingerprint) {
      const key = `${conn.kind}:${conn.accountFingerprint}`;
      const prev = bestByFingerprint.get(key);
      if (
        !prev ||
        cand.score > prev.score ||
        (cand.score === prev.score && cand.observedAt > prev.observedAt) ||
        (cand.score === prev.score &&
          cand.observedAt === prev.observedAt &&
          (conn.createdAt ?? 0) > (prev.entry.connection.createdAt ?? 0))
      ) {
        bestByFingerprint.set(key, cand);
      }
    }
  }

  const emittedFingerprints = new Set<string>();
  const result: QuotaCandidateEntry[] = [];
  for (const cand of candidates) {
    const conn = cand.entry.connection;
    if (supportsAccountFingerprintDedupe(conn.kind) && conn.accountFingerprint) {
      const key = `${conn.kind}:${conn.accountFingerprint}`;
      if (emittedFingerprints.has(key)) continue;
      emittedFingerprints.add(key);
      result.push(bestByFingerprint.get(key)!.entry);
      continue;
    }
    result.push(cand.entry);
  }
  return result;
}
