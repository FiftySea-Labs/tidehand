import {
  type BotEventWaitPublic,
  EXTENDED_CONTEXT_SOFT_CAP,
  LEGACY_EXTENDED_CONTEXT_SOFT_CAP,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileScheduleSummary } from '../flows/flowStore';
import type { MobileFollowUpRecord } from './controlAndInsightsStore';
import { formatEffortLabel, type ResolvedMobileModelSelection } from './modelSelection';

export type ContextMeterTone = 'danger' | 'warning' | 'accent';

export const LIVE_CONTEXT_REFRESH_THROTTLE_MS = 1_200;

export interface ThrottledRefreshController {
  /** Schedules or immediately runs the action respecting the minimum interval. */
  trigger: () => void;
  /** Marks an external immediate refresh as having just run and clears any pending trailing call. */
  markInvoked: () => void;
  /** Cancels any pending trailing timer. */
  cancel: () => void;
}

type TimerHandle = ReturnType<typeof setTimeout> | number;

/**
 * Leading + trailing throttle controller used to coalesce high-frequency `run.usage`
 * topic events into bounded `conversations.context` refreshes during long tool loops.
 */
export function createThrottledRefresh(
  onRefresh: () => void,
  intervalMs = LIVE_CONTEXT_REFRESH_THROTTLE_MS,
  deps?: {
    now?: () => number;
    schedule?: (fn: () => void, delayMs: number) => TimerHandle;
    clear?: (handle: TimerHandle) => void;
  },
): ThrottledRefreshController {
  const now = deps?.now ?? Date.now;
  const schedule: (fn: () => void, delayMs: number) => TimerHandle =
    deps?.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
  const clear: (handle: TimerHandle) => void =
    deps?.clear ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let lastInvokedAt = -Infinity;
  let pendingTimer: TimerHandle | null = null;

  const cancel = () => {
    if (pendingTimer !== null) {
      clear(pendingTimer);
      pendingTimer = null;
    }
  };

  const runNow = () => {
    cancel();
    lastInvokedAt = now();
    onRefresh();
  };

  return {
    trigger() {
      const elapsed = now() - lastInvokedAt;
      if (elapsed >= intervalMs) {
        runNow();
        return;
      }
      if (pendingTimer !== null) return;
      const delay = Math.max(0, intervalMs - elapsed);
      pendingTimer = schedule(() => {
        pendingTimer = null;
        lastInvokedAt = now();
        onRefresh();
      }, delay);
    },
    markInvoked() {
      cancel();
      lastInvokedAt = now();
    },
    cancel,
  };
}

export function computeContextMeter(percent?: number | null): { percent: number; tone: ContextMeterTone } {
  const clamped =
    typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
  const tone: ContextMeterTone = clamped >= 90 ? 'danger' : clamped >= 75 ? 'warning' : 'accent';
  return { percent: clamped, tone };
}

export { EXTENDED_CONTEXT_SOFT_CAP };

export interface MobileContextGaugeDisplay {
  meterWindowTokens: number;
  percent: number;
  tone: ContextMeterTone;
  thresholdTokens: number | null;
  thresholdPercent: number | null;
  isSoftCapped: boolean;
  supportsExtendedContext: boolean;
}

/**
 * Resolves mobile context meter metrics against the effective auto-compaction window so soft-capped
 * 1M models align percentage, warning tone, and the visual threshold marker to the active budget.
 */
export function resolveMobileContextGauge(
  snap?: {
    usedTokens: number;
    windowTokens: number;
    effectiveAutoCompactWindow?: number;
    autoCompactAtTokens?: number;
    allowExtendedContextWindow?: boolean;
    percent?: number;
  } | null,
  botAllowExtendedContextWindow?: boolean,
): MobileContextGaugeDisplay {
  if (!snap || snap.windowTokens <= 0) {
    return {
      meterWindowTokens: 0,
      percent: 0,
      tone: 'accent',
      thresholdTokens: null,
      thresholdPercent: null,
      isSoftCapped: false,
      supportsExtendedContext: false,
    };
  }
  const meterWindowTokens =
    typeof snap.effectiveAutoCompactWindow === 'number' && snap.effectiveAutoCompactWindow > 0
      ? snap.effectiveAutoCompactWindow
      : snap.windowTokens;
  const rawPercent =
    meterWindowTokens > 0
      ? Math.min(100, Math.max(0, (snap.usedTokens / meterWindowTokens) * 100))
      : (snap.percent ?? 0);
  const meter = computeContextMeter(rawPercent);
  const thresholdTokens =
    typeof snap.autoCompactAtTokens === 'number' &&
    snap.autoCompactAtTokens > 0 &&
    snap.autoCompactAtTokens < meterWindowTokens
      ? snap.autoCompactAtTokens
      : null;
  const thresholdPercent =
    thresholdTokens !== null ? Math.min(100, Math.max(0, (thresholdTokens / meterWindowTokens) * 100)) : null;
  const allowExtended =
    typeof snap.allowExtendedContextWindow === 'boolean'
      ? snap.allowExtendedContextWindow
      : botAllowExtendedContextWindow === true;
  return {
    meterWindowTokens,
    percent: meter.percent,
    tone: meter.tone,
    thresholdTokens,
    thresholdPercent,
    isSoftCapped: snap.windowTokens > meterWindowTokens,
    supportsExtendedContext:
      snap.windowTokens > EXTENDED_CONTEXT_SOFT_CAP ||
      snap.windowTokens > meterWindowTokens ||
      (allowExtended && snap.windowTokens > LEGACY_EXTENDED_CONTEXT_SOFT_CAP),
  };
}

