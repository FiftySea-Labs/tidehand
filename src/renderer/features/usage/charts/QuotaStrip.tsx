import { createSignal, For, Show } from 'solid-js';
import type { UsageQuotaConnectionView } from '../../../../shared/usage';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { formatQuotaAge, formatQuotaBalance, formatQuotaUpdatedAt, formatResetIn } from '../usage-format';

function isBalanceOnlySnapshot(item: UsageQuotaConnectionView): boolean {
  if (!item.balances || item.balances.length === 0) return false;
  if (item.windows.length === 0) return true;
  // OpenRouter reports both structured monetary credit balance (`amount / total`) and a
  // single unlabeled percentage window for routing; render the rich balance readout once.
  return item.windows.length === 1 && !item.windows[0]!.minutes && !item.windows[0]!.resetsAt;
}

export function QuotaStrip(props: {
  quotas: UsageQuotaConnectionView[];
  errors?: Record<string, string>;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { t } = usePreferences();
  const [showPace, setShowPace] = createSignal(true);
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

  const hasAnyPaceWindow = () =>
    props.quotas.some((item) => item.windows.some((win) => win.paceRemainingPercent !== null));

  return (
    <Show when={props.quotas.length > 0}>
      <section class="usage-quota-section" aria-label={t('desktop.usage.accountQuotas')}>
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
            <Show when={hasAnyPaceWindow()}>
              <button
                type="button"
                class={`usage-ghost-btn${showPace() ? ' active' : ''}`}
                aria-pressed={showPace() ? 'true' : 'false'}
                title={t('desktop.usage.linearTimeRemainingMarker')}
                onClick={() => setShowPace((v) => !v)}
              >
                <Icon name={showPace() ? 'eye' : 'eyeOff'} size="sm" />
                <span>{t('desktop.usage.paceLines')}</span>
              </button>
            </Show>
            <a class="text-link usage-subtle-link" href={href('settings/models')}>
              {t('desktop.usage.manageProviders')}
            </a>
            <button
              type="button"
              class={`usage-probe-btn${props.refreshing ? ' usage-refresh-spinning' : ''}`}
              disabled={props.refreshing}
              aria-label={t('desktop.usage.refreshQuotas')}
              title={t('desktop.usage.refreshQuotas')}
              onClick={props.onRefresh}
            >
              <Icon name="refresh" size="sm" />
              <span>{t('desktop.usage.probeNow')}</span>
            </button>
          </div>
        </header>

        <div class={`usage-quota-grid${props.quotas.length === 1 ? ' single' : ''}`}>
          <For each={props.quotas}>
            {(item) => {
              const errText = () =>
                errorLabel(props.errors?.[item.connectionId] ?? props.errors?.__all__ ?? item.refreshError);
              const balances = () => item.balances ?? [];
              const hasReadings = () => item.windows.length > 0 || balances().length > 0;
              const isBalanceOnly = () => item.windows.length === 0 && balances().length > 0;
              const hideSyntheticWindow = () => isBalanceOnlySnapshot(item);

              return (
                <article class="usage-quota-card">
                  <div class="usage-quota-card-head">
                    <div class="usage-quota-identity">
                      <strong class="usage-quota-name" title={item.connectionName}>
                        {item.connectionName}
                      </strong>
                      <Show when={item.accountLabel}>
                        <span class="usage-quota-account muted" title={item.accountLabel}>
                          {item.accountLabel}
                        </span>
                      </Show>
                    </div>
                    <div class="usage-quota-status">
                      <Show
                        when={item.blocked}
                        fallback={
                          <Show when={item.stale && item.observedAt && hasReadings()}>
                            <span class="usage-dot-status">
                              <span class="usage-dot warning" aria-hidden="true" />
                              <span class="usage-quota-age">{formatQuotaAge(item.observedAt, now(), t)}</span>
                            </span>
                          </Show>
                        }
                      >
                        <span class="usage-dot-status">
                          <span class="usage-dot danger" aria-hidden="true" />
                          <span>
                            {isBalanceOnly() ? t('desktop.usage.balanceExhausted') : t('desktop.usage.limitReached')}
                          </span>
                        </span>
                      </Show>
                    </div>
                  </div>

                  <Show
                    when={hasReadings()}
                    fallback={
                      <p class={errText() ? 'danger-link usage-quota-empty' : 'muted usage-quota-empty'}>
                        {errText() ??
                          (props.refreshing && item.reportsQuota
                            ? t('desktop.usage.refreshingQuotas')
                            : item.reportsQuota
                              ? t('desktop.usage.clickRefreshToReadLive')
                              : t('desktop.usage.quotaNotReported'))}
                      </p>
                    }
                  >
                    <div class="usage-quota-body">
                      {/* Monetary balance readout (DeepSeek, OpenRouter, prepaid credits) */}
                      <Show when={balances().length > 0}>
                        <div class="usage-quota-balances">
                          <For each={balances()}>
                            {(bal) => {
                              const pct = () =>
                                typeof bal.total === 'number' && bal.total > 0
                                  ? Math.max(0, Math.min(100, (bal.amount / bal.total) * 100))
                                  : null;
                              const tone = () => {
                                if (item.blocked || bal.amount <= 0) return 'danger';
                                const p = pct();
                                if (p !== null && p <= 10) return 'danger';
                                if (p !== null && p <= 25) return 'warning';
                                if (p !== null && p <= 50) return 'moderate';
                                return 'healthy';
                              };
                              return (
                                <div class="usage-balance-row" data-tone={tone()}>
                                  <span class="usage-dot-status">
                                    <span
                                      class={`usage-dot ${bal.amount > 0 ? 'success' : 'danger'}`}
                                      aria-hidden="true"
                                    />
                                    <span class="muted">
                                      {bal.amount > 0
                                        ? t('desktop.usage.balanceAvailable')
                                        : t('desktop.usage.balanceDepleted')}
                                    </span>
                                  </span>
                                  <strong class="usage-balance-amount">{formatQuotaBalance(bal)}</strong>
                                  <Show when={pct() !== null}>
                                    <span class="usage-quota-track usage-balance-track" aria-hidden="true">
                                      <span class="usage-quota-fill" style={{ width: `${pct()!}%` }} />
                                    </span>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      {/* Rolling time-window quotas (aligned 4-column grid) */}
                      <Show when={item.windows.length > 0 && !hideSyntheticWindow()}>
                        <div class="usage-quota-window-grid">
                          <For each={item.windows}>
                            {(win) => {
                              const tone = () =>
                                win.remaining <= 10
                                  ? 'danger'
                                  : win.remaining <= 25
                                    ? 'warning'
                                    : win.remaining <= 50
                                      ? 'moderate'
                                      : 'healthy';
                              return (
                                <div class="usage-quota-window-row" data-tone={tone()}>
                                  <span class="usage-quota-win-label" title={win.label}>
                                    {win.label}
                                  </span>
                                  <span class="usage-quota-track" aria-hidden="true">
                                    <span
                                      class="usage-quota-fill"
                                      style={{ width: `${Math.max(0, Math.min(100, win.remaining))}%` }}
                                    />
                                    <Show when={showPace() && win.paceRemainingPercent !== null}>
                                      <span
                                        class="usage-quota-pace"
                                        style={{ left: `${win.paceRemainingPercent}%` }}
                                        title={t('desktop.usage.linearTimeRemainingMarker')}
                                      />
                                    </Show>
                                  </span>
                                  <strong class="usage-quota-pct">{Math.round(win.remaining)}%</strong>
                                  <span class="muted usage-quota-reset">
                                    {win.resetsAt ? formatResetIn(win.resetsAt, now(), t) : ''}
                                  </span>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={errText()}>
                        {(msg) => <span class="danger-link usage-quota-inline-error">{msg()}</span>}
                      </Show>
                    </div>
                  </Show>
                </article>
              );
            }}
          </For>
        </div>
      </section>
    </Show>
  );
}
