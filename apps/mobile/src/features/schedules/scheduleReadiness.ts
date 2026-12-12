import type { ScheduleChannelDeliveryReceipt } from '@tidehand/remote-protocol';
import {
  prepareFlowInputPayload,
  type MobileFlowInputField,
  type MobileScheduleOccurrence,
  type MobileScheduleReadinessBlocker,
  type MobileScheduleReadinessReport,
} from '../flows/flowStore';
import type { MobileRunSummary } from '../runs/runHistoryStore';
import { tMobile, type MobileLanguage } from '../../i18n';

export interface MobileScheduleHistoryItem {
  id: string;
  isTrial: boolean;
  trigger: 'schedule' | 'schedule_trial';
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  runStatus?: string;
  timestampMs: number;
  nominalLocal?: string;
  reason?: string;
  runId?: string;
  channelDeliveries?: ScheduleChannelDeliveryReceipt[];
}

export function formatScheduleReadinessBlockerMessage(
  blocker: MobileScheduleReadinessBlocker,
  language: MobileLanguage,
): string {
  const name = blocker.executorName || blocker.executor.id;
  const step = blocker.stepTitle || blocker.stepId || 'step';
  const tool = blocker.toolName || 'tool';
  const server = blocker.serverName || blocker.serverId || 'MCP';

  switch (blocker.code) {
    case 'EXECUTOR_ASK_POLICY':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerAsk', { name });
    case 'BOT_NOT_TRUSTED_FOR_SCHEDULE':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerBotNotTrusted', { name });
    case 'FLOW_NOT_TRUSTED_FOR_SCHEDULE':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerFlowNotTrusted', { name });
    case 'FLOW_UNPINNED_DELEGATION_STEP':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerUnpinned', { step });
    case 'FLOW_CHILD_BOT_NOT_TRUSTED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerChildBot', { name });
    case 'FLOW_CHILD_FLOW_NOT_TRUSTED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerChildFlow', { name });
    case 'FLOW_APPROVAL_STEP_BLOCKED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerApprovalStep', { step });
    case 'FLOW_MCP_GRANT_MISSING':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerMcpGrant', { tool });
    case 'FLOW_MCP_SERVER_UNHEALTHY':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerMcpUnhealthy', { server });
    case 'FLOW_MCP_DRIFT_DETECTED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerMcpDrift', { server });
    case 'FLOW_MCP_IRREVERSIBLE_TOOL':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerMcpIrreversible', { tool });
    case 'WORKSPACE_SKILLS_UNTRUSTED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerWorkspaceSkills', { name });
    case 'FLOW_NESTING_DEPTH_EXCEEDED':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerNestingDepth');
    case 'FLOW_CHILD_PRIVILEGE_DRIFT':
      return tMobile(language, 'mobile.flows.scheduleReadinessBlockerChildDrift', { name });
  }
}

export interface ScheduleUpgradeTarget {
  kind: 'bot' | 'flow';
  id: string;
  name: string;
}

/**
 * Deduplicates `canUpgradeToTrusted` blockers by executor identity so the banner
 * presents at most one one-tap upgrade button per BOT or Flow.
 */
export function dedupeScheduleUpgradeTargets(report: MobileScheduleReadinessReport | null): ScheduleUpgradeTarget[] {
  if (!report) return [];
  const seen = new Set<string>();
  const out: ScheduleUpgradeTarget[] = [];
  for (const blocker of report.blockers) {
    if (!blocker.canUpgradeToTrusted) continue;
    const key = `${blocker.executor.kind}:${blocker.executor.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: blocker.executor.kind,
      id: blocker.executor.id,
      name: blocker.executorName || blocker.executor.id,
    });
  }
  return out;
}

/**
 * Merges scheduled occurrence logs with `schedule_trial` runs belonging to the
 * same schedule rule, deduplicating by `runId` and sorting newest-first.
 */
export function mergeScheduleHistoryWithTrials(
  scheduleId: string,
  occurrences: readonly MobileScheduleOccurrence[],
  runs: readonly MobileRunSummary[],
): MobileScheduleHistoryItem[] {
  const trialRunIdSet = new Set<string>();
  for (const run of runs) {
    if (run.request?.trigger !== 'schedule_trial') continue;
    const originScheduleId =
      typeof run.request?.origin?.scheduleId === 'string' ? run.request.origin.scheduleId : undefined;
    if (originScheduleId === scheduleId && run.id) {
      trialRunIdSet.add(run.id);
    }
  }

  const seenRunIds = new Set<string>();
  const merged: MobileScheduleHistoryItem[] = [];

  for (const occ of occurrences) {
    if (occ.runId) seenRunIds.add(occ.runId);
    const isTrial = occ.trigger === 'schedule_trial' || Boolean(occ.runId && trialRunIdSet.has(occ.runId));
    merged.push({
      id: occ.id,
      isTrial,
      trigger: isTrial ? 'schedule_trial' : 'schedule',
      status: occ.status,
      ...(occ.runStatus ? { runStatus: occ.runStatus } : {}),
      timestampMs: occ.actualStartedAt ?? occ.scheduledForUtc ?? 0,
      nominalLocal: occ.nominalLocal,
      ...(occ.reason ? { reason: occ.reason } : {}),
      ...(occ.runId ? { runId: occ.runId } : {}),
      ...(occ.channelDeliveries?.length ? { channelDeliveries: occ.channelDeliveries } : {}),
    });
  }

  for (const run of runs) {
    if (run.request?.trigger !== 'schedule_trial') continue;
    const originScheduleId =
      typeof run.request?.origin?.scheduleId === 'string' ? run.request.origin.scheduleId : undefined;
    if (originScheduleId !== scheduleId) continue;
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);
    merged.push({
      id: `trial:${run.id}`,
      isTrial: true,
      trigger: 'schedule_trial',
      status: 'claimed',
      runStatus: run.status,
      timestampMs: run.startedAt ?? run.createdAt ?? 0,
      ...(run.error ? { reason: run.error } : {}),
      runId: run.id,
    });
  }

  return merged.sort((a, b) => b.timestampMs - a.timestampMs);
}

/**
 * Validates and prepares Flow schedule inputs while omitting `directory` fields
 * so remote clients never submit or overwrite host filesystem bindings.
 */
export function prepareScheduleFlowInputPayload(
  fields: readonly MobileFlowInputField[],
  values: Record<string, unknown>,
): { payload: Record<string, unknown>; errors: Record<string, string> } {
  const editableFields = fields.filter((f) => f.type !== 'directory');
  if (editableFields.length === 0) {
    return { payload: {}, errors: {} };
  }
  const res = prepareFlowInputPayload(editableFields, values);
  const cleanPayload: Record<string, unknown> = {};
  for (const field of editableFields) {
    if (Object.hasOwn(res.payload, field.name)) {
      cleanPayload[field.name] = res.payload[field.name];
    }
  }
  return { payload: cleanPayload, errors: res.errors };
}

const REDACTED_HOST_PATH_RE = /<host>\/|\/<user>\//i;

/**
 * Fallback sanitizer when saving a Flow schedule whose `inputFields` metadata has not
 * yet hydrated locally: strips entries whose values look like projector-redacted host
 * paths so the host can preserve its real local directory bindings without tripping L0.
 */
export function sanitizeFallbackScheduleInput(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && REDACTED_HOST_PATH_RE.test(v)) continue;
    if (Array.isArray(v) && v.some((item) => typeof item === 'string' && REDACTED_HOST_PATH_RE.test(item))) continue;
    out[k] = v;
  }
  return out;
}
