import { HostError, type Data, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { PrincipalAclPolicy } from '../remote/acl';
import { postScheduleEndNoticeIfNeeded } from '../schedules/end-time-and-cleanup';
import { assertWritableRule, resolveScheduleRule, type ScheduleRuleRecord } from './schedule-tool-helpers';

/**
 * Executes `schedule_complete` so a BOT can mark a temporary or goal-oriented schedule
 * complete, deactivate it immediately, and post a single zero-LLM closure notice to its
 * bound conversation without requiring human intervention to stop a finished watcher.
 */
export function executeScheduleComplete(params: {
  store: Store;
  run: Run;
  scheduleId: string;
  summary?: string;
  principalPolicy?: PrincipalAclPolicy;
  onScheduleChanged?: (scheduleId: string, exemptRunId?: string) => void;
  nowMs?: number;
}): Data {
  const { store, run, scheduleId, summary, principalPolicy, onScheduleChanged } = params;
  const nowMs = params.nowMs ?? Date.now();
  const resolved = resolveScheduleRule(store, run, scheduleId, 'mutate', principalPolicy);
  const existing = resolved.rule;
  assertWritableRule(run, existing, 'schedule_complete', principalPolicy);
  if (resolved.deleted) {
    throw new HostError('SCHEDULE_DELETED', {
      scheduleId: existing.id,
      name: existing.name,
      mode: existing.mode,
    });
  }

  if ((existing.archived === true || typeof existing.endedAt === 'number') && !existing.enabled) {
    return {
      completed: true,
      alreadyEnded: true,
      archived: true,
      scheduleId: existing.id,
      version: existing.version,
      endedAt: existing.endedAt ?? existing.archivedAt,
      endedReason: existing.endedReason ?? 'completed_by_agent',
      archivedAt: existing.archivedAt ?? existing.endedAt,
      archivedReason: existing.archivedReason ?? existing.endedReason ?? 'completed_by_agent',
    };
  }

  const nextRule: ScheduleRuleRecord = {
    ...existing,
    enabled: false,
    archived: true,
    archivedAt: nowMs,
    archivedReason: 'completed_by_agent',
    point: undefined,
    nextAt: undefined,
    endingPendingDrain: undefined,
    terminalIssue: undefined,
    endedAt: nowMs,
    endedReason: 'completed_by_agent',
    version: existing.version + 1,
  };

  let saved!: ScheduleRuleRecord;
  store.transaction(() => {
    const noticePosted = postScheduleEndNoticeIfNeeded(store, nextRule, nowMs, summary);
    saved = store.put<ScheduleRuleRecord>(STORE_TABLES.schedules, {
      ...nextRule,
      ...(noticePosted ? { endNoticePostedAt: nowMs } : {}),
    });
  });

  const exemptRunId = run.request.origin?.scheduleId === saved.id ? run.id : undefined;
  onScheduleChanged?.(saved.id, exemptRunId);
  return {
    completed: true,
    archived: true,
    scheduleId: saved.id,
    version: saved.version,
    name: saved.name,
    endedAt: saved.endedAt,
    endedReason: saved.endedReason,
    archivedAt: saved.archivedAt,
    archivedReason: saved.archivedReason,
  };
}
