import { For, Show } from 'solid-js';
import type { UsageQuotaConnectionView } from '../../../../shared/usage';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { formatResetIn } from '../usage-format';

export function QuotaStrip(props: {
  quotas: UsageQuotaConnectionView[];
  errors?: Record<string, string>;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { i18nT } = usePreferences();
  const now = () => Date.now();

  function errorLabel(code?: string): string | undefined {
    if (!code) return undefined;
    switch (code) {
      case 'MODEL_AUTH_REQUIRED':
      case 'MODEL_AUTH_FAILED':
      case 'MODEL_ACCOUNT_CHANGED':
        return i18nT('desktop.usage.signInExpiredRenewAccount');
      case 'MODEL_RUNTIME_MISSING':
        return i18nT('desktop.usage.cliRuntimeUnavailable');
      case 'MODEL_RATE_LIMITED':
        return i18nT('desktop.usage.rateLimitedTryAgainShortly');
      default:
        return i18nT('desktop.usage.quotaRefreshFailedTryAgain');
    }
  }

  return (
    <Show when={props.quotas.length > 0}>
      <section class="usage-section usage-quota-section" aria-label={i18nT('desktop.usage.accountQuotas')}>
        <header class="usage-section-head">
          <h3>{i18nT('desktop.usage.accountQuotas')}</h3>
          <div class="usage-section-actions">
            <a class="text-link usage-subtle-link" href={href('settings/models')}>
              {i18nT('desktop.usage.manageProviders')}
            </a>
            <button
              type="button"
              class="icon-button outlined"
              disabled={props.refreshing}
              aria-label={i18nT('desktop.usage.refreshQuotas')}
              title={i18nT('desktop.usage.refreshQuotas')}
              onClick={props.onRefresh}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </header>
        <div class="usage-quota-list">
          <For each={props.quotas}>
            {(item) => (
              <div class="usage-quota-row">
                <div class="usage-quota-identity">
                  <strong>{item.connectionName}</strong>
                  <Show when={item.accountLabel}>
                    <span class="muted">{item.accountLabel}</span>
                  </Show>
                  <Show when={item.blocked}>
                    <span class="usage-badge danger">{i18nT('desktop.usage.limitReached')}</span>
                  </Show>
                </div>
                <Show
                  when={item.windows.length > 0}
                  fallback={
                    <span
                      class={
                        props.errors?.[item.connectionId] || props.errors?.__all__
                          ? 'danger-link usage-quota-empty'
                          : 'muted usage-quota-empty'
                      }
                    >
                      {errorLabel(props.errors?.[item.connectionId] ?? props.errors?.__all__ ?? item.refreshError) ??
                        (item.reportsQuota
                          ? i18nT('desktop.usage.clickRefreshToReadLive')
                          : i18nT('desktop.usage.quotaNotReported'))}
                    </span>
                  }
                >
                  <div class="usage-quota-windows">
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
                                  title={i18nT('desktop.usage.linearTimeRemainingMarker')}
                                />
                              </Show>
                            </span>
                            <strong class="usage-quota-pct">{Math.round(win.remaining)}%</strong>
                            <Show when={win.resetsAt}>
                              <span class="muted usage-quota-reset">{formatResetIn(win.resetsAt, now(), i18nT)}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}
