import type { Store } from '../../shared/host';
import { resolveConnectionProviderKey } from '../../shared/runtime-descriptors';
import type { UsageQuotaConnectionView, UsageQuotaWindowView } from '../../shared/usage';
import { supportsConnectionQuota } from '../models/quota-providers';
import { selectQuotaCandidates } from '../models/quota-targets';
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
  const candidates = selectQuotaCandidates(store, reportsQuotaFor ?? supportsConnectionQuota, now, {
    includeNonReportingWithQuota: true,
  });

  return candidates.map(({ connection: conn, reportsQuota, snapshot }) => {
    const quota = snapshot.quota;
    const windows: UsageQuotaWindowView[] = (quota?.windows ?? [])
      .filter((w) => !w.resetsAt || w.resetsAt > now)
      .map((w) => ({
        ...w,
        label: w.label || windowLabel(w.minutes),
        paceRemainingPercent: computeQuotaPaceRemaining(w.minutes, w.resetsAt, now),
      }));
    return {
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
      ...(quota?.balances?.length ? { balances: quota.balances } : {}),
    };
  });
}