export function buildBotModelMetaParts(
  resolvedModel: ResolvedMobileModelSelection | undefined,
  language: MobileLanguage,
): string[] {
  if (!resolvedModel) return [];
  const parts: string[] = [];
  if (resolvedModel.providerName) parts.push(resolvedModel.providerName);
  if (resolvedModel.isAcpPlugin && !/\bacp\b/iu.test(resolvedModel.providerName ?? '')) {
    parts.push(tMobile(language, 'mobile.bots.acpAgentTag'));
  }
  if (resolvedModel.streamingMode === 'step-committed') {
    parts.push(tMobile(language, 'mobile.bots.stepCommittedOutput'));
  }
  const effortLabel = formatEffortLabel(resolvedModel.effort, language, false);
  if (effortLabel) parts.push(effortLabel);
  if (resolvedModel.fast) parts.push(tMobile(language, 'mobile.bots.fast'));
  if (resolvedModel.source === 'workspace') {
    parts.push(tMobile(language, 'mobile.bots.default'));
  }
  return parts;
}

export type BotInspectorActivityEntry =
  | { kind: 'runs_link' }
  | { kind: 'proactive' }
  | { kind: 'webhooks' }
  | { kind: 'wait'; item: BotEventWaitPublic }
  | { kind: 'followup'; item: MobileFollowUpRecord }
  | { kind: 'schedule'; item: MobileScheduleSummary }
  | { kind: 'schedule_actions' }
  | { kind: 'empty_followups' };

export interface BotInspectorActivitySection {
  key: string;
  title: string;
  data: BotInspectorActivityEntry[];
}

export function buildBotInspectorActivitySections(params: {
  language: MobileLanguage;
  proactiveSupported?: boolean;
  webhookCount: number;
  activeWaits: readonly BotEventWaitPublic[];
  openFollowUps: readonly MobileFollowUpRecord[];
  botSchedules: readonly MobileScheduleSummary[];
  canCreateSchedule?: boolean;
  hasViewAllSchedules?: boolean;
  hasRecentRunsLink?: boolean;
}): BotInspectorActivitySection[] {
  const {
    language,
    proactiveSupported,
    webhookCount,
    activeWaits,
    openFollowUps,
    botSchedules,
    canCreateSchedule,
    hasViewAllSchedules,
    hasRecentRunsLink,
  } = params;
  const sections: BotInspectorActivitySection[] = [];
  if (hasRecentRunsLink) {
    sections.push({
      key: 'runs',
      title: tMobile(language, 'mobile.runs.title'),
      data: [{ kind: 'runs_link' }],
    });
  }
  if (proactiveSupported) {
    sections.push({
      key: 'proactive',
      title: tMobile(language, 'mobile.bots.proactiveCheckin'),
      data: [{ kind: 'proactive' }],
    });
  }
  if (webhookCount > 0) {
    sections.push({
      key: 'webhooks',
      title: tMobile(language, 'mobile.bots.webhooks'),
      data: [{ kind: 'webhooks' }],
    });
  }
  if (activeWaits.length > 0) {
    sections.push({
      key: 'waits',
      title: tMobile(language, 'mobile.bots.proactiveWaits'),
      data: activeWaits.map((item) => ({ kind: 'wait', item })),
    });
  }
  if (openFollowUps.length > 0) {
    sections.push({
      key: 'followups',
      title: tMobile(language, 'mobile.bots.legacyFollowUps'),
      data: openFollowUps.map((item) => ({ kind: 'followup', item })),
    });
  }
  if (botSchedules.length > 0 || canCreateSchedule || hasViewAllSchedules) {
    sections.push({
      key: 'schedules',
      title: tMobile(language, 'mobile.bots.linkedSchedules'),
      data: [
        ...botSchedules.map((item) => ({ kind: 'schedule' as const, item })),
        ...(canCreateSchedule || hasViewAllSchedules ? [{ kind: 'schedule_actions' as const }] : []),
      ],
    });
  }
  if (sections.length === 0) {
    sections.push({
      key: 'empty',
      title: tMobile(language, 'mobile.bots.activity2'),
      data: [{ kind: 'empty_followups' }],
    });
  }
  return sections;
}

export function botInspectorActivityEntryKey(entry: BotInspectorActivityEntry): string {
  switch (entry.kind) {
    case 'runs_link':
      return 'bot-recent-runs';
    case 'empty_followups':
      return 'empty-followups';
    case 'proactive':
      return 'proactive-config';
    case 'webhooks':
      return 'bot-webhooks';
    case 'schedule_actions':
      return 'bot-schedule-actions';
    default:
      return `${entry.kind}-${entry.item.id}`;
  }
}
