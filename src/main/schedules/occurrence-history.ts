import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isOwnerPolicy, resolveRunAccess, resolveRunPrincipalId } from '../remote/acl/grants';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl/types';
import type { Runtime } from '../runtime/runs';
import { formatNominalLocal } from './calendar';

export type ScheduleOccurrenceTrigger = 'schedule' | 'schedule_trial';

export type ScheduleOccurrence = Item & {
  scheduleId: string;
  scheduleVersion: number;
  scheduledForUtc?: number;
  nominalLocal: string;
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  trigger?: ScheduleOccurrenceTrigger;
  principalId?: string;
  actualStartedAt?: number;
  reason?: string;
  runId?: string;
  runStatus?: string;
};

interface ScheduleTimeZoneRow extends Item {
  timeZone?: string;
}

function parseNominalFallbackMs(nominalLocal: string | undefined): number {
  if (typeof nominalLocal !== 'string' || !nominalLocal.trim()) return 0;
  const parsed = Date.parse(nominalLocal.length === 16 ? `${nominalLocal}:00Z` : nominalLocal);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resolveOccurrenceSortTimestamp(
  occ: Pick<ScheduleOccurrence, 'actualStartedAt' | 'scheduledForUtc' | 'nominalLocal'>,
): number {
  if (typeof occ.actualStartedAt === 'number' && Number.isFinite(occ.actualStartedAt)) {
    return occ.actualStartedAt;
  }
  if (typeof occ.scheduledForUtc === 'number' && Number.isFinite(occ.scheduledForUtc)) {
    return occ.scheduledForUtc;
  }
  return parseNominalFallbackMs(occ.nominalLocal);
}

/**
 * Compares two schedule occurrences in reverse chronological order (newest first),
 * preferring actual execution timestamps over nominal strings so manual triggers
 * and clock-scheduled runs interleave accurately across timezones.
 */
export function compareOccurrencesDesc(a: ScheduleOccurrence, b: ScheduleOccurrence): number {
  const diff = resolveOccurrenceSortTimestamp(b) - resolveOccurrenceSortTimestamp(a);
  if (diff !== 0) return diff;
  const nominalDiff = (b.nominalLocal ?? '').localeCompare(a.nominalLocal ?? '');
  if (nominalDiff !== 0) return nominalDiff;
  return b.id.localeCompare(a.id);
}

/**
 * Builds the `schedule_occurrences` record persisted for an explicit manual
 * `schedules.runNow` (`schedule_trial`) execution.
 */
export function buildManualScheduleOccurrence(params: {
  scheduleId: string;
  scheduleVersion: number;
  requestId: string;
  timestamp: number;
  timeZone?: string;
  principalId?: string;
}): ScheduleOccurrence {
  const { scheduleId, scheduleVersion, requestId, timestamp, timeZone, principalId } = params;
  return {
    id: `${scheduleId}:trial:${requestId}`,
    scheduleId,
    scheduleVersion,
    scheduledForUtc: timestamp,
    nominalLocal: formatNominalLocal(timestamp, timeZone),
    status: 'claimed',
    trigger: 'schedule_trial',
    ...(principalId && principalId !== OWNER_PRINCIPAL_ID ? { principalId } : {}),
  };
}

/**
 * Enforces multi-principal isolation for schedule occurrences:
 * - Owners see all occurrences.
 * - Non-owners never see another non-owner's private manual trigger (`principalId`),
 *   and any linked run still present in the store must pass `resolveRunAccess`.
 */
export function isOccurrenceVisibleToPrincipal(
  store: Store,
  policy: PrincipalAclPolicy | undefined,
  occ: Partial<ScheduleOccurrence>,
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (typeof occ.principalId === 'string' && occ.principalId && occ.principalId !== OWNER_PRINCIPAL_ID) {
    if (occ.principalId !== policy.id) return false;
  }
  if (typeof occ.runId === 'string' && occ.runId) {
    const linkedRun = store.get<Run>(STORE_TABLES.runs, occ.runId);
    if (linkedRun && !resolveRunAccess(store, policy, linkedRun).readable) {
      return false;
    }
  }
  return true;
}

function readRunById(store: Store, runtime: Pick<Runtime, 'runs'> | undefined, runId: string): Run | undefined {
  if (runtime?.runs && typeof runtime.runs.get === 'function') {
    return runtime.runs.get(runId);
  }
  return store.get<Run>(STORE_TABLES.runs, runId);
}

/**
 * Returns unified schedule occurrence history combining persisted
 * `schedule_occurrences` rows with pre-existing legacy `schedule_trial` runs
 * that were started before manual occurrence persistence shipped.
 */
export function listUnifiedScheduleOccurrences(
  store: Store,
  runtime?: Pick<Runtime, 'runs'>,
  options?: {
    scheduleId?: string;
    limit?: number;
    principalPolicy?: PrincipalAclPolicy;
  },
): ScheduleOccurrence[] {
  const targetScheduleId = options?.scheduleId;
  const principalPolicy = options?.principalPolicy;

  const persisted = store
    .list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)
    .filter((item) => !targetScheduleId || item.scheduleId === targetScheduleId);

  const seenRunIds = new Set<string>();
  const merged: ScheduleOccurrence[] = [];

  for (const item of persisted) {
    if (typeof item.runId === 'string' && item.runId) {
      seenRunIds.add(item.runId);
    }
    if (!isOccurrenceVisibleToPrincipal(store, principalPolicy, item)) continue;
    const run = item.runId ? readRunById(store, runtime, item.runId) : undefined;
    merged.push({
      ...item,
      actualStartedAt: run?.startedAt,
      runStatus: run?.status,
    });
  }

  // Synthesize virtual manual occurrences for legacy `schedule_trial` runs that
  // do not yet have a corresponding row in `schedule_occurrences`.
  const scheduleTimeZones = new Map<string, string | undefined>();
  const resolveZone = (scheduleId: string): string | undefined => {
    if (scheduleTimeZones.has(scheduleId)) return scheduleTimeZones.get(scheduleId);
    const rule = store.get<ScheduleTimeZoneRow>(STORE_TABLES.schedules, scheduleId);
    const zone = typeof rule?.timeZone === 'string' ? rule.timeZone : undefined;
    scheduleTimeZones.set(scheduleId, zone);
    return zone;
  };

  for (const storedRun of store.list<Run>(STORE_TABLES.runs)) {
    if (storedRun?.request?.trigger !== 'schedule_trial') continue;
    const sid = storedRun.request.origin?.scheduleId;
    if (typeof sid !== 'string' || !sid) continue;
    if (targetScheduleId && sid !== targetScheduleId) continue;
    if (seenRunIds.has(storedRun.id)) continue;

    const liveRun = readRunById(store, runtime, storedRun.id) ?? storedRun;
    const principalId = resolveRunPrincipalId(liveRun);
    const createdAt =
      typeof liveRun.createdAt === 'number' && Number.isFinite(liveRun.createdAt) ? liveRun.createdAt : 0;
    const rawVersion = liveRun.request.origin?.scheduleVersion;
    const scheduleVersion = typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? rawVersion : 1;
    const synthetic: ScheduleOccurrence = {
      id: `${sid}:trial:${liveRun.id}`,
      scheduleId: sid,
      scheduleVersion,
      scheduledForUtc: createdAt || undefined,
      nominalLocal: formatNominalLocal(createdAt || liveRun.startedAt || 0, resolveZone(sid)),
      status: 'claimed',
      trigger: 'schedule_trial',
      ...(principalId !== OWNER_PRINCIPAL_ID ? { principalId } : {}),
      runId: liveRun.id,
      actualStartedAt: liveRun.startedAt,
      runStatus: liveRun.status,
    };
    if (!isOccurrenceVisibleToPrincipal(store, principalPolicy, synthetic)) continue;
    seenRunIds.add(liveRun.id);
    merged.push(synthetic);
  }

  merged.sort(compareOccurrencesDesc);
  if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
    return merged.slice(0, Math.max(0, Math.floor(options.limit)));
  }
  return merged;
}
