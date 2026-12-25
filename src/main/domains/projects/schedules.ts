import type { Item, Run, Store } from '../../../shared/host';
import type {
  ProjectRecord,
  ProjectScheduleHealthDot,
  ProjectScheduleItem,
  ProjectSchedulesSummary,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { evaluateProjectAutomationsConsent } from './manifest';

interface ScheduleRow extends Item {
  version?: number;
  name?: string;
  mode?: 'bot' | 'flow';
  targetId?: string;
  projectId?: string;
  enabled?: boolean;
  deleted?: boolean;
  frequency?: string;
  cron?: string;
  cronExpr?: string;
  hour?: number;
  minute?: number;
  weekdays?: number[];
  intervalMinutes?: number;
  nextAt?: number;
  autoPausedReason?: string;
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent' | 'manual';
  maxRuns?: number;
  completedRuns?: number;
  terminalIssue?: {
    kind: 'failed' | 'missed' | 'blocked';
    occurredAt: number;
    occurrenceId?: string;
    runId?: string;
    reason?: string;
  };
}

interface OccurrenceRow extends Item {
  scheduleId?: string;
  status?: 'claimed' | 'skipped' | 'missed' | 'blocked';
  actualStartedAt?: number;
  scheduledForUtc?: number;
  nominalLocal?: string;
  reason?: string;
  runId?: string;
  runStatus?: string;
}

interface WatcherRow extends Item {
  version?: number;
  botId?: string;
  projectId?: string;
  name?: string;
  kind?: 'file_added' | 'file_changed' | 'git_change';
  relativePath?: string;
  glob?: string;
  enabled?: boolean;
  lastTriggeredAt?: number;
  lastRunId?: string;
  runCount?: number;
}

function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, '0');
}

function formatScheduleRhythm(rule: ScheduleRow): string {
  if (typeof rule.cronExpr === 'string' && rule.cronExpr.trim()) return rule.cronExpr.trim();
  if (typeof rule.cron === 'string' && rule.cron.trim()) return rule.cron.trim();
  const time =
    typeof rule.hour === 'number' && typeof rule.minute === 'number'
      ? `${pad2(rule.hour)}:${pad2(rule.minute)}`
      : undefined;
  switch (rule.frequency) {
    case 'interval':
      return rule.intervalMinutes ? `Every ${rule.intervalMinutes}m` : 'Interval';
    case 'hourly':
      return typeof rule.minute === 'number' ? `Hourly :${pad2(rule.minute)}` : 'Hourly';
    case 'daily':
      return time ? `Daily ${time}` : 'Daily';
    case 'weekdays':
      return time ? `Weekdays ${time}` : 'Weekdays';
    case 'weekly':
      return time ? `Weekly ${time}` : 'Weekly';
    case 'monthly':
      return time ? `Monthly ${time}` : 'Monthly';
    case 'once':
      return 'One-time';
    default:
      return time ? `Scheduled ${time}` : 'Scheduled';
  }
}

