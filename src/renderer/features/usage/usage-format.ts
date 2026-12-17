import {
  formatCompactTokens as formatSharedCompactTokens,
  formatQuotaBalance,
  type QuotaBalanceLike,
} from '@tidehand/i18n';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { CostKind, UsageDisplayCurrency } from '../../../shared/usage';

export const CNY_PER_USD = 7.2;

export { formatQuotaBalance, type QuotaBalanceLike };

export function currencySymbol(currency: UsageDisplayCurrency = 'USD'): string {
  return currency === 'CNY' ? '¥' : '$';
}

export function usdToDisplayCurrency(usd: number, currency: UsageDisplayCurrency = 'USD'): number {
  return currency === 'CNY' ? usd * CNY_PER_USD : usd;
}

export function displayCurrencyToUsd(amount: number, currency: UsageDisplayCurrency = 'USD'): number {
  return currency === 'CNY' ? amount / CNY_PER_USD : amount;
}

export function formatCompactTokens(value: number | null | undefined): string {
  return formatSharedCompactTokens(value, {
    nullFallback: '—',
    zeroFallback: '0',
    thousandDecimals: 'adaptive',
    millionDecimals: 'adaptive',
  });
}

export function formatExactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString();
}

export function formatUsd(
  value: number | null | undefined,
  compact = false,
  currency: UsageDisplayCurrency = 'USD',
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const symbol = currencySymbol(currency);
  const converted = usdToDisplayCurrency(value, currency);
  if (converted === 0) return `${symbol}0.00`;
  if (converted < 0.01) return compact ? `<${symbol}0.01` : `${symbol}${converted.toFixed(4)}`;
  if (converted < 1_000) return `${symbol}${converted.toFixed(2)}`;
  return `${symbol}${converted.toLocaleString(undefined, { maximumFractionDigits: 1 })}`;
}

export function formatRunCost(
  costKind: CostKind,
  costUsd: number | null | undefined,
  t: DesktopTranslate,
  currency: UsageDisplayCurrency = 'USD',
): { primary: string; secondary?: string } {
  const zero = `${currencySymbol(currency)}0.00`;
  if (costKind === 'free') return { primary: zero, secondary: t('desktop.usage.local') };
  if (costKind === 'subscription_value') {
    return {
      primary: t('desktop.usage.plan2'),
      secondary:
        costUsd !== null && costUsd !== undefined
          ? t('desktop.usage.incl', { p0: formatUsd(costUsd, false, currency) })
          : undefined,
    };
  }
  if (costKind === 'actual_estimate' && costUsd !== null && costUsd !== undefined) {
    return { primary: formatUsd(costUsd, false, currency) };
  }
  return { primary: '—' };
}

export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms >= 10_000 ? 1 : 2)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return `${mins}m ${secs}s`;
}

export function formatResetIn(resetsAt: number | undefined, now: number, t: DesktopTranslate): string {
  if (!resetsAt || resetsAt <= now) return '';
  const diffMin = Math.max(1, Math.round((resetsAt - now) / 60_000));
  if (diffMin < 60) return t('desktop.usage.resetsInM', { diffMin });
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return t('desktop.usage.resetsInHM', { hours, mins });
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return t('desktop.usage.resetsInDH', { days, remH });
}

export function formatQuotaUpdatedAt(observedAt: number | undefined, now: number, t: DesktopTranslate): string {
  if (!observedAt || !Number.isFinite(observedAt)) return '';
  const diffMs = Math.max(0, now - observedAt);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return t('desktop.usage.quotaUpdatedJustNow');
  if (mins < 60) return t('desktop.usage.quotaUpdatedMinutesAgo', { mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('desktop.usage.quotaUpdatedHoursAgo', { hours });
  const days = Math.floor(hours / 24);
  return t('desktop.usage.quotaUpdatedDaysAgo', { days });
}

export function formatQuotaAge(observedAt: number | undefined, now: number, t: DesktopTranslate): string {
  if (!observedAt || !Number.isFinite(observedAt)) return '';
  const diffMs = Math.max(0, now - observedAt);
  const mins = Math.max(1, Math.floor(diffMs / 60_000));
  if (mins < 60) return t('desktop.usage.quotaAgeMinutes', { mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('desktop.usage.quotaAgeHours', { hours });
  const days = Math.floor(hours / 24);
  return t('desktop.usage.quotaAgeDays', { days });
}

export function chartColorVar(colorIndex: number): string {
  if (colorIndex >= 1 && colorIndex <= 6) return `var(--chart-${colorIndex})`;
  return 'var(--muted)';
}

export function triggerLabel(trigger: string, t: DesktopTranslate): string {
  switch (trigger) {
    case 'bot_message':
      return t('desktop.usage.botChat');
    case 'flow_manual':
      return t('desktop.usage.flowManual');
    case 'object_call':
      return t('desktop.usage.objectCall');
    case 'schedule':
      return t('desktop.usage.scheduled');
    case 'schedule_trial':
      return t('desktop.operations.scheduleTrial');
    case 'follow_up':
      return t('desktop.usage.followUp');
    case 'memory_review':
    case 'memory_curation':
      return t('desktop.usage.memoryReview');
    default:
      return trigger;
  }
}

export function harnessLabel(harness: string | undefined, t: DesktopTranslate): string {
  switch (harness) {
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'Pi';
    case 'claude':
      return 'Claude';
    case 'opencode':
      return 'OpenCode';
    case 'antigravity':
      return 'Antigravity';
    case 'acp-plugin':
      return t('desktop.usage.acpPlugin');
    default:
      return harness || '—';
  }
}
