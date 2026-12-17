import { HostError, type Store } from '../../shared/host';
import { ANTIGRAVITY_AUTO_REFRESH_TTL_MS, ANTIGRAVITY_MIN_MANUAL_REFRESH_MS } from './antigravity-quota';
import { destination, readQuota, readQuotaWithMeta, writeQuota } from './routes';
import { failureCode, type Connection, type Runtime } from './types';

type Job = { request?: Promise<void>; nextAttempt?: number; failures: number };
const jobsByStore = new WeakMap<Store, Map<string, Job>>();
const baseBackoff = 5 * 60_000;
const QUOTA_STALE_OK_MS = 5 * 60_000;
const QUOTA_COLD_WAIT_MS = 400;

export function refreshAccountQuota(
  store: Store,
  connection: Connection,
  runtime: Runtime,
  options?: { force?: boolean },
): Promise<void> {
  if (connection.kind === 'antigravity' && connection.authMode === 'api-key') {
    return Promise.reject(new HostError('MODEL_QUOTA_UNAVAILABLE'));
  }
  const read = runtime.quota;
  if (!connection.enabled || !read) return Promise.reject(new HostError('MODEL_QUOTA_UNAVAILABLE'));
  const force = options?.force === true;
  const jobs = jobsByStore.get(store) ?? new Map<string, Job>();
  jobsByStore.set(store, jobs);
  const id = destination(connection);
  const job = jobs.get(id) ?? { failures: 0 };
  jobs.set(id, job);
  if (job.request) return job.request;
  const now = Date.now();
  const { quota: cached, strippedLegacySyntheticWindow } = readQuotaWithMeta(store, connection, now);
  const windowReset = cached?.windows.some(
    (window) => window.resetsAt && cached.observedAt < window.resetsAt && window.resetsAt <= now,
  );
  const autoTtlMs = connection.kind === 'antigravity' ? ANTIGRAVITY_AUTO_REFRESH_TTL_MS : 4 * 60_000;
  if (!force && cached && !strippedLegacySyntheticWindow && !windowReset && now - cached.observedAt < autoTtlMs) {
    return Promise.resolve();
  }
  // Throttle manual clicks for Antigravity CLI subprocess probes so repeated clicks reuse
  // a recent snapshot instead of spawning redundant `agy -p /usage` processes.
  if (
    force &&
    connection.kind === 'antigravity' &&
    cached &&
    !windowReset &&
    now - cached.observedAt < ANTIGRAVITY_MIN_MANUAL_REFRESH_MS
  ) {
    return Promise.resolve();
  }
  if (!force && job.nextAttempt && job.nextAttempt > now) {
    return cached
      ? Promise.resolve()
      : Promise.reject(new HostError('MODEL_QUOTA_UNAVAILABLE', { retryAt: job.nextAttempt, backoff: true }));
  }
  const request = read(connection)
    .then((quota) => {
      writeQuota(store, connection, quota);
      job.failures = 0;
      job.nextAttempt = undefined;
    })
    .catch((error: unknown) => {
      const delay = Math.min(60 * 60_000, baseBackoff * 2 ** Math.min(job.failures, 4));
      job.failures++;
      job.nextAttempt = Date.now() + delay;
      if (!cached || force)
        throw new HostError(failureCode(error, 'MODEL_QUOTA_UNAVAILABLE'), { retryAt: job.nextAttempt });
    })
    .finally(() => {
      job.request = undefined;
      if (!job.nextAttempt) jobs.delete(id);
    });
  job.request = request;
  return request;
}

export async function refreshRoutingQuota(
  store: Store,
  connections: Connection[],
  runtimeFor: (connection: Connection) => Runtime,
  signal: AbortSignal,
  options?: { waitMs?: number },
): Promise<void> {
  // Never spawn `agy -p /usage` on the message-dispatch routing preflight hot path;
  // routing consumes cached Antigravity snapshots updated via explicit or usage-page refreshes.
  const eligible = connections.filter((connection) => connection.kind !== 'antigravity');
  if (!eligible.length || signal.aborted) return;
  const now = Date.now();
  const coldWait: Promise<void>[] = [];
  for (const connection of eligible.slice(0, 8)) {
    const cached = readQuota(store, connection, now);
    const hasWarmCache = Boolean(cached && now - cached.observedAt <= QUOTA_STALE_OK_MS);
    const req = refreshAccountQuota(store, connection, runtimeFor(connection)).catch(() => {});
    // SWR: warm cached quotas return in 0ms while refreshing in the background.
    if (!hasWarmCache) coldWait.push(req);
  }
  if (!coldWait.length) return;
  const waitMs = options?.waitMs ?? QUOTA_COLD_WAIT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(coldWait),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
