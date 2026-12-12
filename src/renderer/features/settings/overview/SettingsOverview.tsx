import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { ModelSelection } from '../../../../shared/host';
import type { OverviewAttentionItem, SettingsOverviewSnapshot } from '../../../../shared/settings-overview';
import { createHostAction, createHostQuery, invoke } from '../../../app/host';
import { go } from '../../../app/navigation';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { useAppearance } from '../../../theme/context';
import { Action } from '../../../ui/components';
import { ConnectionDot, connectionStatusLabel } from '../../../ui/ConnectionDot';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading } from '../../../ui/live';
import { formatCompactTokens, formatUsd } from '../../usage/usage-format';
import { BatchModelSwitchModal } from '../BatchModelSwitchModal';
import { navigateToSetting } from '../search/anchor';
import { OverviewSparkline } from './OverviewSparkline';

const OVERVIEW_WATCH_SCOPES = [
  'settings',
  'models',
  'channels',
  'remote',
  'updates',
  'bots',
  'flows',
  'schedules',
  'usage',
  'tools',
  'skills',
] as const;

const PREVIEW_OVERVIEW: SettingsOverviewSnapshot = {
  generatedAt: Date.now(),
  hostScope: 'local',
  attention: [
    {
      id: 'model_missing_credential:preview-deepseek',
      code: 'model_missing_credential',
      severity: 'error',
      target: { placeId: 'models', focusEntityId: 'preview-deepseek', action: 'focus_credential' },
      params: { providerName: 'DeepSeek', affectedBots: ['Harbor', 'Quill'], affectedCount: 2 },
      quickAction: { kind: 'open_settings' },
    },
    {
      id: 'runtime_updates_available',
      code: 'runtime_updates_available',
      severity: 'info',
      target: { placeId: 'runtimes', anchorId: 'runtimes.list' },
      params: { count: 2, names: ['Codex', 'OpenCode'] },
      quickAction: { kind: 'update_all_runtimes' },
    },
  ],
  models: {
    activeConnectionsCount: 3,
    usableModelsCount: 14,
    routesCount: 2,
    defaultModelLabel: 'Claude Sonnet 4.5',
    missingCredentialConnectionIds: ['preview-deepseek'],
  },
  runtimes: {
    readyCount: 4,
    missingRequiredCount: 0,
    updatesAvailableCount: 2,
    updatableIds: ['codex', 'opencode'],
    readyNames: ['Codex', 'Pi', 'Claude', 'OpenCode'],
  },
  channels: {
    totalEnabled: 2,
    connectedCount: 2,
    errorCount: 0,
    connectedPlatforms: ['feishu', 'telegram'],
    enabledWebhooksCount: 1,
  },
  remote: {
    enabled: true,
    mode: 'both',
    connectedDevicesCount: 1,
    lanDevicesCount: 1,
    relayDevicesCount: 0,
    pendingPairingsCount: 0,
    lanListening: true,
    relayConnected: true,
  },
  capabilities: {
    connectedMcpCount: 3,
    errorMcpCount: 0,
    enabledSkillsCount: 6,
    approvalRulesCount: 8,
    browserEnabled: true,
    computerUseEnabled: false,
  },
  updates: {
    currentVersion: '0.1.0',
    status: 'up_to_date',
  },
  workspace: {
    activeBotsCount: 6,
    groupChatsCount: 2,
    activeFlowsCount: 4,
    activeSchedulesCount: 3,
    nextScheduleAt: Date.now() + 3_600_000,
    nextScheduleName: 'Daily Digest',
  },
  usage7d: {
    totalTokens: 1_280_000,
    todayTokens: 215_000,
    apiCostUsd: 4.12,
    currency: 'USD',
    dailyTokens: [110_000, 180_000, 145_000, 260_000, 195_000, 175_000, 215_000],
    dailyLabels: ['D-6', 'D-5', 'D-4', 'D-3', 'D-2', 'D-1', 'Today'],
  },
};

const FONT_SIZE_PX: Record<string, number> = {
  small: 13,
  default: 14,
  large: 15,
  xlarge: 16,
};

function formatThemeLabel(name: string): string {
  if (!name) return '';
  return name.charAt(0).toUpperCase() + name.slice(1);
}
function formatTimeShort(ts: number | undefined): string {
  if (!ts) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
  } catch {
    return '';
  }
}

