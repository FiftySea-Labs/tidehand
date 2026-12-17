import { formatCurrencyBalance } from '@tidehand/i18n';
import { For, Show } from 'solid-js';
import type { UsageQuotaConnectionView } from '../../../../shared/usage';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { formatQuotaAge, formatQuotaUpdatedAt, formatResetIn } from '../usage-format';

export function QuotaStrip(props: {
  quotas: UsageQuotaConnectionView[];
  errors?: Record<string, string>;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { t } = usePreferences();
  const now = () => Date.now();

  function errorLabel(code?: string): string | undefined {
    if (!code) return undefined;
    switch (code) {
      case 'MODEL_AUTH_REQUIRED':
      case 'MODEL_AUTH_FAILED':
      case 'MODEL_ACCOUNT_CHANGED':
        return t('desktop.usage.signInExpiredRenewAccount');
      case 'MODEL_RUNTIME_MISSING':
        return t('desktop.usage.cliRuntimeUnavailable');
      case 'MODEL_RATE_LIMITED':
        return t('desktop.usage.rateLimitedTryAgainShortly');
      case 'MODEL_QUOTA_TIMEOUT':
        return t('desktop.usage.quotaRefreshTimedOut');
      default:
        return t('desktop.usage.quotaRefreshFailedTryAgain');
    }
  }

  const latestObservedAt = () => {
    let latest: number | undefined;
    for (const item of props.quotas) {
      if (item.observedAt && (!latest || item.observedAt > latest)) latest = item.observedAt;
    }
    return latest;
  };

  return (
    <Show when={props.quotas.length > 0}>
      <section class="usage-section usage-quota-section" aria-label={t('desktop.usage.accountQuotas')}>
        <header class="usage-section-head">
          <div class="usage-section-title">
            <h3>{t('desktop.usage.accountQuotas')}</h3>
            <Show
              when={props.refreshing}
              fallback={
                <Show when={latestObservedAt()}>
                  {(ts) => <span class="usage-quota-meta">{formatQuotaUpdatedAt(ts(), now(), t)}</span>}
                </Show>
              }
            >
              <span class="usage-quota-meta">{t('desktop.usage.refreshingQuotas')}</span>
            </Show>
          </div>
          <div class="usage-section-actions">
            <a class="text-link usage-subtle-link" href={href('settings/models')}>
              {t('desktop.usage.manageProviders')}
            </a>
            <button
              type="button"
              class={`icon-button outlined${props.refreshing ? ' usage-refresh-spinning' : ''}`}
              disabled={props.refreshing}
              aria-label={t('desktop.usage.refreshQuotas')}
              title={t('desktop.usage.refreshQuotas')}
              onClick={props.onRefresh}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </header>
        <div class="usage-quota-list">
          <For each={props.quotas}>
            {(item) => {
              const errText = () =>
                errorLabel(props.errors?.[item.connectionId] ?? props.errors?.__all__ ?? item.refreshError);
              const balances = () => item.balances ?? [];
              const hasReadings = () => item.windows.length > 0 || balances().length > 0;
              const isBalanceOnly = () => item.windows.length === 0 && balances().length > 0;
              return (
                <div class="usage-quota-row">
                  <div class="usage-quota-identity">
                    <strong>{item.connectionName}</strong>
                    <Show when={item.accountLabel}>
                      <span class="muted">{item.accountLabel}</span>
                    </Show>
                    <Show when={item.stale && item.observedAt && hasReadings()}>
                      <span class="usage-quota-age">{formatQuotaAge(item.observedAt, now(), t)}</span>
                    </Show>
                    <Show when={item.blocked}>
                      <span class="usage-badge danger">
                        {isBalanceOnly() ? t('desktop.usage.balanceExhausted') : t('desktop.usage.limitReached')}
                      </span>
                    </Show>
                  </div>
                  <Show
                    when={hasReadings()}
                    fallback={
                      <span class={errText() ? 'danger-link usage-quota-empty' : 'muted usage-quota-empty'}>
                        {errText() ??
                          (props.refreshing && item.reportsQuota
                            ? t('desktop.usage.refreshingQuotas')
                            : item.reportsQuota
                              ? t('desktop.usage.clickRefreshToReadLive')
                              : t('desktop.usage.quotaNotReported'))}
                      </span>
                    }
                  >
                    <div class="usage-quota-windows-wrap">
                      <div class="usage-quota-windows">
                        <Show when={balances().length > 0}>
                          <div
                            class="usage-quota-window usage-quota-balance"
                            data-tone={item.blocked || balances().every((b) => b.amount <= 0) ? 'danger' : 'normal'}
                          >
                            <span class="usage-quota-win-label">{t('desktop.usage.balance')}</span>
                            <strong class="usage-quota-pct usage-quota-balance-value">
                              {balances()
                                .map((entry) => formatCurrencyBalance(entry.amount, entry.currency))
                                .join(' · ')}
                            </strong>
                          </div>
                        </Show>
                        <For each={item.windows}>
                          {(win) => {
                            const tone = () =>
                              win.remaining <= 10 ? 'danger' : win.remaining <= 25 ? 'warning' : 'normal';
                            return (
                              <div class="usage-quota-window" data-tone={tone()}>
                                <span class="usage-quota-win-label">{win.label}</span>
                                <span class="usage-quota-track" aria-hidden="true">
                                  <span
                                    class="usage-quota-fill"
                                    style={{ width: `${Math.max(0, Math.min(100, win.remaining))}%` }}
                                  />
                                  <Show when={win.paceRemainingPercent !== null}>
                                    <span
                                      class="usage-quota-pace"
                                      style={{ left: `${win.paceRemainingPercent}%` }}
                                      title={t('desktop.usage.linearTimeRemainingMarker')}
                                    />
                                  </Show>
                                </span>
                                <strong class="usage-quota-pct">{Math.round(win.remaining)}%</strong>
                                <Show when={win.resetsAt}>
                                  <span class="muted usage-quota-reset">{formatResetIn(win.resetsAt, now(), t)}</span>
                                </Show>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                      <Show when={errText()}>
                        {(msg) => <span class="danger-link usage-quota-inline-error">{msg()}</span>}
                      </Show>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </section>
    </Show>
  );
}
