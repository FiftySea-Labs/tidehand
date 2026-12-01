import type { CostKind, UsageDisplayCurrency } from '../../../shared/usage';

const CNY_PER_USD = 7.2;

export function formatCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) {
    const k = value / 1_000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}K`;
  }
  const m = value / 1_000_000;
  return `${m >= 100 ? m.toFixed(1) : m.toFixed(2)}M`;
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
  const symbol = currency === 'CNY' ? '¥' : '$';
  const converted = currency === 'CNY' ? value * CNY_PER_USD : value;
  if (converted === 0) return `${symbol}0.00`;
  if (converted < 0.01) return compact ? `<${symbol}0.01` : `${symbol}${converted.toFixed(4)}`;
  if (converted < 1_000) return `${symbol}${converted.toFixed(2)}`;
  return `${symbol}${converted.toLocaleString(undefined, { maximumFractionDigits: 1 })}`;
}

export function formatRunCost(
  costKind: CostKind,
  costUsd: number | null | undefined,
  tr: (en: string, zh: string) => string,
  currency: UsageDisplayCurrency = 'USD',
): { primary: string; secondary?: string } {
  const zero = currency === 'CNY' ? '¥0.00' : '$0.00';
  if (costKind === 'free') return { primary: zero, secondary: tr('Local', '本地') };
  if (costKind === 'subscription_value') {
    return {
      primary: zero,
      secondary:
        costUsd !== null && costUsd !== undefined
          ? tr(`≈${formatUsd(costUsd, false, currency)} incl.`, `折算 ≈${formatUsd(costUsd, false, currency)}`)
          : tr('Plan', '套餐内'),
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

export function formatResetIn(
  resetsAt: number | undefined,
  now: number,
  tr: (en: string, zh: string) => string,
): string {
  if (!resetsAt || resetsAt <= now) return '';
  const diffMin = Math.max(1, Math.round((resetsAt - now) / 60_000));
  if (diffMin < 60) return tr(`Resets in ${diffMin}m`, `${diffMin} 分钟后重置`);
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return tr(`Resets in ${hours}h ${mins}m`, `${hours} 小时 ${mins} 分后重置`);
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return tr(`Resets in ${days}d ${remH}h`, `${days} 天 ${remH} 小时后重置`);
}

export function chartColorVar(colorIndex: number): string {
  if (colorIndex >= 1 && colorIndex <= 6) return `var(--chart-${colorIndex})`;
  return 'var(--muted)';
}

export function triggerLabel(trigger: string, tr: (en: string, zh: string) => string): string {
  switch (trigger) {
    case 'bot_message':
      return tr('BOT chat', 'BOT 对话');
    case 'flow_manual':
      return tr('Flow manual', '手动流程');
    case 'object_call':
      return tr('Object call', '跨对象调用');
    case 'schedule':
      return tr('Scheduled', '定时运行');
    case 'schedule_trial':
      return tr('Schedule trial', '定时试跑');
    case 'follow_up':
      return tr('Follow-up', '主动跟进');
    case 'memory_review':
      return tr('Memory review', '经验回顾');
    default:
      return trigger;
  }
}

export function harnessLabel(harness: string | undefined, tr: (en: string, zh: string) => string): string {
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
      return tr('ACP Plugin', 'ACP 插件');
    default:
      return harness || '—';
  }
}
