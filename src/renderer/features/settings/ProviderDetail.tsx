import { formatCurrencyBalance } from '@tidehand/i18n';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js';
import { CHATGPT_SIWC_PRESET_ID } from '../../../shared/chatgpt-siwc';
import { computeQuotaPaceRemainingPercent, hasQuotaReading, type QuotaBalance } from '../../../shared/model-routing';
import {
  isManagedRuntime,
  type ManagedRuntime,
  type RuntimesInventoryResponse,
  type ToolRuntimeId,
} from '../../../shared/model-runtimes';
import { providerOAuthDescriptor } from '../../../shared/provider-oauth';
import { providerPreset } from '../../../shared/provider-presets';
import {
  canRenewSubscriptionConnection,
  getRuntimeDescriptor,
  isSubscriptionConnection,
} from '../../../shared/runtime-descriptors';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, SelectField, SwitchField, timestamp } from '../../ui/live';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { ImpactRows } from './ModelRoutes';
import { ChatGptConnect } from '../onboarding/ChatGptConnect';
import { OAuthConnect } from './OAuthConnect';
import { presetLabel } from './ProviderEndpointForm';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import { formatQuotaUpdatedAt } from '../usage/usage-format';
import { strategyLabel } from './route-labels';
import type { ModelConnection, ModelDirectory } from './model-types';

type LifecycleAction = 'pause' | 'disconnect' | 'remove';

function providerName(kind: ModelConnection['kind'], t: DesktopTranslate) {
  return t(getRuntimeDescriptor(kind).displayNameKey);
}

/**
 * Provider detail pane displaying connection header, neutral sub-tabs for
 * Connection & account vs Model catalogue, quota meters, multi-account pool
 * management (merge/split/renew/concurrency/accept-tasks), and ACP capability boundaries.
 */