export function SettingsOverview(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const { preference, themes, resolved } = useAppearance();
  const [expandedAttention, setExpandedAttention] = createSignal(false);
  const [batchSwitchOpen, setBatchSwitchOpen] = createSignal(false);
  const [batchInitialTarget, setBatchInitialTarget] = createSignal<ModelSelection | undefined>(undefined);
  const [busyItemId, setBusyItemId] = createSignal<string | null>(null);
  const quickAction = createHostAction();

  const overviewQuery = createHostQuery<SettingsOverviewSnapshot>(
    'settings.getOverview',
    () => (props.desktop ? { includeUsage7d: true } : undefined),
    true,
    { scopes: OVERVIEW_WATCH_SCOPES, debounceMs: 600 },
  );

  const snapshot = createMemo<SettingsOverviewSnapshot | undefined>(() =>
    props.desktop ? overviewQuery.data() : PREVIEW_OVERVIEW,
  );

  const attentionList = createMemo(() => snapshot()?.attention ?? []);
  const visibleAttention = createMemo(() => (expandedAttention() ? attentionList() : attentionList().slice(0, 5)));
  const hiddenAttentionCount = createMemo(() => Math.max(0, attentionList().length - 5));

  const remoteIndicator = createMemo(() => {
    const snap = snapshot();
    if (!snap || !snap.remote.enabled) return 'disconnected' as const;
    if (snap.remote.lanDevicesCount > 0) return 'lan' as const;
    if (snap.remote.relayDevicesCount > 0) return 'relay' as const;
    if (snap.remote.mode === 'lan') {
      return snap.remote.lanListening ? ('lan' as const) : ('connecting' as const);
    }
    if (snap.remote.relayConnected) return 'relay' as const;
    if (snap.remote.lanListening) return 'lan' as const;
    return 'connecting' as const;
  });

  const activeRemoteHostIndicator = createMemo(
    () => resolveClientConnectionIndicator(remote.activeHost()?.connectionState).status,
  );

  const activeThemeName = createMemo(() => {
    const id = preference().themeId;
    const found = themes().find((item) => item.id === id);
    return formatThemeLabel(found?.name ?? id);
  });

  const resolvedModeLabel = createMemo(() =>
    resolved().resolvedScheme === 'dark' ? t('desktop.base.dark') : t('desktop.base.light'),
  );

  const fontSizePx = createMemo(() => FONT_SIZE_PX[preference().fontSize] ?? 14);

  function openBatchSwitch(target?: ModelSelection) {
    setBatchInitialTarget(target);
    setBatchSwitchOpen(true);
  }

  function isLocalWriteBlocked(item: OverviewAttentionItem): boolean {
    if (!remote.isRemote()) return false;
    const kind = item.quickAction?.kind;
    return kind === 'reconnect_channel' || kind === 'update_all_runtimes' || kind === 'open_login_items';
  }

  async function runAttentionAction(item: OverviewAttentionItem) {
    const act = item.quickAction;
    if (!act || act.kind === 'open_settings' || act.kind === 'install_app_update' || isLocalWriteBlocked(item)) {
      navigateToSetting(item.target);
      return;
    }
    if (!props.desktop) {
      navigateToSetting(item.target);
      return;
    }
    setBusyItemId(item.id);
    try {
      if (act.kind === 'reconnect_channel') {
        await quickAction.execute(() =>
          invoke('channels.reconnect', { id: act.channelId, expectedVersion: act.channelVersion }),
        );
      } else if (act.kind === 'update_all_runtimes') {
        await quickAction.execute(() => invoke('models.updateAllRuntimes', {}));
      } else if (act.kind === 'open_login_items') {
        await quickAction.execute(() => invoke('settings.openLoginItemsSettings', {}));
      }
      overviewQuery.refresh();
    } finally {
      setBusyItemId(null);
    }
  }

  function renderAttentionCopy(item: OverviewAttentionItem): {
    title: string;
    meta?: string;
    cta: string;
    secondaryCta?: string;
  } {
    const p = item.params;
    switch (item.code) {
      case 'model_no_provider':
        return {
          title: t('desktop.settingsOverview.gap.noProvider.title'),
          meta: t('desktop.settingsOverview.gap.noProvider.meta'),
          cta: t('desktop.settingsOverview.gap.noProvider.cta'),
        };
      case 'model_missing_credential': {
        const names = Array.isArray(p.affectedBots) ? p.affectedBots.map(String) : [];
        return {
          title: t('desktop.settingsOverview.gap.missingKey.title', { provider: String(p.providerName ?? '') }),
          meta:
            names.length > 0
              ? t('desktop.settingsOverview.gap.missingKey.usedBy', { names: names.join(', ') })
              : t('desktop.settingsOverview.gap.missingKey.meta'),
          cta: t('desktop.settingsOverview.gap.missingKey.cta'),
        };
      }
      case 'model_auth_expired':
        return {
          title: t('desktop.settingsOverview.gap.authExpired.title', { provider: String(p.providerName ?? '') }),
          meta: t('desktop.settingsOverview.gap.authExpired.meta'),
          cta: t('desktop.settingsOverview.gap.authExpired.cta'),
        };
      case 'channel_disconnected':
        return {
          title: t('desktop.settingsOverview.gap.channelDisconnected.title', {
            channel: String(p.channelName ?? ''),
            status: String(p.status ?? ''),
          }),
          meta: p.errorCode
            ? t('desktop.settingsOverview.gap.channelDisconnected.metaWithCode', {
                platform: String(p.platform ?? ''),
                code: String(p.errorCode),
              })
            : t('desktop.settingsOverview.gap.channelDisconnected.meta', { platform: String(p.platform ?? '') }),
          cta: t('desktop.settingsOverview.gap.channelDisconnected.cta'),
          secondaryCta: t('desktop.settingsOverview.gap.channelDisconnected.open'),
        };
      case 'runtime_missing_required':
        return {
          title: t('desktop.settingsOverview.gap.runtimeMissing.title', { runtime: String(p.runtimeName ?? '') }),
          meta: t('desktop.settingsOverview.gap.runtimeMissing.meta'),
          cta: t('desktop.settingsOverview.gap.runtimeMissing.cta'),
        };
      case 'runtime_updates_available': {
        const names = Array.isArray(p.names) ? p.names.map(String) : [];
        return {
          title: t('desktop.settingsOverview.gap.runtimeUpdates.title', { count: Number(p.count ?? 1) }),
          meta:
            names.length > 0
              ? t('desktop.settingsOverview.gap.runtimeUpdates.meta', { names: names.join(', ') })
              : undefined,
          cta: t('desktop.settingsOverview.gap.runtimeUpdates.cta'),
          secondaryCta: t('desktop.settingsOverview.gap.runtimeUpdates.manage'),
        };
      }
      case 'app_update_ready': {
        const downloaded = p.status === 'downloaded';
        const ver = String(p.version ?? '');
        return {
          title: downloaded
            ? t('desktop.settingsOverview.gap.appUpdateDownloaded.title', { version: ver })
            : t('desktop.settingsOverview.gap.appUpdateAvailable.title', { version: ver }),
          cta: downloaded
            ? t('desktop.settingsOverview.gap.appUpdate.ctaInstall')
            : t('desktop.settingsOverview.gap.appUpdate.ctaView'),
        };
      }
      case 'login_item_approval':
        return {
          title: t('desktop.settingsOverview.gap.loginApproval.title'),
          meta: t('desktop.settingsOverview.gap.loginApproval.meta'),
          cta: t('desktop.settingsOverview.gap.loginApproval.cta'),
        };
      case 'system_permission_missing':
        return {
          title: t('desktop.settingsOverview.gap.systemPermissions.title', { count: Number(p.count ?? 1) }),
          cta: t('desktop.settingsOverview.gap.systemPermissions.cta'),
        };
      case 'usage_budget_alert':
        return {
          title:
            p.state === 'exceeded'
              ? t('desktop.settingsOverview.gap.budgetExceeded.title')
              : t('desktop.settingsOverview.gap.budgetWarning.title'),
          cta: t('desktop.settingsOverview.gap.budget.cta'),
        };
      case 'remote_pending_pairing':
        return {
          title: t('desktop.settingsOverview.gap.pendingPairing.title', { count: Number(p.count ?? 1) }),
          cta: t('desktop.settingsOverview.gap.pendingPairing.cta'),
        };
    }
  }

  return (
    <div class="settings-overview" data-setting-target="overview.root">
      <header class="settings-section-head">
        <h2>{t('desktop.settingsOverview.title')}</h2>
        <div class="overview-head-actions">
          <Show when={snapshot()?.generatedAt}>
            {(ts) => (
              <span class="muted overview-updated-at">
                {t('desktop.settingsOverview.lastChecked', { time: formatTimeShort(ts()) })}
              </span>
            )}
          </Show>
          <Show when={props.desktop}>
            <Action icon="refresh" onClick={() => overviewQuery.refresh()} disabled={overviewQuery.loading()}>
              {t('desktop.settingsOverview.refreshHealth')}
            </Action>
          </Show>
        </div>
      </header>

      <Show when={remote.isRemote()}>
        <div class="overview-remote-strip">
          <ConnectionDot status={activeRemoteHostIndicator()} />
          <span>
            {t('desktop.settingsOverview.remoteBanner', {
              host: remote.activeHost()?.hostName ?? t('desktop.settingsOverview.remoteBadge'),
            })}
          </span>
        </div>
      </Show>

      <Loading active={Boolean(props.desktop && overviewQuery.loading() && !snapshot())} />
      <Show
        when={(() => {
          const err = overviewQuery.error() as { code?: unknown; message?: unknown } | string | undefined;
          if (!remote.isRemote() || !err) return false;
          const raw = typeof err === 'string' ? err : `${String(err.code ?? '')} ${String(err.message ?? '')}`;
          return /ACTION_NOT_ALLOWED|UNKNOWN_ACTION|CAPABILITY|REMOTE_HOST_ACTION_LOCAL_ONLY/i.test(raw);
        })()}
        fallback={<ErrorNotice error={overviewQuery.error() ?? quickAction.error()} onRetry={overviewQuery.refresh} />}
      >
        <div class="overview-remote-strip" role="status">
          <span>{t('desktop.settingsOverview.legacyHostUnsupported')}</span>
        </div>
      </Show>

      <Show when={snapshot()}>
        {(snap) => (
          <>
            {/* Section 1: Needs attention (quiet single bar when all healthy) */}
            <section class="overview-section" aria-label={t('desktop.settingsOverview.sectionAttention')}>
              <Show
                when={attentionList().length > 0}
                fallback={
                  <div class="overview-healthy-bar" role="status">
                    <span class="overview-health-dot" data-tone="ok" aria-hidden="true" />
                    <span>{t('desktop.settingsOverview.allHealthy')}</span>
                  </div>
                }
              >
                <div class="overview-section-label">
                  {t('desktop.settingsOverview.sectionAttentionCount', { count: attentionList().length })}
                </div>
                <div class="overview-list">
                  <For each={visibleAttention()}>
                    {(item) => {
                      const copy = () => renderAttentionCopy(item);
                      const busy = () => busyItemId() === item.id;
                      return (
                        <div class="overview-attention-row" data-severity={item.severity}>
                          <span class="overview-attention-indicator" data-severity={item.severity} aria-hidden="true">
                            <Icon name="alertCircle" size="sm" />
                          </span>
                          <div class="overview-row-copy">
                            <strong>{copy().title}</strong>
                            <Show when={copy().meta}>
                              <small class="muted">{copy().meta}</small>
                            </Show>
                          </div>
                          <div class="overview-row-actions">
                            <Show
                              when={!isLocalWriteBlocked(item)}
                              fallback={
                                <Action onClick={() => navigateToSetting(item.target)} disabled={busy()}>
                                  {copy().secondaryCta ?? t('desktop.settingsOverview.gap.channelDisconnected.open')}
                                </Action>
                              }
                            >
                              <Show when={copy().secondaryCta}>
                                <Action onClick={() => navigateToSetting(item.target)} disabled={busy()}>
                                  {copy().secondaryCta}
                                </Action>
                              </Show>
                              <Action
                                primary={item.severity === 'error'}
                                onClick={() => void runAttentionAction(item)}
                                disabled={busy()}
                              >
                                {copy().cta}
                              </Action>
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
                <Show when={hiddenAttentionCount() > 0}>
                  <button
                    type="button"
                    class="text-link-button overview-more-toggle"
                    onClick={() => setExpandedAttention((v) => !v)}
                  >
                    {expandedAttention()
                      ? t('desktop.settingsOverview.collapseAttention')
                      : t('desktop.settingsOverview.showMoreAttention', { count: hiddenAttentionCount() })}
                  </button>
                </Show>
              </Show>
            </section>

            {/* Section 2: Six flat system status rows */}
            <section class="overview-section" aria-label={t('desktop.settingsOverview.sectionStatus')}>
              <div class="overview-section-label">{t('desktop.settingsOverview.sectionStatus')}</div>
              <div class="overview-list">
                {/* 1. Models & routing */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/models')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/models');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="link" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.models')}</span>
                    <small class="muted">
                      {snap().models.activeConnectionsCount > 0
                        ? t('desktop.settingsOverview.row.modelsSummary', {
                            models: snap().models.usableModelsCount,
                            providers: snap().models.activeConnectionsCount,
                            routes: snap().models.routesCount,
                          })
                        : t('desktop.settingsOverview.row.modelsNone')}
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <Show when={snap().models.defaultModelLabel}>
                      <span class="overview-meta-pill">
                        {t('desktop.settingsOverview.row.modelsDefault', { model: snap().models.defaultModelLabel! })}
                      </span>
                    </Show>
                    <Show when={props.desktop && !remote.isRemote() && snap().workspace.activeBotsCount > 0}>
                      <button
                        type="button"
                        class="overview-inline-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          openBatchSwitch();
                        }}
                      >
                        {t('desktop.settingsOverview.quickBatchSwitch')}
                      </button>
                    </Show>
                    <Icon name="next" size="sm" />
                  </div>
                </div>

                {/* 2. Runtimes */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/models/runtimes')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/models/runtimes');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="cpu" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.runtimes')}</span>
                    <small class="muted">
                      {t('desktop.settingsOverview.row.runtimesSummary', { ready: snap().runtimes.readyCount })}
                      {snap().runtimes.readyNames.length > 0
                        ? ` · ${snap().runtimes.readyNames.slice(0, 4).join(' · ')}`
                        : ''}
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <Show
                      when={snap().runtimes.updatesAvailableCount > 0}
                      fallback={
                        <span class="muted overview-trailing-text">
                          {t('desktop.settingsOverview.row.runtimesUpToDate')}
                        </span>
                      }
                    >
                      <span class="overview-status-badge" data-tone="warn">
                        {t('desktop.settingsOverview.row.runtimesUpdates', {
                          count: snap().runtimes.updatesAvailableCount,
                        })}
                      </span>
                    </Show>
                    <Icon name="next" size="sm" />
                  </div>
                </div>

                {/* 3. Last 7 days usage */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/usage')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/usage');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="chart" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.usage')}</span>
                    <small class="muted">
                      <Show
                        when={snap().usage7d && snap().usage7d!.totalTokens > 0}
                        fallback={t('desktop.settingsOverview.row.usageEmpty')}
                      >
                        {t('desktop.settingsOverview.row.usageSummary', {
                          tokens: formatCompactTokens(snap().usage7d!.totalTokens),
                          cost: formatUsd(snap().usage7d!.apiCostUsd, false, snap().usage7d!.currency),
                        })}
                        {' · '}
                        {t('desktop.settingsOverview.row.usageToday', {
                          tokens: formatCompactTokens(snap().usage7d!.todayTokens),
                        })}
                      </Show>
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <Show when={snap().usage7d}>
                      {(u) => <OverviewSparkline dailyTokens={u().dailyTokens} dailyLabels={u().dailyLabels} />}
                    </Show>
                    <Icon name="next" size="sm" />
                  </div>
                </div>

                {/* 4. Channels & remote */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/channels')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/channels');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="chat" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.channelsRemote')}</span>
                    <small class="muted">
                      {snap().channels.totalEnabled > 0
                        ? t('desktop.settingsOverview.row.channelsCount', {
                            connected: snap().channels.connectedCount,
                            total: snap().channels.totalEnabled,
                          })
                        : t('desktop.settingsOverview.row.channelsNone')}
                      <Show when={snap().channels.enabledWebhooksCount > 0}>
                        {' · '}
                        {t('desktop.settingsOverview.row.webhooksCount', {
                          count: snap().channels.enabledWebhooksCount,
                        })}
                      </Show>
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <button
                      type="button"
                      class="overview-remote-pill"
                      onClick={(e) => {
                        e.stopPropagation();
                        go('settings/remote');
                      }}
                    >
                      <ConnectionDot status={remoteIndicator()} />
                      <span>
                        {!snap().remote.enabled
                          ? t('desktop.settingsOverview.row.remoteOff')
                          : snap().remote.connectedDevicesCount > 0
                            ? t('desktop.settingsOverview.row.remoteDevices', {
                                count: snap().remote.connectedDevicesCount,
                              })
                            : connectionStatusLabel(remoteIndicator())}
                      </span>
                    </button>
                    <Icon name="next" size="sm" />
                  </div>
                </div>

                {/* 5. Capabilities & security */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/mcp')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/mcp');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="plug" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.capabilities')}</span>
                    <small class="muted">
                      {t('desktop.settingsOverview.row.capabilitiesSummary', {
                        mcp: snap().capabilities.connectedMcpCount,
                        skills: snap().capabilities.enabledSkillsCount,
                        rules: snap().capabilities.approvalRulesCount,
                      })}
                      <Show when={snap().capabilities.browserEnabled}>
                        {' · '}
                        {t('desktop.settingsOverview.row.capabilitiesBrowser')}
                      </Show>
                      <Show when={snap().capabilities.computerUseEnabled}>
                        {' · '}
                        {t('desktop.settingsOverview.row.capabilitiesCua')}
                      </Show>
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <Icon name="next" size="sm" />
                  </div>
                </div>

                {/* 6. Appearance & updates */}
                <div
                  class="overview-status-row"
                  role="button"
                  tabindex={0}
                  onClick={() => go('settings/appearance')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      go('settings/appearance');
                    }
                  }}
                >
                  <span class="overview-row-icon" aria-hidden="true">
                    <Icon name="palette" size="md" />
                  </span>
                  <div class="overview-row-copy">
                    <span class="overview-row-title">{t('desktop.settingsOverview.row.appearanceSystem')}</span>
                    <small class="muted">
                      {t('desktop.settingsOverview.row.appearanceMeta', {
                        theme: activeThemeName(),
                        mode: resolvedModeLabel(),
                        fontSize: fontSizePx(),
                      })}
                    </small>
                  </div>
                  <div class="overview-row-trailing">
                    <button
                      type="button"
                      class="overview-inline-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        go('settings/updates');
                      }}
                    >
                      {snap().updates.status === 'available' || snap().updates.status === 'downloaded'
                        ? t('desktop.settingsOverview.row.versionAvailable', {
                            version: snap().updates.availableVersion ?? snap().updates.currentVersion,
                          })
                        : t('desktop.settingsOverview.row.versionLatest', { version: snap().updates.currentVersion })}
                    </button>
                    <Icon name="next" size="sm" />
                  </div>
                </div>
              </div>
            </section>

            {/* Section 3: Workspace pulse & quick actions */}
            <section class="overview-section" aria-label={t('desktop.settingsOverview.sectionWorkspace')}>
              <div class="overview-section-label">{t('desktop.settingsOverview.sectionWorkspace')}</div>
              <div class="overview-workspace-strip">
                <div class="overview-workspace-meta muted">
                  <span>
                    {t('desktop.settingsOverview.workspaceCounts', {
                      bots: snap().workspace.activeBotsCount,
                      groups: snap().workspace.groupChatsCount,
                      flows: snap().workspace.activeFlowsCount,
                      schedules: snap().workspace.activeSchedulesCount,
                    })}
                  </span>
                  <Show when={snap().workspace.nextScheduleAt && snap().workspace.nextScheduleName}>
                    <span>
                      {' · '}
                      {t('desktop.settingsOverview.nextSchedule', {
                        name: snap().workspace.nextScheduleName!,
                        time: formatTimeShort(snap().workspace.nextScheduleAt),
                      })}
                    </span>
                  </Show>
                </div>
                <div class="overview-quick-actions">
                  <Show when={props.desktop && !remote.isRemote()}>
                    <Action icon="sliders" onClick={() => openBatchSwitch()}>
                      {t('desktop.settingsOverview.quickBatchSwitch')}
                    </Action>
                  </Show>
                  <Action icon="terminal" onClick={() => go('settings/diagnostics')}>
                    {t('desktop.settingsOverview.quickDiagnostics')}
                  </Action>
                  <Action icon="download" onClick={() => go('settings/updates')}>
                    {t('desktop.settingsOverview.quickCheckUpdates')}
                  </Action>
                </div>
              </div>
            </section>
          </>
        )}
      </Show>

      <Show when={batchSwitchOpen()}>
        <BatchModelSwitchModal
          initialTarget={batchInitialTarget()}
          onClose={() => {
            setBatchSwitchOpen(false);
            overviewQuery.refresh();
          }}
        />
      </Show>
    </div>
  );
}
