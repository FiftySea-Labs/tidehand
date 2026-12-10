import type { Store } from '../../shared/host';
import { resolveConnectionProviderKey, supportsAccountFingerprintDedupe } from '../../shared/runtime-descriptors';
import type { UsageQuotaConnectionView, UsageQuotaWindowView } from '../../shared/usage';
import { supportsConnectionQuota } from '../models/quota-providers';
import { readQuotaSnapshot, TABLE } from '../models/routes';
import type { Connection } from '../models/types';

/**
 * Computes an elapsed-time pace marker inside a rolling quota window.
 * Returns the remaining-percent position where linear consumption should currently sit.
 */
export function computeQuotaPaceRemaining(
  durationMins: number | undefined,
  resetsAt: number | undefined,
  now: number,
): number | null {
  if (!durationMins || durationMins <= 0 || !resetsAt || resetsAt <= now) return null;
  const totalMs = durationMins * 60_000;
  const remainingMs = resetsAt - now;
  if (remainingMs >= totalMs) return null;
  const pct = (remainingMs / totalMs) * 100;
  return Math.max(2, Math.min(98, Math.round(pct * 10) / 10));
}

function windowLabel(minutes?: number): string {
  if (!minutes) return 'Limit';
  if (minutes < 120) return `${minutes}m`;
  if (minutes < 1_440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1_440)}d`;
}

export function queryUsageQuotas(
  store: Store,
  reportsQuotaFor?: (connection: Connection) => boolean,
  now = Date.now(),
): UsageQuotaConnectionView[] {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter((c) => !c.removed && !c.pendingLogin && c.enabled && !c.disconnected);
  const checkQuota = reportsQuotaFor ?? supportsConnectionQuota;

  type Candidate = {
    conn: Connection;
    view: UsageQuotaConnectionView;
    score: number;
  };

  const candidates: Candidate[] = [];
  for (const conn of connections) {
    const reportsQuota = checkQuota(conn);
    const snapshot = readQuotaSnapshot(store, conn, now);
    const quota = snapshot.quota;
    if (!reportsQuota && !quota) continue;
    // Skip incomplete subscription accounts that have never completed sign-in and have no cached quota.
    if (
      supportsAccountFingerprintDedupe(conn.kind) &&
      !conn.accountFingerprint &&
      conn.authStatus !== 'passed' &&
      !quota
    ) {
      continue;
    }
    const windows: UsageQuotaWindowView[] = (quota?.windows ?? [])
      .filter((w) => !w.resetsAt || w.resetsAt > now)
      .map((w) => ({
        ...w,
        label: w.label || windowLabel(w.minutes),
        paceRemainingPercent: computeQuotaPaceRemaining(w.minutes, w.resetsAt, now),
      }));
    const score =
      (conn.authStatus === 'passed' ? 1000 : 0) +
      (!snapshot.stale && windows.length > 0 ? 200 : windows.length > 0 ? 100 : 0) +
      (quota?.observedAt ? 10 : 0);
    candidates.push({
      conn,
      score,
      view: {
        connectionId: conn.id,
        connectionName: conn.name,
        harness: conn.kind,
        providerKey: resolveConnectionProviderKey(conn),
        accountLabel: conn.accountLabel,
        reportsQuota,
        observedAt: quota?.observedAt,
        stale: snapshot.stale,
        blocked: quota?.blocked,
        credits: quota?.credits,
        windows,
      },
    });
  }

  // Deduplicate subscription connections pointing to the same authenticated accountFingerprint
  // (keeps the healthiest / freshest entry so the same subscription never appears twice).
  const bestByFingerprint = new Map<string, Candidate>();
  for (const cand of candidates) {
    if (supportsAccountFingerprintDedupe(cand.conn.kind) && cand.conn.accountFingerprint) {
      const key = `${cand.conn.kind}:${cand.conn.accountFingerprint}`;
      const prev = bestByFingerprint.get(key);
      if (
        !prev ||
        cand.score > prev.score ||
        (cand.score === prev.score && (cand.view.observedAt ?? 0) > (prev.view.observedAt ?? 0)) ||
        (cand.score === prev.score &&
          (cand.view.observedAt ?? 0) === (prev.view.observedAt ?? 0) &&
          (cand.conn.createdAt ?? 0) > (prev.conn.createdAt ?? 0))
      ) {
        bestByFingerprint.set(key, cand);
      }
    }
  }

  const emittedFingerprints = new Set<string>();
  const result: UsageQuotaConnectionView[] = [];
  for (const cand of candidates) {
    if (supportsAccountFingerprintDedupe(cand.conn.kind) && cand.conn.accountFingerprint) {
      const key = `${cand.conn.kind}:${cand.conn.accountFingerprint}`;
      if (emittedFingerprints.has(key)) continue;
      emittedFingerprints.add(key);
      result.push(bestByFingerprint.get(key)!.view);
      continue;
    }
    result.push(cand.view);
  }
  return result;
}
