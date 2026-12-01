import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal, createUniqueId, For, Show } from 'solid-js';
import { computeQuotaPaceRemainingPercent } from '../../../shared/model-routing';
import { isManagedRuntime, type ManagedRuntime } from '../../../shared/model-runtimes';
import { providerOAuthDescriptor } from '../../../shared/provider-oauth';
import { providerPreset } from '../../../shared/provider-presets';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, SelectField, SwitchField, timestamp } from '../../ui/live';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { ImpactRows } from './ModelRoutes';
import { OAuthConnect } from './OAuthConnect';
import { presetLabel } from './ProviderEndpointForm';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import { strategyLabel } from './route-labels';
import type { ModelConnection, ModelDirectory } from './model-types';

type LifecycleAction = 'pause' | 'disconnect' | 'remove';

function providerName(
  kind: ModelConnection['kind'],
  t: ReturnType<typeof usePreferences>['t'],
  i18nT: DesktopTranslate,
) {
  switch (kind) {
    case 'codex':
      return t('codex');
    case 'pi':
      return t('pi');
    case 'opencode':
      return i18nT('desktop.settingsModels.opencodeAcp');
    case 'claude':
      return i18nT('desktop.settingsModels.claudeCode');
    case 'antigravity':
      return i18nT('desktop.settingsModels.antigravity');
    case 'acp-plugin':
      return i18nT('desktop.settingsModels.acpPluginEngine');
  }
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
  const { t, language, i18nT } = usePreferences();
  const [tab, setTab] = createSignal<'account' | 'catalogue'>('account');
  const [feedback, setFeedback] = createSignal('');
  const [loginUrl, setLoginUrl] = createSignal<string>();
  const [renewOAuth, setRenewOAuth] = createSignal(false);
  const [lifecycle, setLifecycle] = createSignal<LifecycleAction>();
  const menuId = createUniqueId();
  let menuRef: HTMLDivElement | undefined;
  const action = createHostAction();

  const models = () =>
    props.catalog.models.filter((model) => model.connectionId === props.connection.id && model.available !== false);
  const pools = () =>
    props.catalog.routes.filter(
      (route) => !route.removed && route.candidates.some((candidate) => candidate.connectionId === props.connection.id),
    );
  const quotaWindows = () =>
    props.connection.quota?.windows.filter((window) => !window.resetsAt || window.resetsAt > Date.now()) ?? [];
  const activeConnections = () => props.catalog.connections.filter((row) => !row.removed);
  const isFirst = () => activeConnections()[0]?.id === props.connection.id;
  const isLast = () => activeConnections().at(-1)?.id === props.connection.id;

  const isSubscription = () =>
    props.connection.subscription === true ||
    props.connection.kind === 'codex' ||
    (props.connection.kind === 'claude' &&
      (props.connection.authMode === 'local' || props.connection.authMode === 'subscription')) ||
    (props.connection.kind === 'antigravity' &&
      (props.connection.authMode === 'local' || props.connection.authMode === 'subscription')) ||
    props.connection.authMode === 'oauth';

  const oauthPreset = () => (props.connection.presetId ? providerPreset(props.connection.presetId) : undefined);
  const oauthDescriptor = () =>
    props.connection.presetId ? providerOAuthDescriptor(props.connection.presetId) : undefined;

  const sameVendorSubscriptionPeers = () =>
    props.catalog.connections.filter(
      (row) =>
        !row.removed &&
        row.id !== props.connection.id &&
        row.providerKey === props.connection.providerKey &&
        (row.subscription === true ||
          row.kind === 'codex' ||
          row.authMode === 'oauth' ||
          row.authMode === 'subscription' ||
          row.authMode === 'local'),
    );

  const isStandalone = () => props.connection.poolMode === 'standalone';

  const subtitle = () => {
    const preset = props.connection.presetId && providerPreset(props.connection.presetId);
    const vendor = preset
      ? presetLabel(preset, language())
      : props.connection.kind === 'codex'
        ? 'OpenAI'
        : providerName(props.connection.kind, t, i18nT);
    return [vendor, props.connection.accountLabel, props.connection.protocol].filter(Boolean).join(' · ');
  };

  const statusText = () =>
    props.connection.disconnected
      ? i18nT('desktop.settingsModels.disconnected')
      : props.connection.enabled
        ? t('enabled')
        : t('paused');

  const statusTone = () => (props.connection.disconnected ? 'warn' : props.connection.enabled ? 'passed' : 'muted');

  const checkMeta = (value?: string) =>
    value === 'passed'
      ? { label: i18nT('desktop.settingsModels.verified'), tone: 'passed' }
      : value === 'failed'
        ? { label: t('failed'), tone: 'warn' }
        : { label: i18nT('desktop.settingsModels.notYetVerified'), tone: 'muted' };

  function run(command: string, input: Record<string, unknown> = {}) {
    setFeedback('');
    void action.execute(
      () => invoke(command, { connectionId: props.connection.id, ...input }),
      () => setFeedback(i18nT('desktop.settingsModels.completed')),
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
                {isStandalone() ? i18nT('desktop.settingsModels.standalone') : i18nT('desktop.settingsModels.accountPool')}
              </span>
            </Show>
            <Show
              when={
                props.connection.kind === 'opencode' &&
                props.connection.authMode === 'free' &&
                !props.connection.hasCredential
              }
            >
              <span class="status-chip picked">{i18nT('desktop.settingsModels.freeTier')}</span>
            </Show>
          </div>
          <span class="muted">{subtitle()}</span>
        </div>
        <RemoteLockBox inline class="actions">
          <Action icon="edit" onClick={props.onEdit}>
            {t('edit')}
          </Action>
          <div class="provider-more-wrap">
            <button
              type="button"
              class="icon-button outlined provider-more-trigger"
              popovertarget={menuId}
              aria-label={i18nT('common.action.moreActions')}
              title={i18nT('common.action.moreActions')}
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
                  <Icon name="up" />
                  <span>{i18nT('desktop.settingsModels.moveConnectionUp')}</span>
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
                  <Icon name="down" />
                  <span>{i18nT('desktop.settingsModels.moveConnectionDown')}</span>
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
                      <Icon name="play" />
                      <span>{i18nT('common.action.enable')}</span>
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
                    <Icon name="eyeOff" />
                    <span>{i18nT('desktop.bots.pause')}</span>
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
                    <Icon name="plug" />
                    <span>{i18nT('desktop.settingsModels.signOutDisconnect')}</span>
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
                <Icon name="trash" />
                <span>{i18nT('desktop.settingsModels.removeConnection')}</span>
              </button>
            </div>
          </div>
        </RemoteLockBox>
      </header>

      <div class="provider-subtabs" role="tablist" aria-label={props.connection.name}>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'account' ? 'true' : 'false'}
          onClick={() => setTab('account')}
        >
          {i18nT('desktop.settingsModels.connectionAndAccount')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'catalogue' ? 'true' : 'false'}
          onClick={() => setTab('catalogue')}
        >
          {i18nT('desktop.settingsModels.modelCatalogue')}
          <span class="tab-count">{models().length}</span>
        </button>
      </div>

      <Show when={tab() === 'account'}>
        <RemoteLockBox class="provider-account-panel">
          <Show
            when={
              props.connection.enabled && isManagedRuntime(props.connection.kind) ? props.connection.kind : undefined
            }
            keyed
          >
            {(kind) => <ConnectionRuntime kind={kind} connection={props.connection} />}
          </Show>

          <div class="verification-strip">
            <div class="verification-cell">
              <span class="muted">{t('configure')}</span>
              <span class={`status-chip ${checkMeta(props.connection.configStatus).tone}`}>
                {checkMeta(props.connection.configStatus).label}
              </span>
            </div>
            <div class="verification-cell">
              <span class="muted">{i18nT('desktop.settingsModels.modelCatalogue')}</span>
              <span class={`status-chip ${checkMeta(props.connection.catalogStatus).tone}`}>
                {checkMeta(props.connection.catalogStatus).label}
              </span>
            </div>
            <div class="verification-cell">
              <span class="muted">{i18nT('desktop.settingsModels.authentication')}</span>
              <span class={`status-chip ${checkMeta(props.connection.authStatus).tone}`}>
                {checkMeta(props.connection.authStatus).label}
              </span>
            </div>
          </div>

          <Show when={props.connection.baseUrl}>
            <div class="provider-info-row">
              <span class="muted">{t('endpoint')}</span>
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
              <span class="status-chip warn">
                {i18nT('desktop.settingsModels.freeTierDataMayBe')}
              </span>
              <p class="muted">
                {i18nT('desktop.settingsModels.opencodeZenFreeModelsHave')}
              </p>
              <Action icon="key" onClick={props.onEdit}>
                {i18nT('desktop.settingsModels.addOpencodeApiKey')}
              </Action>
            </div>
          </Show>

          <Show when={props.connection.kind === 'acp-plugin'}>
            <div class="provider-section">
              <h4>{i18nT('desktop.settingsModels.standaloneAcpEngineBoundaries')}</h4>
              <Show when={props.connection.pluginEngineId}>
                <div class="provider-info-row">
                  <span class="muted">{i18nT('desktop.settingsModels.engineId2')}</span>
                  <code>{props.connection.pluginEngineId}</code>
                </div>
              </Show>
              <div class="import-source-pills">
                <span class={`status-chip ${props.connection.pluginCapabilities?.tools ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.tools
                    ? i18nT('desktop.settingsModels.toolsDeclared')
                    : i18nT('desktop.settingsModels.toolsFailClosed')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.permissionGate ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.permissionGate
                    ? i18nT('desktop.settingsModels.permissionGateDeclared')
                    : i18nT('desktop.settingsModels.permissionGateFailClosed')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.efforts ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.efforts
                    ? i18nT('desktop.settingsModels.effortsDeclared')
                    : i18nT('desktop.settingsModels.effortsNone')}
                </span>
              </div>
              <p class="muted">
                {i18nT('desktop.settingsModels.localStandaloneAcpOnlyUnsupported')}
              </p>
            </div>
          </Show>

          <Show
            when={
              quotaWindows().length > 0 || (props.connection.reportsQuota && props.connection.authStatus === 'passed')
            }
          >
            <div class="provider-section">
              <div class="provider-section-head">
                <h4>{i18nT('desktop.settingsModels.remainingQuota')}</h4>
                <Show when={props.connection.reportsQuota && props.connection.authStatus === 'passed'}>
                  <Action
                    icon="refresh"
                    disabled={action.pending() || !props.connection.enabled}
                    onClick={() => run('models.refreshQuota')}
                  >
                    {i18nT('desktop.settingsModels.refreshQuota')}
                  </Action>
                </Show>
              </div>
              <Show
                when={quotaWindows().length > 0}
                fallback={<p class="muted">{i18nT('desktop.settingsModels.noRecentQuotaSnapshotYet')}</p>}
              >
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
                                {i18nT('desktop.settingsModels.resets')} · {timestamp(win.resetsAt, language())}
                              </span>
                            </Show>
                          </div>
                          <div class="quota-bar">
                            <div class={['quota-bar-fill', { 'is-low': pct <= 15 }]} style={{ width: `${pct}%` }} />
                            <Show when={pacePct !== undefined && pacePct > 0 && pacePct < 100}>
                              <span
                                class="quota-bar-pace"
                                style={{ left: `${pacePct}%` }}
                                title={i18nT('desktop.settingsModels.windowTimeLeft', { p0: Math.round(pacePct!) })}
                              />
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          <Show when={isSubscription()}>
            <div class="provider-section">
              <div class="provider-section-head">
                <h4>{i18nT('desktop.settingsModels.accountPoolPolicy')}</h4>
                <div class="actions">
                  <Show when={props.connection.kind === 'codex' && props.connection.authMode !== 'local'}>
                    <Action
                      disabled={action.pending() || (!props.connection.enabled && !props.connection.disconnected)}
                      onClick={() =>
                        void action.execute(
                          () => invoke<{ authUrl: string }>('models.login', { connectionId: props.connection.id }),
                          (result) => setLoginUrl(result.authUrl),
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show
                    when={
                      props.connection.kind === 'codex' &&
                      props.connection.disconnected &&
                      props.connection.authMode === 'local'
                    }
                  >
                    <Action
                      primary
                      disabled={action.pending()}
                      onClick={() =>
                        run('models.connectLocalCodex', { poolMode: isStandalone() ? 'standalone' : 'pooled' })
                      }
                    >
                      {i18nT('desktop.settingsModels.reconnectLocalCodex')}
                    </Action>
                  </Show>
                  <Show when={props.connection.kind === 'claude' && props.connection.authMode === 'subscription'}>
                    <Action
                      disabled={action.pending() || (!props.connection.enabled && !props.connection.disconnected)}
                      onClick={() =>
                        void action.execute(
                          () => invoke<{ authUrl?: string }>('models.login', { connectionId: props.connection.id }),
                          (result) => setLoginUrl(result.authUrl ?? 'https://claude.ai/login'),
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show
                    when={
                      props.connection.kind === 'claude' &&
                      props.connection.disconnected &&
                      props.connection.authMode === 'local'
                    }
                  >
                    <Action
                      primary
                      disabled={action.pending()}
                      onClick={() =>
                        run('models.connectLocalClaude', { poolMode: isStandalone() ? 'standalone' : 'pooled' })
                      }
                    >
                      {i18nT('desktop.settingsModels.reconnectLocalClaudeCode')}
                    </Action>
                  </Show>
                  <Show when={props.connection.kind === 'antigravity' && props.connection.authMode === 'subscription'}>
                    <Action
                      disabled={action.pending() || (!props.connection.enabled && !props.connection.disconnected)}
                      onClick={() =>
                        void action.execute(
                          () => invoke<{ authUrl?: string }>('models.login', { connectionId: props.connection.id }),
                          (result) => {
                            if (result.authUrl) setLoginUrl(result.authUrl);
                          },
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.renewSignIn')}
                    </Action>
                  </Show>
                  <Show
                    when={
                      props.connection.kind === 'antigravity' &&
                      props.connection.disconnected &&
                      props.connection.authMode === 'local'
                    }
                  >
                    <Action
                      primary
                      disabled={action.pending()}
                      onClick={() =>
                        run('models.connectLocalAntigravity', { poolMode: isStandalone() ? 'standalone' : 'pooled' })
                      }
                    >
                      {i18nT('desktop.settingsModels.reconnectLocalAntigravity')}
                    </Action>
                  </Show>
                  <Show when={props.connection.authMode === 'oauth' && oauthDescriptor()}>
                    <Action disabled={action.pending()} onClick={() => setRenewOAuth(true)}>
                      {i18nT('desktop.settingsModels.renewSignIn')}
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
                        {i18nT('desktop.settingsModels.splitOutOfPool')}
                      </Action>
                    }
                  >
                    <Action
                      disabled={action.pending() || sameVendorSubscriptionPeers().length === 0}
                      onClick={() =>
                        run('models.setPoolMembership', { expectedVersion: props.connection.version, pooled: true })
                      }
                    >
                      {i18nT('desktop.settingsModels.mergeIntoAccountPool')}
                    </Action>
                  </Show>
                </div>
              </div>

              <Show when={loginUrl()}>
                {(url) => (
                  <div class="provider-login-bar">
                    <CommandButton
                      action="links.open"
                      label={i18nT('desktop.settingsModels.openOfficialLogin')}
                      input={() => ({ url: url() })}
                    />
                    <Action
                      icon="copy"
                      onClick={() =>
                        void action.execute(
                          () => navigator.clipboard.writeText(url()),
                          () => setFeedback(i18nT('desktop.settingsModels.linkCopied')),
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.copyLoginLink')}
                    </Action>
                    <Action
                      onClick={() =>
                        void action.execute(
                          () =>
                            invoke<{ ready: boolean }>(
                              props.connection.kind === 'claude'
                                ? 'models.completeClaudeLogin'
                                : props.connection.kind === 'antigravity'
                                  ? 'models.completeAntigravityLogin'
                                  : 'models.completeCodexLogin',
                              { connectionId: props.connection.id },
                            ),
                          (result) =>
                            setFeedback(
                              result.ready
                                ? i18nT('domain.status.connected')
                                : i18nT('desktop.settingsModels.finishSigningInInYour2'),
                            ),
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.checkSignedInAccount')}
                    </Action>
                  </div>
                )}
              </Show>

              <div class="settings-rows compact-rows">
                <div class="setting-row">
                  <SwitchField
                    label={i18nT('desktop.settingsModels.acceptNewTasks')}
                    description={i18nT('desktop.settingsModels.whenOffNewRunsSkip')}
                    checked={props.connection.acceptTasks !== false}
                    disabled={action.pending()}
                    onChange={(value) =>
                      run('models.setAccountPolicy', { expectedVersion: props.connection.version, acceptTasks: value })
                    }
                  />
                </div>
                <div class="setting-row">
                  <span>{i18nT('desktop.settingsModels.concurrentRuns')}</span>
                  <SelectField
                    label=""
                    value={String(props.connection.concurrency ?? '')}
                    items={[
                      { value: '', label: i18nT('desktop.settingsRemote.unlimited') },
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
                      label={i18nT('desktop.settingsModels.usePaidCreditsAfterIncluded')}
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
              <h4>{i18nT('desktop.settingsModels.smartRouting')}</h4>
              <div class="provider-route-links">
                <For each={pools()}>
                  {(route) => (
                    <div class="provider-route-link-row">
                      <span>
                        <strong>{route.accountPool ? i18nT('desktop.settingsModels.accountAllocation') : route.name}</strong>
                        <small class="muted"> · {strategyLabel(route.strategy, i18nT)}</small>
                      </span>
                      <a class="text-link" href={href('settings/models/routes/route/' + route.id)}>
                        {i18nT('desktop.settingsModels.adjustRouting')}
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
        <Modal title={i18nT('desktop.settingsModels.renewSignIn') + ' · ' + props.connection.name} onClose={() => setRenewOAuth(false)}>
          <OAuthConnect
            preset={oauthPreset()!}
            descriptor={oauthDescriptor()!}
            connectionId={props.connection.id}
            onClose={() => setRenewOAuth(false)}
          />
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
  const { t, i18nT } = usePreferences();
  const action = createHostAction();
  const affected = createHostQuery<Array<{ type: string; id?: string; name?: string }>>('models.previewImpact', () => ({
    id: props.connection.id,
  }));

  const copy = () => {
    if (props.mode === 'pause') {
      return {
        title: i18nT('desktop.settingsModels.pauseConnection'),
        body: i18nT('desktop.settingsModels.pauseThisConnectionForFuture'),
        confirm: i18nT('desktop.bots.pause'),
      };
    }
    if (props.mode === 'disconnect') {
      return {
        title: i18nT('desktop.settingsModels.disconnectAuthorization'),
        body: i18nT('desktop.settingsModels.stopUsingThisAuthorizationIn'),
        confirm: i18nT('desktop.settingsModels.disconnect'),
      };
    }
    return {
      title: i18nT('desktop.settingsModels.removeConnection'),
      body: i18nT('desktop.settingsModels.removeThisConnectionAndIts'),
      confirm: i18nT('desktop.settingsModels.removeConnection'),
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
          <h3>{i18nT('desktop.settingsModels.usedBy')}</h3>
          <Loading active={affected.loading()} />
          <Show when={affected.data()}>{(rows) => <ImpactRows rows={rows()} />}</Show>
          <ErrorNotice error={affected.error()} onRetry={affected.refresh} />
        </div>
        <ErrorNotice error={action.error()} />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <Action primary disabled={action.pending()} onClick={confirm}>
            {action.pending() ? i18nT('desktop.settingsCapabilities.working') : copy().confirm}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

function ConnectionRuntime(props: { kind: ManagedRuntime; connection: ModelConnection }) {
  const { i18nT } = usePreferences();
  const runtime = createRuntimePreparation(props.kind);
  const action = createHostAction();
  const working = () => ['locating', 'downloading', 'verifying', 'installing'].includes(runtime.status().phase);
  function prepare(useManaged = false) {
    void action.execute(async () => {
      await runtime.prepare();
      if (useManaged)
        await invoke('models.useManagedRuntime', {
          connectionId: props.connection.id,
          expectedVersion: props.connection.version,
        });
    });
  }
  return (
    <>
      <Show when={runtime.pending() || (!props.connection.executable && working())}>
        <RuntimeProgress status={runtime.status()} onCancel={runtime.pending() ? runtime.cancel : undefined} />
      </Show>
      <Show when={props.connection.executable}>
        <div class="provider-info-row">
          <span class="muted">{i18nT('desktop.settingsModels.runtimeOverride')}</span>
          <Action disabled={action.pending()} onClick={() => prepare(true)}>
            {i18nT('desktop.settingsModels.useTheAppManagedVersion')}
          </Action>
        </div>
      </Show>
      <Show when={!props.connection.executable && runtime.status().phase === 'failed'}>
        <ErrorNotice error={runtime.status().error} showCode={false} onRetry={() => prepare()} />
      </Show>
      <ErrorNotice error={action.error()} showCode={false} />
    </>
  );
}