export function ProviderDetail(props: {
  connection: ModelConnection;
  catalog: ModelDirectory;
  onEdit: () => void;
  onAddModel: () => void;
}) {
  const { t, language } = usePreferences();
  const { formatError } = useI18n();
  const remote = useRemoteContext();
  const [tab, setTab] = createSignal<'account' | 'catalogue'>('account');
  const [feedback, setFeedback] = createSignal('');
  const [testingConn, setTestingConn] = createSignal(false);
  const [testResult, setTestResult] = createSignal<
    { ok: boolean; latencyMs: number; modelCount?: number; error?: string } | undefined
  >();
  const [loginUrl, setLoginUrl] = createSignal<string>();
  const [renewOAuth, setRenewOAuth] = createSignal(false);
  const [renewChatGpt, setRenewChatGpt] = createSignal(false);
  const [lifecycle, setLifecycle] = createSignal<LifecycleAction>();
  const menuId = createUniqueId();
  let menuRef: HTMLDivElement | undefined;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let renewGen = 0;
  const autoQuotaRefreshedAt = new Map<string, number>();
  const action = createHostAction();

  createEffect(
    () => {
      const conn = props.connection;
      return {
        id: conn.id,
        epoch: conn.identityEpoch,
        eligible: Boolean(
          !remote.isRemote() &&
            conn.reportsQuota &&
            conn.enabled &&
            !conn.disconnected &&
            conn.authStatus !== 'failed' &&
            (conn.authStatus === 'passed' || Boolean(conn.quota)),
        ),
        needsRefresh: Boolean(!conn.quota || conn.quotaStale || !hasQuotaReading(conn.quota)),
      };
    },
    (state) => {
      if (!state.eligible || !state.needsRefresh) return;
      const key = `${state.id}:${state.epoch}`;
      const now = Date.now();
      const prev = autoQuotaRefreshedAt.get(key) ?? 0;
      if (now - prev < 60_000) return;
      autoQuotaRefreshedAt.set(key, now);
      void invoke('models.refreshQuota', { connectionId: state.id, force: false })
        .then(() => {
          refreshHostViews();
        })
        .catch(() => {
          // Best-effort passive refresh; manual Refresh button surfaces explicit errors.
        });
    },
  );

  function stopRenewPolling() {
    renewGen++;
    clearTimeout(renewTimer);
    renewTimer = undefined;
  }

  onCleanup(() => {
    stopRenewPolling();
  });

  const onWindowFocus = () => {
    if (loginUrl()) {
      clearTimeout(renewTimer);
      pollRenewLogin(renewGen, 60);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowFocus);
    onCleanup(() => window.removeEventListener('focus', onWindowFocus));
  }

  const runtimeDescriptor = () => getRuntimeDescriptor(props.connection.kind);

  function completeRenewCommand() {
    return runtimeDescriptor().completeLoginAction ?? 'models.completeCodexLogin';
  }

  function pollRenewLogin(attempt: number, remaining: number) {
    if (renewGen !== attempt) return;
    void invoke<{ ready: boolean; phase?: string; error?: string; detail?: string }>(completeRenewCommand(), {
      connectionId: props.connection.id,
    })
      .then((result) => {
        if (renewGen !== attempt) return;
        if (result.ready) {
          stopRenewPolling();
          setLoginUrl(undefined);
          setFeedback(t('domain.status.connected'));
          refreshHostViews();
          return;
        }
        if (result.phase === 'failed') {
          stopRenewPolling();
          setLoginUrl(undefined);
          setFeedback(result.detail || t('desktop.base.failed'));
          return;
        }
        if (result.phase === 'cancelled') {
          stopRenewPolling();
          setLoginUrl(undefined);
          return;
        }
        if (remaining > 0) {
          renewTimer = setTimeout(() => pollRenewLogin(attempt, remaining - 1), 2_000);
        }
      })
      .catch(() => {
        if (renewGen === attempt) stopRenewPolling();
      });
  }

  function startRenewSignIn(fallbackUrl?: string) {
    stopRenewPolling();
    const attempt = renewGen;
    setFeedback('');
    void action.execute(async () => {
      const result = await invoke<{ authUrl?: string; completed?: boolean }>('models.login', {
        connectionId: props.connection.id,
      });
      if (renewGen !== attempt) return;
      if (result.completed) {
        pollRenewLogin(attempt, 5);
        return;
      }
      const targetUrl = result.authUrl ?? fallbackUrl;
      if (targetUrl) {
        setLoginUrl(targetUrl);
        pollRenewLogin(attempt, 145);
        await invoke('links.open', { url: targetUrl });
      }
    });
  }

  const models = () =>
    props.catalog.models.filter((model) => model.connectionId === props.connection.id && model.available !== false);
  const pools = () =>
    props.catalog.routes.filter(
      (route) => !route.removed && route.candidates.some((candidate) => candidate.connectionId === props.connection.id),
    );
  const quotaWindows = () =>
    props.connection.quota?.windows.filter((window) => !window.resetsAt || window.resetsAt > Date.now()) ?? [];
  const quotaBalances = (): QuotaBalance[] => props.connection.quota?.balances ?? [];
  const isBalanceOnlyQuota = () =>
    quotaWindows().length === 0 &&
    (quotaBalances().length > 0 || (props.connection.presetId ?? '').toLowerCase() === 'deepseek');
  const balanceBreakdown = (entry: QuotaBalance) => {
    const parts: string[] = [];
    if (typeof entry.toppedUp === 'number' && Number.isFinite(entry.toppedUp)) {
      parts.push(
        t('desktop.settingsModels.balanceToppedUp', { amount: formatCurrencyBalance(entry.toppedUp, entry.currency) }),
      );
    }
    if (typeof entry.granted === 'number' && Number.isFinite(entry.granted)) {
      parts.push(
        t('desktop.settingsModels.balanceGranted', { amount: formatCurrencyBalance(entry.granted, entry.currency) }),
      );
    }
    return parts.join(' · ');
  };
  const activeConnections = () => props.catalog.connections.filter((row) => !row.removed);
  const isFirst = () => activeConnections()[0]?.id === props.connection.id;
  const isLast = () => activeConnections().at(-1)?.id === props.connection.id;

  const isSubscription = () => isSubscriptionConnection(props.connection);

  const oauthPreset = () => (props.connection.presetId ? providerPreset(props.connection.presetId) : undefined);
  const oauthDescriptor = () =>
    props.connection.presetId ? providerOAuthDescriptor(props.connection.presetId) : undefined;

  const sameVendorSubscriptionPeers = () =>
    props.catalog.connections.filter(
      (row) =>
        !row.removed &&
        row.id !== props.connection.id &&
        row.providerKey === props.connection.providerKey &&
        isSubscriptionConnection(row),
    );

  const isStandalone = () => props.connection.poolMode === 'standalone';

  const subtitle = () => {
    const preset = props.connection.presetId && providerPreset(props.connection.presetId);
    const vendor = preset
      ? presetLabel(preset, language())
      : (runtimeDescriptor().defaultVendorName ?? providerName(props.connection.kind, t));
    return [vendor, props.connection.accountLabel, props.connection.protocol].filter(Boolean).join(' · ');
  };

  const statusText = () =>
    props.connection.disconnected
      ? t('desktop.settingsModels.disconnected')
      : props.connection.enabled
        ? t('desktop.base.enabled')
        : t('desktop.base.paused');

  const statusTone = () => (props.connection.disconnected ? 'warn' : props.connection.enabled ? 'passed' : 'muted');

  const effectiveCatalogStatus = () =>
    props.connection.catalogStatus === 'passed' && models().length === 0
      ? 'unverified'
      : props.connection.catalogStatus;

  const checkMeta = (value?: string) =>
    value === 'passed'
      ? { label: t('desktop.settingsModels.verified'), tone: 'passed' }
      : value === 'failed'
        ? { label: t('desktop.base.failed'), tone: 'warn' }
        : { label: t('desktop.settingsModels.notYetVerified'), tone: 'muted' };

  function run(command: string, input: Record<string, unknown> = {}) {
    setFeedback('');
    void action.execute(
      () => invoke(command, { connectionId: props.connection.id, ...input }),
      () => setFeedback(t('desktop.settingsModels.completed')),
    );
  }

  function closeMenu() {
    menuRef?.hidePopover?.();
  }

  return (
    <section class="provider-management-detail">
      <header class="provider-detail-header">
        <div class="provider-detail-heading">
          <div class="provider-detail-title-row">
            <h3>{props.connection.name}</h3>
            <span class={`status-chip ${statusTone()}`}>{statusText()}</span>
            <Show when={isSubscription()}>
              <span class="status-chip">
                {isStandalone() ? t('desktop.settingsModels.standalone') : t('desktop.settingsModels.accountPool')}
              </span>
            </Show>
            <Show
              when={
                props.connection.kind === 'opencode' &&
                props.connection.authMode === 'free' &&
                !props.connection.hasCredential
              }
            >
              <span class="status-chip picked">{t('desktop.settingsModels.freeTier')}</span>
            </Show>
          </div>
          <span class="muted">{subtitle()}</span>
        </div>
        <RemoteLockBox inline class="actions">
          <Show when={props.connection.enabled && !props.connection.disconnected}>
            <Action
              icon="play"
              disabled={testingConn() || action.pending()}
              onClick={() => {
                setTestingConn(true);
                setTestResult(undefined);
                void invoke<{ ok: boolean; latencyMs: number; modelCount?: number; error?: string }>(
                  'models.testConnection',
                  { connectionId: props.connection.id },
                )
                  .then((res) => {
                    setTestResult(res);
                    refreshHostViews();
                  })
                  .catch((err) => {
                    const code =
                      err && typeof err === 'object' && 'code' in err
                        ? String((err as { code?: unknown }).code)
                        : 'MODEL_TEST_FAILED';
                    setTestResult({ ok: false, latencyMs: 0, error: code });
                  })
                  .finally(() => setTestingConn(false));
              }}
            >
              {testingConn()
                ? t('desktop.settingsModels.testingConnection')
                : t('desktop.settingsModels.testConnection')}
            </Action>
          </Show>
          <Action icon="edit" onClick={props.onEdit}>
            {t('desktop.base.edit')}
          </Action>
          <div class="provider-more-wrap">
            <button
              type="button"
              class="icon-button outlined provider-more-trigger"
              popovertarget={menuId}
              aria-label={t('common.action.moreActions')}
              title={t('common.action.moreActions')}
            >
              <Icon name="more" />
            </button>
            <div ref={menuRef} id={menuId} popover="auto" class="action-popover provider-more-menu">
              <Show when={activeConnections().length > 1}>
                <button
                  type="button"
                  class="nav-link"
                  disabled={action.pending() || isFirst()}
                  onClick={() => {
                    closeMenu();
                    run('models.moveConnection', { expectedVersion: props.connection.version, direction: -1 });
                  }}
                >
                  <Icon name="up" size="sm" />
                  <span>{t('desktop.settingsModels.moveConnectionUp')}</span>
                </button>
                <button
                  type="button"
                  class="nav-link"
                  disabled={action.pending() || isLast()}
                  onClick={() => {
                    closeMenu();
                    run('models.moveConnection', { expectedVersion: props.connection.version, direction: 1 });
                  }}
                >
                  <Icon name="down" size="sm" />
                  <span>{t('desktop.settingsModels.moveConnectionDown')}</span>
                </button>
              </Show>
              <Show when={!props.connection.disconnected}>
                <Show
                  when={props.connection.enabled}
                  fallback={
                    <button
                      type="button"
                      class="nav-link"
                      disabled={action.pending()}
                      onClick={() => {
                        closeMenu();
                        run('models.setEnabled', {
                          id: props.connection.id,
                          expectedVersion: props.connection.version,
                          enabled: true,
                        });
                      }}
                    >
                      <Icon name="play" size="sm" />
                      <span>{t('common.action.enable')}</span>
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      closeMenu();
                      setLifecycle('pause');
                    }}
                  >
                    <Icon name="eyeOff" size="sm" />
                    <span>{t('desktop.bots.pause')}</span>
                  </button>
                </Show>
                <Show when={isSubscription()}>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      closeMenu();
                      setLifecycle('disconnect');
                    }}
                  >
                    <Icon name="plug" size="sm" />
                    <span>{t('desktop.settingsModels.signOutDisconnect')}</span>
                  </button>
                </Show>
              </Show>
              <button
                type="button"
                class="nav-link danger-link"
                onClick={() => {
                  closeMenu();
                  setLifecycle('remove');
                }}
              >
                <Icon name="trash" size="sm" />
                <span>{t('desktop.settingsModels.removeConnection')}</span>
              </button>
            </div>
          </div>
        </RemoteLockBox>
      </header>

      <Show
        when={
          testResult() && !(testResult()!.ok && testResult()!.modelCount === 0 && models().length > 0)
            ? testResult()
            : undefined
        }
      >
        {(res) => (
          <div class={['connection-test-status', res().ok ? 'is-ok' : 'is-fail']} role="status">
            <Icon name={res().ok ? 'check' : 'close'} />
            <span>
              {res().ok
                ? res().modelCount !== undefined
                  ? res().modelCount === 0
                    ? t('desktop.settingsModels.connectionOkNoModels', { ms: res().latencyMs })
                    : t('desktop.settingsModels.connectionOkModels', {
                        ms: res().latencyMs,
                        count: res().modelCount!,
                      })
                  : t('desktop.settingsModels.connectionOkLatency', { ms: res().latencyMs })
                : t('desktop.settingsModels.connectionTestFailed', {
                    code: formatError(res().error ?? 'MODEL_TEST_FAILED').message,
                  })}
            </span>
          </div>
        )}
      </Show>

      <div class="provider-subtabs" role="tablist" aria-label={props.connection.name}>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'account' ? 'true' : 'false'}
          onClick={() => setTab('account')}
        >
          {t('desktop.settingsModels.connectionAndAccount')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'catalogue' ? 'true' : 'false'}
          onClick={() => setTab('catalogue')}
        >
          {t('desktop.settingsModels.modelCatalogue')}
          <span class="tab-count">{models().length}</span>
        </button>
      </div>

      <Show when={tab() === 'account'}>
        <RemoteLockBox class="provider-account-panel">
          <Show
            when={
              isManagedRuntime(props.connection.kind)
                ? (props.connection.kind as ManagedRuntime)
                : props.connection.presetId === 'deepseek-harness'
                  ? ('deepseek-harness' as const)
                  : undefined
            }
            keyed
          >
            {(kind) => <ConnectionRuntime kind={kind} connection={props.connection} />}
          </Show>

          <div class="verification-strip">
            <div class="verification-cell">
              <span class="muted">{t('desktop.base.configure')}</span>
              <span class={`status-chip ${checkMeta(props.connection.configStatus).tone}`}>
                {checkMeta(props.connection.configStatus).label}
              </span>
            </div>
            <div class="verification-cell">
              <span class="muted">{t('desktop.settingsModels.modelCatalogue')}</span>
              <span class={`status-chip ${checkMeta(effectiveCatalogStatus()).tone}`}>
                {checkMeta(effectiveCatalogStatus()).label}
              </span>
            </div>
            <div class="verification-cell">
              <span class="muted">{t('desktop.settingsModels.authentication')}</span>
              <span class={`status-chip ${checkMeta(props.connection.authStatus).tone}`}>
                {checkMeta(props.connection.authStatus).label}
              </span>
            </div>
          </div>

          <Show when={props.connection.baseUrl}>
            <div class="provider-info-row">
              <span class="muted">{t('desktop.base.endpoint')}</span>
              <span class="live-wrap">{props.connection.baseUrl}</span>
            </div>
          </Show>

          <Show
            when={
              props.connection.kind === 'opencode' &&
              props.connection.authMode === 'free' &&
              !props.connection.hasCredential
            }
          >
            <div class="guidance-note">
              <span class="status-chip warn">{t('desktop.settingsModels.freeTierDataMayBe')}</span>
              <p class="muted">{t('desktop.settingsModels.opencodeZenFreeModelsHave')}</p>
              <Action icon="key" onClick={props.onEdit}>
                {t('desktop.settingsModels.addOpencodeApiKey')}
              </Action>
            </div>
          </Show>

          <Show when={props.connection.kind === 'acp-plugin'}>
            <div class="provider-section">
              <h4>{t('desktop.settingsModels.standaloneAcpEngineBoundaries')}</h4>
              <Show when={props.connection.pluginEngineId}>
                <div class="provider-info-row">
                  <span class="muted">{t('desktop.settingsModels.engineId2')}</span>
                  <code>{props.connection.pluginEngineId}</code>
                </div>
              </Show>
              <div class="import-source-pills">
                <span class={`status-chip ${props.connection.pluginCapabilities?.tools ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.tools
                    ? t('desktop.settingsModels.toolsDeclared')
                    : t('desktop.settingsModels.toolsFailClosed')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.permissionGate ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.permissionGate
                    ? t('desktop.settingsModels.permissionGateDeclared')
                    : t('desktop.settingsModels.permissionGateFailClosed')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.efforts ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.efforts
                    ? t('desktop.settingsModels.effortsDeclared')
                    : t('desktop.settingsModels.effortsNone')}
                </span>
                <Show when={props.connection.pluginCapabilities?.streamingMode === 'step-committed'}>
                  <span class="status-chip warn">{t('desktop.settingsModels.stepCommittedOutput')}</span>
                </Show>
              </div>
              <p class="muted">{t('desktop.settingsModels.localStandaloneAcpOnlyUnsupported')}</p>
            </div>
          </Show>

          <Show
            when={
              quotaWindows().length > 0 ||
              quotaBalances().length > 0 ||
              (props.connection.reportsQuota && props.connection.authStatus === 'passed')
            }
          >
            <div class="provider-section">
              <div class="provider-section-head">
                <div class="provider-quota-title">
                  <h4>
                    {isBalanceOnlyQuota()
                      ? t('desktop.settingsModels.accountBalance')
                      : t('desktop.settingsModels.remainingQuota')}
                  </h4>
                  <Show when={props.connection.quota?.observedAt}>
                    {(ts) => (
                      <span class="muted provider-quota-updated">{formatQuotaUpdatedAt(ts(), Date.now(), t)}</span>
                    )}
                  </Show>
                </div>
                <Show
                  when={
                    props.connection.reportsQuota &&
                    (props.connection.authStatus === 'passed' ||
                      quotaWindows().length > 0 ||
                      quotaBalances().length > 0) &&
                    props.connection.authStatus !== 'failed'
                  }
                >
                  <Action
                    icon="refresh"
                    disabled={action.pending() || !props.connection.enabled}
                    onClick={() => run('models.refreshQuota')}
                  >
                    {isBalanceOnlyQuota()
                      ? t('desktop.settingsModels.refreshBalance')
                      : t('desktop.settingsModels.refreshQuota')}
                  </Action>
                </Show>
              </div>
              <Show
                when={quotaWindows().length > 0 || quotaBalances().length > 0}
                fallback={
                  <p class="muted">
                    {isBalanceOnlyQuota()
                      ? t('desktop.settingsModels.noRecentBalanceSnapshotYet')
                      : t('desktop.settingsModels.noRecentQuotaSnapshotYet')}
                  </p>
                }
              >
                <Show when={quotaBalances().length > 0}>
                  <div class="quota-balances">
                    <For each={quotaBalances()}>
                      {(entry) => {
                        const depleted = () => Boolean(props.connection.quota?.blocked) || entry.amount <= 0;
                        const detail = () => balanceBreakdown(entry);
                        return (
                          <div class="quota-balance-row">
                            <span class={depleted() ? 'quota-balance-amount quota-low' : 'quota-balance-amount'}>
                              {formatCurrencyBalance(entry.amount, entry.currency)}
                              <Show when={props.connection.quota?.blocked}>
                                <span class="muted"> · {t('desktop.settingsModels.balanceUnavailable')}</span>
                              </Show>
                            </span>
                            <Show when={detail()}>
                              <span class="muted quota-balance-breakdown">{detail()}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
                <Show when={quotaWindows().length > 0}>
                  <div class="quota-meters">
                    <For each={quotaWindows()}>
                      {(win) => {
                        const pct = Math.max(0, Math.min(100, Math.round(win.remaining)));
                        const pacePct = computeQuotaPaceRemainingPercent(win.resetsAt, win.minutes);
                        return (
                          <div class="quota-meter">
                            <div class="quota-meter-head">
                              <span class={pct <= 15 ? 'quota-low' : ''}>
                                <Show when={win.label}>
                                  <span class="muted">{win.label} · </span>
                                </Show>
                                {pct}%
                              </span>
                              <Show when={win.resetsAt}>
                                <span class="muted">
                                  {t('desktop.settingsModels.resets')} · {timestamp(win.resetsAt, language())}
                                </span>
                              </Show>
                            </div>
                            <div class="quota-bar">
                              <div class={['quota-bar-fill', { 'is-low': pct <= 15 }]} style={{ width: `${pct}%` }} />
                              <Show when={pacePct !== undefined && pacePct > 0 && pacePct < 100}>
                                <span
                                  class="quota-bar-pace"
                                  style={{ left: `${pacePct}%` }}
                                  title={t('desktop.settingsModels.windowTimeLeft', { p0: Math.round(pacePct!) })}
                                />
                              </Show>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </Show>

          <Show when={isSubscription()}>
            <div class="provider-section">
              <div class="provider-section-head">
                <h4>{t('desktop.settingsModels.accountPoolPolicy')}</h4>
                <div class="actions">
                  <Show when={canRenewSubscriptionConnection(props.connection)}>
                    <Action
                      disabled={action.pending() || (!props.connection.enabled && !props.connection.disconnected)}
                      onClick={() => startRenewSignIn(runtimeDescriptor().renewSignIn?.fallbackUrl)}
                    >
                      {t('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show
                    when={
                      props.connection.disconnected &&
                      props.connection.authMode === 'local' &&
                      runtimeDescriptor().localReconnect
                    }
                  >
                    {(reconnect) => (
                      <Action
                        primary
                        disabled={action.pending()}
                        onClick={() => run(reconnect().action, { poolMode: isStandalone() ? 'standalone' : 'pooled' })}
                      >
                        {t(reconnect().labelKey)}
                      </Action>
                    )}
                  </Show>
                  <Show when={props.connection.authMode === 'oauth' && oauthDescriptor()}>
                    <Action disabled={action.pending()} onClick={() => setRenewOAuth(true)}>
                      {t('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show when={props.connection.presetId === CHATGPT_SIWC_PRESET_ID}>
                    <Action disabled={action.pending()} onClick={() => setRenewChatGpt(true)}>
                      {t('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show
                    when={isStandalone()}
                    fallback={
                      <Action
                        disabled={action.pending()}
                        onClick={() =>
                          run('models.setPoolMembership', { expectedVersion: props.connection.version, pooled: false })
                        }
                      >
                        {t('desktop.settingsModels.splitOutOfPool')}
                      </Action>
                    }
                  >
                    <Action
                      disabled={action.pending() || sameVendorSubscriptionPeers().length === 0}
                      onClick={() =>
                        run('models.setPoolMembership', { expectedVersion: props.connection.version, pooled: true })
                      }
                    >
                      {t('desktop.settingsModels.mergeIntoAccountPool')}
                    </Action>
                  </Show>
                </div>
              </div>

              <Show when={loginUrl()}>
                {(url) => (
                  <div class="provider-login-bar">
                    <CommandButton
                      action="links.open"
                      label={t('desktop.settingsModels.openOfficialLogin')}
                      input={() => ({ url: url() })}
                    />
                    <Action
                      icon="copy"
                      onClick={() =>
                        void action.execute(
                          () => navigator.clipboard.writeText(url()),
                          () => setFeedback(t('desktop.settingsModels.linkCopied')),
                        )
                      }
                    >
                      {t('desktop.settingsModels.copyLoginLink')}
                    </Action>
                    <Action
                      onClick={() =>
                        void action.execute(
                          () =>
                            invoke<{ ready: boolean }>(completeRenewCommand(), {
                              connectionId: props.connection.id,
                            }),
                          (result) =>
                            setFeedback(
                              result.ready
                                ? t('domain.status.connected')
                                : t('desktop.settingsModels.finishSigningInInYour2'),
                            ),
                        )
                      }
                    >
                      {t('desktop.settingsModels.checkSignedInAccount')}
                    </Action>
                  </div>
                )}
              </Show>

              <div class="settings-rows compact-rows">
                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsModels.acceptNewTasks')}
                    description={t('desktop.settingsModels.whenOffNewRunsSkip')}
                    checked={props.connection.acceptTasks !== false}
                    disabled={action.pending()}
                    onChange={(value) =>
                      run('models.setAccountPolicy', { expectedVersion: props.connection.version, acceptTasks: value })
                    }
                  />
                </div>
                <div class="setting-row">
                  <span>{t('desktop.settingsModels.concurrentRuns')}</span>
                  <SelectField
                    label=""
                    value={String(props.connection.concurrency ?? '')}
                    items={[
                      { value: '', label: t('desktop.settingsRemote.unlimited') },
                      ...[...new Set([1, 2, 3, 4, 5, 10, props.connection.concurrency ?? 1])]
                        .sort((a, b) => a - b)
                        .map((value) => ({ value: String(value), label: String(value) })),
                    ]}
                    onChange={(value) =>
                      run('models.setAccountPolicy', {
                        expectedVersion: props.connection.version,
                        limit: value ? Number(value) : null,
                      })
                    }
                  />
                </div>
                <Show when={props.connection.kind === 'codex'}>
                  <div class="setting-row">
                    <SwitchField
                      label={t('desktop.settingsModels.usePaidCreditsAfterIncluded')}
                      checked={props.connection.allowCredits === true}
                      disabled={action.pending()}
                      onChange={(value) =>
                        run('models.setAccountPolicy', {
                          expectedVersion: props.connection.version,
                          allowCredits: value,
                        })
                      }
                    />
                  </div>
                </Show>
              </div>
            </div>
          </Show>

          <Show when={pools().length > 0}>
            <div class="provider-section">
              <h4>{t('desktop.settingsModels.smartRouting')}</h4>
              <div class="provider-route-links">
                <For each={pools()}>
                  {(route) => (
                    <div class="provider-route-link-row">
                      <span>
                        <strong>
                          {route.accountPool ? t('desktop.settingsModels.accountAllocation') : route.name}
                        </strong>
                        <small class="muted"> · {strategyLabel(route.strategy, t)}</small>
                      </span>
                      <a class="text-link" href={href('settings/models/routes/route/' + route.id)}>
                        {t('desktop.settingsModels.adjustRouting')}
                      </a>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={feedback()}>
            <p class="muted" role="status">
              {feedback()}
            </p>
          </Show>
          <ErrorNotice error={action.error()} />
        </RemoteLockBox>
      </Show>

      <Show when={tab() === 'catalogue'}>
        <RemoteLockBox>
          <ModelCatalogPanel connection={props.connection} models={models()} onAddModel={props.onAddModel} />
        </RemoteLockBox>
      </Show>

      <Show when={renewOAuth() && oauthPreset() && oauthDescriptor()}>
        <Modal
          title={t('desktop.settingsModels.renewSignIn') + ' · ' + props.connection.name}
          onClose={() => setRenewOAuth(false)}
        >
          <OAuthConnect
            preset={oauthPreset()!}
            descriptor={oauthDescriptor()!}
            connectionId={props.connection.id}
            onClose={() => setRenewOAuth(false)}
          />
        </Modal>
      </Show>

      <Show when={renewChatGpt()}>
        <Modal
          title={t('desktop.settingsModels.renewSignIn') + ' · ' + props.connection.name}
          onClose={() => setRenewChatGpt(false)}
        >
          <ChatGptConnect autoStart onClose={() => setRenewChatGpt(false)} onConnected={() => setRenewChatGpt(false)} />
        </Modal>
      </Show>

      <Show when={lifecycle()} keyed>
        {(mode) => (
          <LifecycleConfirmModal connection={props.connection} mode={mode} onClose={() => setLifecycle(undefined)} />
        )}
      </Show>
    </section>
  );
}

function LifecycleConfirmModal(props: { connection: ModelConnection; mode: LifecycleAction; onClose: () => void }) {
  const { t } = usePreferences();
  const action = createHostAction();
  const affected = createHostQuery<Array<{ type: string; id?: string; name?: string }>>('models.previewImpact', () => ({
    id: props.connection.id,
  }));

  const copy = () => {
    if (props.mode === 'pause') {
      return {
        title: t('desktop.settingsModels.pauseConnection'),
        body: t('desktop.settingsModels.pauseThisConnectionForFuture'),
        confirm: t('desktop.bots.pause'),
      };
    }
    if (props.mode === 'disconnect') {
      return {
        title: t('desktop.settingsModels.disconnectAuthorization'),
        body: t('desktop.settingsModels.stopUsingThisAuthorizationIn'),
        confirm: t('desktop.settingsModels.disconnect'),
      };
    }
    return {
      title: t('desktop.settingsModels.removeConnection'),
      body: t('desktop.settingsModels.removeThisConnectionAndIts'),
      confirm: t('desktop.settingsModels.removeConnection'),
    };
  };

  function confirm() {
    const command = props.mode === 'pause' ? 'models.setEnabled' : 'models.disconnect';
    const payload =
      props.mode === 'pause'
        ? {
            id: props.connection.id,
            connectionId: props.connection.id,
            expectedVersion: props.connection.version,
            enabled: false,
          }
        : {
            connectionId: props.connection.id,
            id: props.connection.id,
            expectedVersion: props.connection.version,
            ...(props.mode === 'remove' ? { remove: true } : {}),
          };
    void action.execute(
      () => invoke(command, payload),
      () => {
        refreshHostViews();
        props.onClose();
      },
    );
  }

  return (
    <Modal title={copy().title} onClose={props.onClose}>
      <div class="live-stack">
        <p>{copy().body}</p>
        <div class="provider-impact-box">
          <h3>{t('desktop.settingsModels.usedBy')}</h3>
          <Loading active={affected.loading()} />
          <Show when={affected.data()}>{(rows) => <ImpactRows rows={rows()} />}</Show>
          <ErrorNotice error={affected.error()} onRetry={affected.refresh} />
        </div>
        <ErrorNotice error={action.error()} />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
          <Action primary disabled={action.pending()} onClick={confirm}>
            {action.pending() ? t('desktop.settingsCapabilities.working') : copy().confirm}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

function ConnectionRuntime(props: { kind: ManagedRuntime | 'deepseek-harness'; connection: ModelConnection }) {
  const { t } = usePreferences();
  const managedKind = isManagedRuntime(props.kind) ? props.kind : undefined;
  const runtime = managedKind ? createRuntimePreparation(managedKind) : undefined;
  const inventory = createHostQuery<RuntimesInventoryResponse>(
    'models.runtimesInventory',
    () => ({ ids: [props.kind as ToolRuntimeId], checkUpdates: false }),
    true,
  );
  const action = createHostAction();
  const [checking, setChecking] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [unverifiedNotice, setUnverifiedNotice] = createSignal('');
  const snap = () => inventory.data()?.tools[0];
  const working = () =>
    Boolean(runtime && ['locating', 'downloading', 'verifying', 'installing'].includes(runtime.status().phase));

  function prepare(useManaged = false) {
    if (!runtime) return;
    void action.execute(async () => {
      await runtime.prepare();
      if (useManaged)
        await invoke('models.useManagedRuntime', {
          connectionId: props.connection.id,
          expectedVersion: props.connection.version,
        });
      await inventory.refresh();
    });
  }

  function checkOne() {
    setUnverifiedNotice('');
    setChecking(true);
    void action
      .execute(async () => {
        await invoke('models.runtimesInventory', { ids: [props.kind], checkUpdates: true, force: true });
        await inventory.refresh();
      })
      .finally(() => setChecking(false));
  }

  function upgradeManaged() {
    if (!managedKind) return;
    setUnverifiedNotice('');
    void action.execute(async () => {
      try {
        await invoke('models.updateRuntime', { id: managedKind, mode: 'latest' });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
        if (code === 'MODEL_RUNTIME_UPDATE_UNVERIFIED') {
          setUnverifiedNotice(t('desktop.settingsModels.runtimesUpdateUnverified'));
          return;
        }
        throw err;
      }
      await inventory.refresh();
    });
  }

  function copyUpgrade(cmd: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(cmd).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2_000);
  }

  function sourceLabel(source?: string) {
    switch (source) {
      case 'managed':
        return t('desktop.settingsModels.runtimesSourceManaged');
      case 'local':
        return t('desktop.settingsModels.runtimesSourceLocal');
      case 'override':
        return t('desktop.settingsModels.runtimesSourceOverride');
      default:
        return t('desktop.settingsModels.runtimesSourceMissing');
    }
  }

  return (
    <div class="runtime-inline-wrap">
      <Show when={snap()}>
        {(tool) => (
          <div class="runtime-inline-strip">
            <div class="runtime-inline-info">
              <span class="muted">{t('desktop.settingsModels.runtimesInlineLabel')}</span>
              <span class="runtime-version-mono">{tool().installedVersion ? `v${tool().installedVersion}` : '—'}</span>
              <span class="runtime-source-chip" data-source={tool().source}>
                {sourceLabel(tool().source)}
              </span>
              <Show when={tool().updateAvailable && tool().latestVersion}>
                <span class="runtime-status-text tone-accent">
                  {t('desktop.settingsModels.runtimesUpdateAvailable', { version: tool().latestVersion ?? '' })}
                </span>
              </Show>
            </div>
            <div class="runtime-inline-actions">
              <Show when={managedKind && tool().source === 'managed' && tool().updateAvailable}>
                <Action primary disabled={action.pending() || working()} onClick={upgradeManaged}>
                  {t('desktop.settingsModels.runtimesUpdate')}
                </Action>
              </Show>
              <Show when={tool().source !== 'managed' && tool().updateAvailable && tool().upgradeCommand}>
                <Action onClick={() => copyUpgrade(tool().upgradeCommand!)}>
                  {copied()
                    ? t('desktop.settingsModels.runtimesCopied')
                    : t('desktop.settingsModels.runtimesCopyCommand')}
                </Action>
              </Show>
              <Action disabled={checking() || action.pending()} onClick={checkOne}>
                {checking()
                  ? t('desktop.settingsModels.runtimesChecking')
                  : t('desktop.settingsModels.runtimesCheckUpdates')}
              </Action>
              <a class="text-link" href={href('settings/models/runtimes')}>
                {t('desktop.settingsModels.runtimesManageLink')}
              </a>
            </div>
          </div>
        )}
      </Show>
      <Show when={runtime && (runtime.pending() || (!props.connection.executable && working()))}>
        <RuntimeProgress status={runtime!.status()} onCancel={runtime!.pending() ? runtime!.cancel : undefined} />
      </Show>
      <Show when={props.connection.executable && managedKind}>
        <div class="provider-info-row">
          <span class="muted">{t('desktop.settingsModels.runtimeOverride')}</span>
          <Action disabled={action.pending()} onClick={() => prepare(true)}>
            {t('desktop.settingsModels.useTheAppManagedVersion')}
          </Action>
        </div>
      </Show>
      <Show when={unverifiedNotice()}>
        <p class="muted">{unverifiedNotice()}</p>
      </Show>
      <Show when={runtime && !props.connection.executable && runtime.status().phase === 'failed'}>
        <ErrorNotice error={runtime!.status().error} showCode={false} onRetry={() => prepare()} />
      </Show>
      <ErrorNotice error={action.error()} showCode={false} />
    </div>
  );
}
