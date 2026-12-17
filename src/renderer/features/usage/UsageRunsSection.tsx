import { For, Show } from 'solid-js';
import type { UsageDisplayCurrency, UsageRunRow } from '../../../shared/usage';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Status, timestamp } from '../../ui/live';
import { formatCompactTokens, formatDurationMs, formatRunCost, triggerLabel } from './usage-format';

export function UsageRunsSection(props: {
  runs: UsageRunRow[];
  total: number;
  currency: UsageDisplayCurrency;
  failedOnly: boolean;
  onFailedOnlyChange: (next: boolean) => void;
  onLoadMore: () => void;
}) {
  const { language, t } = usePreferences();

  return (
    <section class="usage-section">
      <header class="usage-section-head">
        <div class="usage-section-title">
          <h3>{t('desktop.usage.runDrilldown')}</h3>
          <span class="muted usage-num">
            {t('desktop.usage.showingOf', { count: props.runs.length, total: props.total })}
          </span>
        </div>
        <div class="usage-section-actions">
          <button
            type="button"
            class={`usage-toggle-pill${props.failedOnly ? ' active' : ''}`}
            aria-pressed={props.failedOnly ? 'true' : 'false'}
            onClick={() => props.onFailedOnlyChange(!props.failedOnly)}
          >
            <span class={`usage-dot ${props.failedOnly ? 'danger' : 'muted'}`} aria-hidden="true" />
            <span>{t('desktop.usage.failedOnly')}</span>
          </button>
        </div>
      </header>

      <Show
        when={props.runs.length > 0}
        fallback={<p class="muted usage-empty-inline">{t('desktop.usage.noRunsInThisRange')}</p>}
      >
        <div class="usage-table-wrap">
          <table class="usage-table usage-runs-table">
            <thead>
              <tr>
                <th class="col-name">{t('desktop.usage.objectModel')}</th>
                <th>{t('desktop.usage.status')}</th>
                <th>{t('desktop.usage.tokens')}</th>
                <th>{t('desktop.usage.cost')}</th>
                <th class="col-actions">{t('desktop.usage.ttftDuration')}</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.runs}>
                {(run) => {
                  const cost = () => formatRunCost(run.costKind, run.costUsd, t, props.currency);
                  const entityHref = () =>
                    run.executorKind === 'bot'
                      ? href(`bots/${run.executorId}${run.sessionId ? `/${run.sessionId}` : ''}`)
                      : href(`flows/${run.executorId}`);
                  return (
                    <tr class="usage-run-row">
                      <td class="col-name">
                        <div class="usage-name-copy">
                          <strong>{run.executorName}</strong>
                          <span class="muted usage-name-sub">
                            {[
                              run.modelId ?? '—',
                              triggerLabel(run.triggerKind, t),
                              run.routeName
                                ? run.dispatchDecision === 'fallback'
                                  ? `${run.routeName} · ${t('desktop.usage.fallback')}`
                                  : run.routeName
                                : undefined,
                              timestamp(run.occurredAt, language()),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      </td>
                      <td>
                        <Status value={run.status} />
                      </td>
                      <td class="usage-num">
                        <div>{formatCompactTokens(run.totalTokens)}</div>
                        <Show
                          when={
                            (run.reasoningTokens && run.reasoningTokens > 0) ||
                            (run.cacheReadTokens && run.cacheReadTokens > 0)
                          }
                        >
                          <span class="muted usage-cell-sub">
                            {[
                              run.reasoningTokens && run.reasoningTokens > 0
                                ? `${t('desktop.usage.reason')} ${formatCompactTokens(run.reasoningTokens)}`
                                : undefined,
                              run.cacheReadTokens && run.cacheReadTokens > 0
                                ? `${t('desktop.operations.cache')} ${formatCompactTokens(run.cacheReadTokens)}`
                                : undefined,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </Show>
                      </td>
                      <td class="usage-num">
                        <div>{cost().primary}</div>
                        <Show when={cost().secondary}>
                          <span class="muted usage-cell-sub">{cost().secondary}</span>
                        </Show>
                      </td>
                      <td class="usage-num muted col-actions">
                        <div class="usage-run-tail">
                          <div class="usage-run-timing">
                            <div>
                              {formatDurationMs(run.ttftMs)} / {formatDurationMs(run.durationMs)}
                            </div>
                            <Show when={run.tokensPerSec !== null}>
                              <span class="usage-cell-sub">{run.tokensPerSec} tok/s</span>
                            </Show>
                          </div>
                          <div class="usage-row-actions">
                            <a class="text-link" href={entityHref()}>
                              {run.executorKind === 'bot' ? t('desktop.usage.chat') : t('desktop.nav.flow')}
                            </a>
                            <a class="text-link" href={href(`runs/${run.runId}`)}>
                              {t('desktop.usage.evidence')}
                            </a>
                          </div>
                        </div>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={props.total > props.runs.length}>
          <div class="usage-load-more">
            <button type="button" class="action" onClick={props.onLoadMore}>
              {t('desktop.usage.loadMoreRuns')}
            </button>
          </div>
        </Show>
      </Show>
    </section>
  );
}
