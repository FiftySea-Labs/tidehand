import { For } from 'solid-js';
import { formatCompactTokens } from '../../usage/usage-format';

/**
 * Minimal 7-day token bar strip (56x20px) for the Overview Usage row.
 * Uses neutral tokens for prior days and the coral accent exclusively on today.
 */
export function OverviewSparkline(props: { dailyTokens: readonly number[]; dailyLabels?: readonly string[] }) {
  const peak = () => Math.max(1, ...props.dailyTokens);
  const lastIndex = () => props.dailyTokens.length - 1;

  return (
    <span class="overview-sparkline" aria-hidden="true">
      <For each={props.dailyTokens}>
        {(tokens, index) => {
          const pct = () => (tokens <= 0 ? 12 : Math.max(18, Math.round((tokens / peak()) * 100)));
          const label = () => props.dailyLabels?.[index()] ?? '';
          const tip = () => (label() ? `${label()}: ${formatCompactTokens(tokens)}` : formatCompactTokens(tokens));
          return (
            <span
              class="overview-sparkline-bar"
              data-today={index() === lastIndex() ? 'true' : undefined}
              data-empty={tokens <= 0 ? 'true' : undefined}
              style={{ height: `${pct()}%` }}
              title={tip()}
            />
          );
        }}
      </For>
    </span>
  );
}
