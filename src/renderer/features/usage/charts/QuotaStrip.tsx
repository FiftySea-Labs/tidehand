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
  const { tr } = usePreferences();
  const now = () => Date.now();

  function errorLabel(code?: string): string | undefined {
    if (!code) return undefined;
    switch (code) {
      case 'MODEL_AUTH_REQUIRED':
      case 'MODEL_AUTH_FAILED':
      case 'MODEL_ACCOUNT_CHANGED':
        return tr('Sign-in expired — renew account in Providers', '登录态已失效，请在模型供应商页续登');
      case 'MODEL_RUNTIME_MISSING':
        return tr('CLI runtime unavailable', '未检测到 CLI 运行时');
      case 'MODEL_RATE_LIMITED':
        return tr('Rate limited — try again shortly', '触发限流，请稍后再试');
      default:
        return tr('Quota refresh failed — try again', '额度刷新失败，请稍后重试');
    }
  }

  return (
    <Show when={props.quotas.length > 0}>
      <section class="usage-section usage-quota-section" aria-label={tr('Account quotas', '订阅与账号额度')}>
        <header class="usage-section-head">
          <h3>{tr('Account quotas', '订阅与账号额度')}</h3>
          <div class="usage-section-actions">
            <a class="text-link usage-subtle-link" href={href('settings/models')}>
              {tr('Manage providers', '管理供应商')}
            </a>
            <button
              type="button"
              class="icon-button outlined"
              disabled={props.refreshing}
              aria-label={tr('Refresh quotas', '刷新额度')}
              title={tr('Refresh quotas', '刷新额度')}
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
                    <span class="usage-badge danger">{tr('Limit reached', '额度已满')}</span>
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
                          ? tr('Click refresh to read live quota', '点击刷新读取实时额度')
                          : tr('Quota not reported', '未上报额度'))}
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
                                  title={tr('Linear time-remaining marker', '线性时间剩余参考线')}
                                />
                              </Show>
                            </span>
                            <strong class="usage-quota-pct">{Math.round(win.remaining)}%</strong>
                            <Show when={win.resetsAt}>
                              <span class="muted usage-quota-reset">{formatResetIn(win.resetsAt, now(), tr)}</span>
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
