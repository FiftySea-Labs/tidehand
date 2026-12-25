/**
 * Shared schedule auto-archive & terminal lifecycle contracts used across
 * host scheduler, agent tools, remote protocol, Desktop, and Mobile.
 */

export type ScheduleEndedReason = 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent';

export type ScheduleArchivedReason = ScheduleEndedReason | 'manual';

export type ScheduleTerminalIssueKind = 'failed' | 'missed' | 'blocked';

export interface ScheduleTerminalIssue {
  kind: ScheduleTerminalIssueKind;
  occurredAt: number;
  occurrenceId?: string;
  runId?: string;
  reason?: string;
}

export const SCHEDULE_MAX_RUNS_MIN = 1;
export const SCHEDULE_MAX_RUNS_MAX = 1_000;

export interface ScheduleLifecycleFields {
  endAt?: number;
  endedAt?: number;
  endedReason?: ScheduleEndedReason;
  endNoticePostedAt?: number;
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: ScheduleArchivedReason;
  maxRuns?: number;
  completedRuns?: number;
  endingPendingDrain?: boolean;
  terminalIssue?: ScheduleTerminalIssue;
}

export function isScheduleArchived(rule: Pick<ScheduleLifecycleFields, 'archived'> | undefined | null): boolean {
  return rule?.archived === true;
}

export function hasScheduleTerminalIssue(
  rule: Pick<ScheduleLifecycleFields, 'archived' | 'terminalIssue'> | undefined | null,
): boolean {
  return Boolean(rule && rule.archived !== true && rule.terminalIssue);
}
