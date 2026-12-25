import { buildInitialFlowInputValues, type MobileFlowSummary, type MobileScheduleSummary } from '../flows/flowStore';
import type { MobileBotSummary } from '../bots/botChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { ScheduleFrequency } from '../../components/schedules/ScheduleTimingFields';
import {
  formatEndAtForMobileInput,
  parseValidatedStopConditions,
} from '../../components/schedules/ScheduleStopConditionsSection';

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
      endAtText: formatEndAtForMobileInput(rule.endAt),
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
    date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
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
