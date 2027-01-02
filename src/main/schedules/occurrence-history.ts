import type { ScheduleChannelDeliveryReceipt } from '@tidehand/remote-protocol';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES, type ChannelOutboundDeliveryRecord } from '../../shared/store-tables';
import {
  canAccessSession,
  getBotGrantMode,
  getFlowGrantMode,
  isBotReadable,
  isOwnerPolicy,
  resolveRunAccess,
  resolveRunPrincipalId,
} from '../remote/acl/grants';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl/types';
import type { Runtime } from '../runtime/runs';
import { listScheduleOccurrencesByScheduleId, listScheduleTrialRuns } from '../storage/indexed-queries';
import { queryRunMetaByIds } from '../storage/run-meta';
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
  missedCount?: number;
  missedFromUtc?: number;
  channelDeliveries?: ScheduleChannelDeliveryReceipt[];
};

interface ScheduleRuleMeta extends Item {
  mode?: 'bot' | 'flow';
  targetId?: string;
  sessionId?: string;
  timeZone?: string;
  deleted?: boolean;
}

interface BotSessionVisibilityRow extends Item {
  botId?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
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
 * Checks whether a schedule rule (including any bound BOT conversation session)
 * is readable by `policy`, aligning with `isScheduleReadable` across RPCs and events.
 */
export function isScheduleRuleVisibleToPrincipal(
  store: Store,
  policy: PrincipalAclPolicy | undefined,
  rule: Partial<ScheduleRuleMeta> | undefined,
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (!rule) return false;
  const targetId = typeof rule.targetId === 'string' ? rule.targetId.trim() : '';
  if (!targetId) return false;
  if (rule.mode === 'flow') {
    return getFlowGrantMode(policy, targetId) !== 'none';
  }
  if (rule.mode === 'bot') {
    const botMode = getBotGrantMode(policy, targetId);
    if (!isBotReadable(botMode)) return false;
    if (typeof rule.sessionId === 'string' && rule.sessionId.trim()) {
      const sess = store.get<BotSessionVisibilityRow>(STORE_TABLES.bot_sessions, rule.sessionId.trim());
      if (!sess || sess.botId !== targetId || !canAccessSession(policy, botMode, sess, { store, botId: targetId })) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Enforces multi-principal isolation for schedule occurrences:
 * - Owners see all occurrences.
 * - Non-owners never see another non-owner's private manual trigger (`principalId`).
 * - Schedule rule and bound session readability are enforced when the rule exists.
 * - Linked runs pass `resolveRunAccess`; when an old `runs` row has been pruned,
 *   BOT rules with `chat_isolated` fail closed unless `occ.principalId === policy.id`.
 */
const TERMINAL_OCCURRENCE_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'partial']);

export function isOccurrenceVisibleToPrincipal(
  store: Store,
  policy: PrincipalAclPolicy | undefined,
  occ: Partial<ScheduleOccurrence>,
  preloadedRun?: Run,
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (typeof occ.principalId === 'string' && occ.principalId && occ.principalId !== OWNER_PRINCIPAL_ID) {
    if (occ.principalId !== policy.id) return false;
  }
  const rule =
    typeof occ.scheduleId === 'string' && occ.scheduleId
      ? store.get<ScheduleRuleMeta>(STORE_TABLES.schedules, occ.scheduleId)
      : undefined;
  if (rule && !isScheduleRuleVisibleToPrincipal(store, policy, rule)) {
    return false;
  }
  if (typeof occ.runId === 'string' && occ.runId) {
    const linkedRun = preloadedRun ?? queryRunMetaByIds(store, [occ.runId]).get(occ.runId);
    if (linkedRun) {
      if (linkedRun.request?.trigger === 'schedule_trial') {
        const runPrincipal = resolveRunPrincipalId(linkedRun);
        if (runPrincipal !== OWNER_PRINCIPAL_ID && runPrincipal !== policy.id) {
          return false;
        }
      }
      if (!resolveRunAccess(store, policy, linkedRun).readable) {
        return false;
      }
    } else if (rule?.mode === 'bot' && typeof rule.targetId === 'string') {
      // Fail closed after retention pruner deletes old `runs` rows: a `chat_isolated`
      // member must never suddenly gain visibility into owner or sibling BOT runs.
      const botMode = getBotGrantMode(policy, rule.targetId);
      if (!isBotReadable(botMode)) return false;
      if (botMode === 'chat_isolated' && occ.principalId !== policy.id) {
        return false;
      }
    }
  }
  return true;
}

function resolveOccurrenceRun(
  runId: string,
  runMetaById: ReadonlyMap<string, Run>,
  runtime: Pick<Runtime, 'runs'> | undefined,
): Run | undefined {
  const meta = runMetaById.get(runId);
  if (meta && TERMINAL_OCCURRENCE_RUN_STATUSES.has(meta.status)) {
    return meta;
  }
  if (runtime?.runs && typeof runtime.runs.get === 'function') {
    return runtime.runs.get(runId) ?? meta;
  }
  return meta;
}

/**
 * Returns unified schedule occurrence history combining persisted
 * `schedule_occurrences` rows with pre-existing legacy `schedule_trial` runs
 * that were started before manual occurrence persistence shipped.
 * Principal ACL filtering runs strictly before `limit` slicing so active
 * triggers by other principals cannot starve a caller's own history window.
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

  const scheduleMetaCache = new Map<string, ScheduleRuleMeta | undefined>();
  const getScheduleMeta = (scheduleId: string): ScheduleRuleMeta | undefined => {
    if (scheduleMetaCache.has(scheduleId)) return scheduleMetaCache.get(scheduleId);
    const rule = store.get<ScheduleRuleMeta>(STORE_TABLES.schedules, scheduleId);
    scheduleMetaCache.set(scheduleId, rule);
    return rule;
  };
  const shouldIncludeSchedule = (scheduleId: string): boolean => {
    if (targetScheduleId) return scheduleId === targetScheduleId;
    const rule = getScheduleMeta(scheduleId);
    if (rule?.deleted) return false;
    return true;
  };

  const persisted = targetScheduleId
    ? listScheduleOccurrencesByScheduleId<ScheduleOccurrence>(store, targetScheduleId)
    : store
        .list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)
        .filter((item) => shouldIncludeSchedule(item.scheduleId));

  const seenRunIds = new Set<string>();
  const merged: ScheduleOccurrence[] = [];

  const includeChannelDeliveries = !principalPolicy || isOwnerPolicy(principalPolicy);
  const deliveriesByRun = new Map<string, ScheduleChannelDeliveryReceipt[]>();
  if (includeChannelDeliveries) {
    const channelsById = new Map<string, { name?: string; platform?: string }>();
    for (const ch of store.list<Item & { name?: string; platform?: string }>(STORE_TABLES.channels)) {
      channelsById.set(ch.id, ch);
    }
    for (const row of store.list<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries)) {
      if (row.kind !== 'schedule_push' || typeof row.runId !== 'string' || !row.runId) continue;
      const status: ScheduleChannelDeliveryReceipt['status'] =
        row.status === 'failed' ? 'failed' : row.status === 'sending' ? 'sending' : 'sent';
      const chMeta = channelsById.get(row.channelId);
      const receipt: ScheduleChannelDeliveryReceipt = {
        channelId: row.channelId,
        ...(row.channelName || chMeta?.name ? { channelName: row.channelName ?? chMeta?.name } : {}),
        ...(row.platform || chMeta?.platform ? { platform: row.platform ?? chMeta?.platform } : {}),
        status,
        ...(typeof row.deliveredAt === 'number' ? { deliveredAt: row.deliveredAt } : {}),
        ...(typeof row.failedAt === 'number' ? { failedAt: row.failedAt } : {}),
        ...(typeof row.errorCode === 'string' && row.errorCode ? { errorCode: row.errorCode } : {}),
      };
      const existing = deliveriesByRun.get(row.runId);
      if (existing) existing.push(receipt);
      else deliveriesByRun.set(row.runId, [receipt]);
    }
  }

  const trialRuns = listScheduleTrialRuns(store, targetScheduleId);
  const allLinkedRunIds: string[] = [];
  for (const item of persisted) {
    if (typeof item.runId === 'string' && item.runId) allLinkedRunIds.push(item.runId);
  }
  for (const tr of trialRuns) {
    if (tr?.id) allLinkedRunIds.push(tr.id);
  }
  const runMetaById = queryRunMetaByIds(store, allLinkedRunIds);

  for (const item of persisted) {
    if (typeof item.runId === 'string' && item.runId) {
      seenRunIds.add(item.runId);
    }
    const run = item.runId ? resolveOccurrenceRun(item.runId, runMetaById, runtime) : undefined;
    if (!isOccurrenceVisibleToPrincipal(store, principalPolicy, item, run)) continue;
    const channelDeliveries = item.runId ? deliveriesByRun.get(item.runId) : undefined;
    merged.push({
      ...item,
      actualStartedAt: run?.startedAt,
      runStatus: run?.status,
      ...(channelDeliveries?.length ? { channelDeliveries } : {}),
    });
  }

  // Synthesize virtual manual occurrences for legacy `schedule_trial` runs that
  // do not yet have a corresponding row in `schedule_occurrences`.
  for (const storedRun of trialRuns) {
    if (storedRun?.request?.trigger !== 'schedule_trial') continue;
    const sid = storedRun.request.origin?.scheduleId;
    if (typeof sid !== 'string' || !sid) continue;
    if (!shouldIncludeSchedule(sid)) continue;
    if (seenRunIds.has(storedRun.id)) continue;

    const liveRun = resolveOccurrenceRun(storedRun.id, runMetaById, runtime) ?? storedRun;
    const principalId = resolveRunPrincipalId(liveRun);
    const createdAt =
      typeof liveRun.createdAt === 'number' && Number.isFinite(liveRun.createdAt) ? liveRun.createdAt : 0;
    const rawVersion = liveRun.request.origin?.scheduleVersion;
    const scheduleVersion = typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? rawVersion : 1;
    const rule = getScheduleMeta(sid);
    const zone = typeof rule?.timeZone === 'string' ? rule.timeZone : undefined;
    const synthetic: ScheduleOccurrence = {
      id: `${sid}:trial:${liveRun.id}`,
      scheduleId: sid,
      scheduleVersion,
      scheduledForUtc: createdAt || undefined,
      nominalLocal: formatNominalLocal(createdAt || liveRun.startedAt || 0, zone),
      status: 'claimed',
      trigger: 'schedule_trial',
      ...(principalId !== OWNER_PRINCIPAL_ID ? { principalId } : {}),
      runId: liveRun.id,
      actualStartedAt: liveRun.startedAt,
      runStatus: liveRun.status,
    };
    if (!isOccurrenceVisibleToPrincipal(store, principalPolicy, synthetic, liveRun)) continue;
    seenRunIds.add(liveRun.id);
    merged.push(synthetic);
  }

  merged.sort(compareOccurrencesDesc);
  if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
    return merged.slice(0, Math.max(0, Math.floor(options.limit)));
  }
  return merged;
}
