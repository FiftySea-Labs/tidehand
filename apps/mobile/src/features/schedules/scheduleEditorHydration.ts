import { formatScheduleWallTime, parseScheduleWallTime } from '@tidehand/remote-protocol';
import { buildInitialFlowInputValues, type MobileFlowSummary, type MobileScheduleSummary } from '../flows/flowStore';
import type { MobileBotSummary } from '../bots/botChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { ScheduleFrequency } from '../../components/schedules/ScheduleTimingFields';

const INT_ONLY_RE = /^\d+$/;
const LOCAL_DATE_TIME_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Parses a user-entered stop date or date-time in the schedule timezone without UTC drift
 * (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm`, `YYYY/MM/DD HH:mm`, or ISO-8601 with explicit offset).
 * Date-only inputs resolve to `23:59` so the selected day remains inclusive.
 */
export function parseLocalEndAtInput(raw: string, timeZone?: string): number | null {
  const clean = raw.trim();
  if (!clean) return null;
  const localMatch = LOCAL_DATE_TIME_RE.exec(clean);
  if (localMatch) {
    const year = Number.parseInt(localMatch[1]!, 10);
    const month = Number.parseInt(localMatch[2]!, 10);
    const day = Number.parseInt(localMatch[3]!, 10);
    const hasTime = localMatch[4] !== undefined;
    const hour = hasTime ? Number.parseInt(localMatch[4]!, 10) : 23;
    const minute = hasTime ? Number.parseInt(localMatch[5]!, 10) : 59;
    const second = localMatch[6] !== undefined ? Number.parseInt(localMatch[6], 10) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    if (timeZone) {
      const two = (value: number) => String(value).padStart(2, '0');
      const wall = `${year}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}`;
      const start = parseScheduleWallTime(wall, timeZone);
      return start !== undefined && start > 0 ? start + second * 1000 : null;
    }
    const dt = new Date(year, month - 1, day, hour, minute, second, 0);
    if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
      return null;
    }
    const ms = dt.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
  }
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(clean)) {
    const parsed = Date.parse(clean);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  }
  return null;
}

export function parseValidatedStopConditions(params: {
  frequency: string;
  timeZone?: string;
  endAtText: string;
  maxRunsText: string;
  existingEndAt?: number;
  existingMaxRuns?: number;
  language: MobileLanguage;
}):
  | {
      ok: true;
      endAt?: number | null;
      maxRuns?: number | null;
    }
  | {
      ok: false;
      error: string;
    } {
  const { frequency, endAtText, maxRunsText, existingEndAt, existingMaxRuns, language } = params;
  if (frequency === 'once') {
    return { ok: true };
  }

  let endAt: number | null | undefined;
  const cleanEnd = endAtText.trim();
  if (cleanEnd) {
    // An existing instant may be inside the second occurrence of a DST fold, or contain sub-minute precision.
    const parsed =
      existingEndAt !== undefined && cleanEnd === formatEndAtForMobileInput(existingEndAt, params.timeZone)
        ? existingEndAt
        : parseLocalEndAtInput(cleanEnd, params.timeZone);
    if (parsed === null) {
      return {
        ok: false,
        error: tMobile(language, 'mobile.flows.endAtInvalid'),
      };
    }
    endAt = parsed;
  } else if (existingEndAt !== undefined) {
    endAt = null;
  }

  let maxRuns: number | null | undefined;
  const cleanMax = maxRunsText.trim();
  if (cleanMax) {
    if (!INT_ONLY_RE.test(cleanMax)) {
      return {
        ok: false,
        error: tMobile(language, 'mobile.flows.limitHint'),
      };
    }
    const parsedMax = Number.parseInt(cleanMax, 10);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 1_000) {
      return {
        ok: false,
        error: tMobile(language, 'mobile.flows.limitHint'),
      };
    }
    maxRuns = parsedMax;
  } else if (existingMaxRuns !== undefined) {
    maxRuns = null;
  }

  return { ok: true, endAt, maxRuns };
}

export function formatEndAtForMobileInput(ms?: number, timeZone?: string): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (timeZone) return formatScheduleWallTime(ms, timeZone).replace('T', ' ') || new Date(ms).toISOString();
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Resolves the `enabled` flag sent when saving from the Mobile schedule editor:
 * rescheduling an archived or terminal-issue rule automatically re-enables it so the host
 * clears `archived`/`terminalIssue` and resumes scheduling (matching Desktop `ScheduleEditor`).
 */
export function resolveMobileScheduleEnabledOnSave(
  rule?: Pick<MobileScheduleSummary, 'enabled' | 'archived' | 'terminalIssue'> | null,
): boolean {
  if (!rule) return true;
  if (rule.archived || rule.terminalIssue) return true;
  return rule.enabled;
}

function tomorrowLocalIso(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface MobileScheduleEditorDraft {
  name: string;
  mode: 'bot' | 'flow';
  targetId: string;
  deliveryMode: 'conversation' | 'background';
  sessionId: string;
  instruction: string;
  frequency: ScheduleFrequency;
  time: string;
  weekday: string;
  dayOfMonth: string;
  minute: string;
  intervalMinutes: string;
  date: string;
  cronExpr: string;
  timeZone: string;
  endAtText: string;
  maxRunsText: string;
  catchUp: boolean;
  silentByDefault: boolean;
  modelOverride: Record<string, unknown> | undefined;
  flowInputs: Record<string, unknown>;
}

/**
 * Computes the initial form draft when opening the Mobile Schedule Editor for edit,
 * duplicate, or fresh creation modes.
 */
export function buildInitialScheduleEditorDraft(params: {
  rule?: MobileScheduleSummary | null;
  duplicateFrom?: MobileScheduleSummary | null;
  defaultTarget?: { mode: 'bot' | 'flow'; targetId: string };
  defaultSessionId?: string;
  flows: readonly MobileFlowSummary[];
  creatableBots: readonly MobileBotSummary[];
  creatableFlows: readonly MobileFlowSummary[];
  fallbackTimeZone: string;
  language: MobileLanguage;
}): MobileScheduleEditorDraft {
  const {
    rule,
    duplicateFrom,
    defaultTarget,
    defaultSessionId,
    flows,
    creatableBots,
    creatableFlows,
    fallbackTimeZone,
    language,
  } = params;

  if (rule) {
    const existingSess = rule.sessionId ?? '';
    const boundFlow = flows.find((f) => f.id === rule.targetId);
    return {
      name: rule.name,
      mode: rule.mode ?? 'flow',
      targetId: rule.targetId ?? '',
      deliveryMode: existingSess ? 'conversation' : 'background',
      sessionId: existingSess,
      instruction: rule.instruction ?? '',
      frequency: (rule.frequency as ScheduleFrequency) || 'daily',
      time: rule.time ?? '09:00',
      weekday: String(rule.weekday ?? 1),
      dayOfMonth: String(rule.dayOfMonth ?? 1),
      minute: String(rule.minute ?? 0),
      intervalMinutes: String(rule.intervalMinutes ?? 120),
      date: rule.date ?? '',
      cronExpr: rule.cronExpr ?? '0 9 * * 1-5',
      timeZone: rule.timeZone ?? fallbackTimeZone,
      endAtText: formatEndAtForMobileInput(rule.endAt, rule.timeZone ?? fallbackTimeZone),
      maxRunsText: typeof rule.maxRuns === 'number' ? String(rule.maxRuns) : '',
      catchUp: rule.catchUp === true,
      silentByDefault: rule.silentByDefault === true,
      modelOverride: rule.modelOverride,
      flowInputs: {
        ...buildInitialFlowInputValues(boundFlow?.inputFields ?? []),
        ...(rule.input ?? {}),
      },
    };
  }

  const dup = duplicateFrom;
  const defMode = dup
    ? (dup.mode ?? (dup.owner?.kind === 'bot' ? 'bot' : 'flow'))
    : (defaultTarget?.mode ?? (creatableFlows.length > 0 ? 'flow' : 'bot'));
  const requestedTarget = dup ? (dup.targetId ?? dup.owner?.id) : defaultTarget?.targetId;
  const requestedValid =
    requestedTarget &&
    (defMode === 'flow'
      ? creatableFlows.some((f) => f.id === requestedTarget)
      : creatableBots.some((b) => b.id === requestedTarget));
  const defTarget = requestedValid
    ? requestedTarget
    : defMode === 'flow'
      ? (creatableFlows[0]?.id ?? '')
      : (creatableBots[0]?.id ?? '');
  const defSess = defMode === 'bot' ? (dup?.sessionId ?? defaultSessionId ?? '') : '';
  const defFlow = defMode === 'flow' ? creatableFlows.find((f) => f.id === defTarget) : undefined;

  return {
    name: dup ? `${dup.name}${tMobile(language, 'mobile.flows.scheduleDuplicateSuffix')}` : '',
    mode: defMode,
    targetId: defTarget,
    deliveryMode: defSess ? 'conversation' : 'background',
    sessionId: defSess,
    instruction: dup?.instruction ?? '',
    frequency: (dup?.frequency as ScheduleFrequency) || 'weekdays',
    time: dup?.time ?? '09:00',
    weekday: String(dup?.weekday ?? 1),
    dayOfMonth: String(dup?.dayOfMonth ?? 1),
    minute: String(dup?.minute ?? 0),
    intervalMinutes: String(dup?.intervalMinutes ?? 120),
    date: tomorrowLocalIso(),
    cronExpr: dup?.cronExpr ?? '0 9 * * 1-5',
    timeZone: dup?.timeZone ?? fallbackTimeZone,
    endAtText: '',
    maxRunsText: typeof dup?.maxRuns === 'number' ? String(dup.maxRuns) : '',
    catchUp: dup?.catchUp === true,
    silentByDefault: dup?.silentByDefault === true,
    modelOverride: dup?.modelOverride,
    flowInputs: {
      ...buildInitialFlowInputValues(defFlow?.inputFields ?? []),
      ...(dup?.input ?? {}),
    },
  };
}

/**
 * Serializes the mobile schedule editor timing fields into the RPC preview/save payload.
 */
export function buildScheduleTimingPayload(params: {
  frequency: ScheduleFrequency;
  timeZone: string;
  time: string;
  weekday: string;
  dayOfMonth: string;
  minute: string;
  intervalMinutes: string;
  date: string;
  cronExpr: string;
  endAtText: string;
  maxRunsText: string;
  existingEndAt?: number;
  existingMaxRuns?: number;
  language: MobileLanguage;
}): Record<string, unknown> {
  const { frequency, timeZone, time, weekday, dayOfMonth, minute, intervalMinutes, date, cronExpr } = params;
  const out: Record<string, unknown> = { frequency, timeZone };
  if (
    frequency === 'daily' ||
    frequency === 'weekdays' ||
    frequency === 'weekly' ||
    frequency === 'monthly' ||
    frequency === 'once'
  ) {
    out.time = time.trim() || '09:00';
  }
  if (frequency === 'weekly') out.weekday = Number(weekday) || 1;
  if (frequency === 'monthly') out.dayOfMonth = Number(dayOfMonth) || 1;
  if (frequency === 'hourly') out.minute = Number(minute) || 0;
  if (frequency === 'interval') out.intervalMinutes = Math.max(5, Number(intervalMinutes) || 60);
  if (frequency === 'once') out.date = date.trim();
  if (frequency === 'cron') out.cronExpr = cronExpr.trim();
  const stopCond = parseValidatedStopConditions({
    frequency,
    timeZone,
    endAtText: params.endAtText,
    maxRunsText: params.maxRunsText,
    existingEndAt: params.existingEndAt,
    existingMaxRuns: params.existingMaxRuns,
    language: params.language,
  });
  if (stopCond.ok) {
    if (stopCond.endAt !== undefined) out.endAt = stopCond.endAt;
    if (stopCond.maxRuns !== undefined) out.maxRuns = stopCond.maxRuns;
  }
  return out;
}
