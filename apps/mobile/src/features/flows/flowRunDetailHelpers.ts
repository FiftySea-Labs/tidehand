import { formatCompactTokens } from '@tidehand/i18n';
import type { RunActivityStep } from '../../components/RunActivityPanel';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileFlowRunRecord } from './flowStore';

export function formatFlowRunStatusLabel(status: string, language: MobileLanguage): string {
  const key = status.toLowerCase();
  if (key === 'succeeded' || key === 'completed' || key === 'done') return tMobile(language, 'domain.status.succeeded');
  if (key === 'failed' || key === 'error') return tMobile(language, 'domain.status.failed');
  if (key === 'running' || key === 'preparing') return tMobile(language, 'domain.status.running');
  if (key === 'queued' || key === 'pending') return tMobile(language, 'domain.status.queued');
  if (key === 'cancelled' || key === 'canceled') return tMobile(language, 'domain.status.cancelled');
  if (key === 'skipped') return tMobile(language, 'domain.status.skipped');
  if (key === 'cached') return tMobile(language, 'mobile.flows.cached');
  if (key === 'waiting_approval' || key === 'waiting_input') return tMobile(language, 'mobile.flows.approval2');
  return status;
}

export function formatFlowRunTriggerLabel(trigger: string | undefined, language: MobileLanguage): string {
  if (trigger === 'schedule' || trigger === 'schedule_trial') return tMobile(language, 'mobile.flows.triggerScheduled');
  if (trigger === 'object_call') return tMobile(language, 'mobile.flows.triggerBotCall');
  return tMobile(language, 'mobile.flows.triggerManual');
}

export function formatFlowRunDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return '';
  const seconds = Math.max(1, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatFlowCompactTokensLabel(totalTokens: number | undefined): string {
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens <= 0) return '';
  return `${formatCompactTokens(totalTokens, {
    thousandDecimals: 'adaptive',
    millionDecimals: 'adaptive',
    zeroFallback: '0',
  })} tok`;
}

export function redactFlowRunInput(input: Record<string, unknown> | undefined): string {
  if (!input || Object.keys(input).length === 0) return '';
  return JSON.stringify(
    input,
    (key, value) =>
      /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '[REDACTED]' : value,
    2,
  );
}

export function pickNonEmptyString(...values: Array<string | undefined>): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return undefined;
}

export function normalizeFlowHistorySteps(steps: MobileFlowRunRecord['steps']): RunActivityStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((s, idx) => ({
    id: s.id ?? `step-${idx}`,
    ...(s.name ? { name: s.name } : {}),
    title: s.title?.trim() || s.label?.trim() || s.name?.trim() || `Step ${idx + 1}`,
    status: s.status ?? 'confirmed',
    summary: s.summary,
    ...(s.error ? { error: s.error } : {}),
    ...(typeof (s as { errorDetail?: unknown }).errorDetail === 'string'
      ? { errorDetail: (s as { errorDetail?: string }).errorDetail }
      : {}),
  }));
}

export function isCancelledRunStatus(status: string | undefined): boolean {
  const key = (status ?? '').toLowerCase();
  return key === 'cancelled' || key === 'canceled';
}

export function resolveFlowRunDisplayError(
  status: string | undefined,
  errorText: string | undefined,
): string | undefined {
  if (!errorText) return undefined;
  if (isCancelledRunStatus(status) && (errorText === 'EXECUTION_CANCELLED' || errorText === 'RUN_CANCELLED')) {
    return undefined;
  }
  return errorText;
}
