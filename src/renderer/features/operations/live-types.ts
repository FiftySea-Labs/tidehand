import type { ScheduleChannelDelivery, ScheduleChannelDeliveryReceipt } from '@tidehand/remote-protocol';
import type { Data, ModelSelection, ObjectRef } from '../../../shared/host';
import type { ScheduleFrequency } from '../../../shared/schedule-human';
import type {
  ScheduleArchivedReason,
  ScheduleEndedReason,
  ScheduleTerminalIssue,
} from '../../../shared/schedule-lifecycle';

export interface Schedule {
  id: string;
  version: number;
  name: string;
  owner: ObjectRef;
  mode: 'bot' | 'flow';
  targetId: string;
  sessionId?: string;
  instruction?: string;
  input?: Data;
  timeZone: string;
  frequency: ScheduleFrequency;
  date?: string;
  time: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
  enabled: boolean;
  nextAt?: number;
  endAt?: number;
  endedAt?: number;
  endedReason?: ScheduleEndedReason;
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: ScheduleArchivedReason;
  maxRuns?: number;
  completedRuns?: number;
  terminalIssue?: ScheduleTerminalIssue;
  autoPausedAt?: number;
  autoPausedReason?: string;
  catchUp?: boolean;
  silentByDefault?: boolean;
  channelDelivery?: ScheduleChannelDelivery;
  modelOverride?: ModelSelection;
}

export interface Occurrence {
  id: string;
  scheduleId: string;
  scheduledForUtc?: number;
  nominalLocal: string;
  actualStartedAt?: number;
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  trigger?: 'schedule' | 'schedule_trial';
  reason?: string;
  runId?: string;
  runStatus?: string;
  channelDeliveries?: ScheduleChannelDeliveryReceipt[];
}

export interface ScheduleListResult {
  rules: Schedule[];
  occurrences: Occurrence[];
}

export interface AttentionItem {
  id: string;
  version: number;
  runId: string;
  kind: 'input' | 'approval';
  status: string;
  details: Data;
  createdAt: number;
  expiresAt?: number;
  delegatedToOwner?: boolean;
  approvalViewMode?: 'actionable' | 'readonly_waiting';
  canCancelRequest?: boolean;
  cancelTargetRunId?: string;
  redactedCategory?: string;
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
}

export function isPending(item: AttentionItem): boolean {
  return item.status === 'pending' || item.status === 'waiting';
}