function occurrenceTimestamp(occ: OccurrenceRow): number {
  if (typeof occ.actualStartedAt === 'number' && Number.isFinite(occ.actualStartedAt)) return occ.actualStartedAt;
  if (typeof occ.scheduledForUtc === 'number' && Number.isFinite(occ.scheduledForUtc)) return occ.scheduledForUtc;
  if (typeof occ.nominalLocal === 'string' && occ.nominalLocal.trim()) {
    const parsed = Date.parse(occ.nominalLocal.length === 16 ? `${occ.nominalLocal}:00Z` : occ.nominalLocal);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function classifyOccurrenceDot(occ: OccurrenceRow, run?: Run): ProjectScheduleHealthDot {
  if (occ.status === 'blocked' || occ.status === 'missed') return 'fail';
  if (occ.status === 'skipped') return 'quiet';
  const status = run?.status ?? occ.runStatus;
  if (status === 'failed' || status === 'cancelled') return 'fail';
  if (status === 'running' || status === 'queued' || status === 'waiting') return 'running';
  if (run?.result?.silentSkipped === true) return 'quiet';
  return 'ok';
}

function summarizeOccurrence(occ: OccurrenceRow, run?: Run): string | undefined {
  if (run?.error) return run.error;
  if (typeof run?.result?.summary === 'string' && run.result.summary.trim()) {
    return run.result.summary.trim().slice(0, 140);
  }
  if (typeof occ.reason === 'string' && occ.reason.trim()) {
    return occ.reason.trim().slice(0, 140);
  }
  return undefined;
}

function isSameLocalDay(ts: number, nowMs: number): boolean {
  const a = new Date(ts);
  const b = new Date(nowMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Aggregates all schedules across bound BOTs and Flows plus active workspace watchers
 * for a Project, enriched with last-7-occurrence health dots and pending SHA-256 consents.
 */
export function listProjectSchedules(
  store: Store,
  project: ProjectRecord,
  options: { nowMs?: number } = {},
): ProjectSchedulesSummary {
  const nowMs = options.nowMs ?? Date.now();
  const botIds = new Set<string>([project.leadBotId, ...(project.memberBotIds ?? [])]);
  const flowIds = new Set<string>(project.flowIds ?? []);

  const botNames = new Map<string, string>();
  for (const botId of botIds) {
    const bot = store.get<Item & { name?: string }>(STORE_TABLES.bots, botId);
    botNames.set(botId, bot?.name ?? botId);
  }
  const flowNames = new Map<string, string>();
  for (const flowId of flowIds) {
    const flow = store.get<Item & { name?: string }>(STORE_TABLES.flows, flowId);
    flowNames.set(flowId, flow?.name ?? flowId);
  }

  const allOccurrences = store.list<OccurrenceRow>(STORE_TABLES.schedule_occurrences);
  const occBySchedule = new Map<string, OccurrenceRow[]>();
  for (const occ of allOccurrences) {
    if (!occ.scheduleId) continue;
    const bucket = occBySchedule.get(occ.scheduleId) ?? [];
    bucket.push(occ);
    occBySchedule.set(occ.scheduleId, bucket);
  }

  const items: ProjectScheduleItem[] = [];
  let executedTodayCount = 0;

  for (const rule of store.list<ScheduleRow>(STORE_TABLES.schedules)) {
    if (rule.deleted) continue;
    if (typeof rule.projectId === 'string' && rule.projectId.trim() && rule.projectId.trim() !== project.id) continue;
    const mode = rule.mode;
    const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
    if (!targetId) continue;
    if (mode === 'bot' && !botIds.has(targetId)) continue;
    if (mode === 'flow' && !flowIds.has(targetId)) continue;
    if (mode !== 'bot' && mode !== 'flow') continue;

    const history = (occBySchedule.get(rule.id) ?? []).sort((a, b) => occurrenceTimestamp(b) - occurrenceTimestamp(a));
    const latest7 = history.slice(0, 7);
    const dotsChronological: ProjectScheduleHealthDot[] = [];
    for (let i = latest7.length - 1; i >= 0; i--) {
      const occ = latest7[i];
      const run = occ.runId ? store.get<Run>(STORE_TABLES.runs, occ.runId) : undefined;
      dotsChronological.push(classifyOccurrenceDot(occ, run));
    }
    while (dotsChronological.length < 7) {
      dotsChronological.unshift('empty');
    }

    for (const occ of history) {
      const ts = occurrenceTimestamp(occ);
      if (ts > 0 && isSameLocalDay(ts, nowMs) && occ.status === 'claimed') {
        executedTodayCount += 1;
        break;
      }
    }

    const latest = latest7[0];
    const latestRun = latest?.runId ? store.get<Run>(STORE_TABLES.runs, latest.runId) : undefined;
    const latestDot = latest ? classifyOccurrenceDot(latest, latestRun) : 'empty';
    const lastStatus: ProjectScheduleItem['lastStatus'] = latestDot === 'empty' ? 'idle' : latestDot;
    const isArchived = rule.archived === true;
    const hasFailure =
      !isArchived && (Boolean(rule.terminalIssue) || lastStatus === 'fail' || Boolean(rule.autoPausedReason));

    items.push({
      id: rule.id,
      ...(typeof rule.version === 'number' ? { version: rule.version } : {}),
      kind: 'schedule',
      name: rule.name || targetId,
      enabled: rule.enabled === true && !isArchived,
      targetKind: mode,
      targetId,
      targetName: mode === 'bot' ? (botNames.get(targetId) ?? targetId) : (flowNames.get(targetId) ?? targetId),
      rhythmLabel: formatScheduleRhythm(rule),
      ...(typeof rule.nextAt === 'number' && rule.enabled && !isArchived ? { nextAt: rule.nextAt } : {}),
      recentDots: dotsChronological,
      lastStatus,
      lastSummary: latest
        ? summarizeOccurrence(latest, latestRun)
        : (rule.terminalIssue?.reason ?? rule.autoPausedReason),
      ...(latest?.runId ? { lastRunId: latest.runId } : {}),
      ...(latest ? { lastRanAt: occurrenceTimestamp(latest) || undefined } : {}),
      hasFailure,
      ...(isArchived ? { archived: true } : {}),
      ...(typeof rule.archivedAt === 'number' ? { archivedAt: rule.archivedAt } : {}),
      ...(rule.archivedReason ? { archivedReason: rule.archivedReason } : {}),
      ...(typeof rule.maxRuns === 'number' ? { maxRuns: rule.maxRuns } : {}),
      ...(typeof rule.completedRuns === 'number' ? { completedRuns: rule.completedRuns } : {}),
      ...(!isArchived && rule.terminalIssue ? { terminalIssue: rule.terminalIssue } : {}),
    });
  }

  for (const watcher of store.list<WatcherRow>(STORE_TABLES.workspace_watchers)) {
    if (typeof watcher.projectId === 'string' && watcher.projectId.trim() && watcher.projectId.trim() !== project.id) {
      continue;
    }
    if (!watcher.botId || !botIds.has(watcher.botId)) continue;
    const lastRun = watcher.lastRunId ? store.get<Run>(STORE_TABLES.runs, watcher.lastRunId) : undefined;
    const lastStatus: ProjectScheduleItem['lastStatus'] =
      lastRun?.status === 'failed'
        ? 'fail'
        : lastRun?.status === 'running' || lastRun?.status === 'queued'
          ? 'running'
          : watcher.lastTriggeredAt
            ? 'ok'
            : 'idle';
    if (watcher.lastTriggeredAt && isSameLocalDay(watcher.lastTriggeredAt, nowMs)) {
      executedTodayCount += 1;
    }
    const targetPath = watcher.relativePath && watcher.relativePath !== '.' ? watcher.relativePath : '/';
    const rhythmLabel = watcher.glob ? `Watch ${targetPath} (${watcher.glob})` : `Watch ${targetPath}`;
    const dots: ProjectScheduleHealthDot[] = [
      'empty',
      'empty',
      'empty',
      'empty',
      'empty',
      'empty',
      lastStatus === 'idle' ? 'empty' : lastStatus,
    ];
    items.push({
      id: watcher.id,
      ...(typeof watcher.version === 'number' ? { version: watcher.version } : {}),
      kind: 'watcher',
      name: watcher.name || rhythmLabel,
      enabled: watcher.enabled === true,
      targetKind: 'bot',
      targetId: watcher.botId,
      targetName: botNames.get(watcher.botId) ?? watcher.botId,
      rhythmLabel,
      recentDots: dots,
      lastStatus,
      ...(lastRun?.error ? { lastSummary: lastRun.error } : {}),
      ...(watcher.lastRunId ? { lastRunId: watcher.lastRunId } : {}),
      ...(watcher.lastTriggeredAt ? { lastRanAt: watcher.lastTriggeredAt } : {}),
      hasFailure: lastStatus === 'fail',
    });
  }

  // Sort failures first, then active enabled schedules, then active paused, then archived.
  items.sort((a, b) => {
    const aArch = a.archived === true ? 1 : 0;
    const bArch = b.archived === true ? 1 : 0;
    if (aArch !== bArch) return aArch - bArch;
    if (a.hasFailure !== b.hasFailure) return a.hasFailure ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.nextAt !== undefined && b.nextAt !== undefined) return a.nextAt - b.nextAt;
    if (a.nextAt !== undefined) return -1;
    if (b.nextAt !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });

  const activeItems = items.filter((item) => item.archived !== true);
  const enabledCount = activeItems.filter((item) => item.enabled).length;
  const failedCount = activeItems.filter((item) => item.hasFailure).length;
  const upcoming = activeItems
    .map((item) => item.nextAt)
    .filter((ts): ts is number => typeof ts === 'number' && ts > 0)
    .sort((a, b) => a - b)[0];

  const consentEval = evaluateProjectAutomationsConsent(store, project);
  const pendingConsents = consentEval.items.filter((item) => item.status === 'pending_consent');

  return {
    enabledCount,
    executedTodayCount,
    failedCount,
    ...(upcoming !== undefined ? { nextAt: upcoming } : {}),
    items,
    pendingConsents,
  };
}
