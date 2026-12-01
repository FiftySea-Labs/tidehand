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
  tr: ReturnType<typeof usePreferences>['tr'],
) {
  switch (kind) {
    case 'codex':
      return t('codex');
    case 'pi':
      return t('pi');
    case 'opencode':
      return tr('OpenCode (ACP)', 'OpenCode (ACP)');
    case 'claude':
      return tr('Claude Code', 'Claude Code');
    case 'antigravity':
      return tr('Antigravity', 'Antigravity');
    case 'acp-plugin':
      return tr('ACP Plugin Engine', 'ACP 插件引擎');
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
  const { t, tr, language } = usePreferences();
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
        : providerName(props.connection.kind, t, tr);
    return [vendor, props.connection.accountLabel, props.connection.protocol].filter(Boolean).join(' · ');
  };

  const statusText = () =>
    props.connection.disconnected
      ? tr('Disconnected', '已断开')
      : props.connection.enabled
        ? t('enabled')
        : t('paused');

  const statusTone = () => (props.connection.disconnected ? 'warn' : props.connection.enabled ? 'passed' : 'muted');

  const checkMeta = (value?: string) =>
    value === 'passed'
      ? { label: tr('Verified', '已验证'), tone: 'passed' }
      : value === 'failed'
        ? { label: t('failed'), tone: 'warn' }
        : { label: tr('Not yet verified', '尚未验证'), tone: 'muted' };

  function run(command: string, input: Record<string, unknown> = {}) {
    setFeedback('');
    void action.execute(
      () => invoke(command, { connectionId: props.connection.id, ...input }),
      () => setFeedback(tr('Completed', '已完成')),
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
                {isStandalone() ? tr('Standalone', '独立连接') : tr('Account pool', '账号池')}
              </span>
            </Show>
            <Show
              when={
                props.connection.kind === 'opencode' &&
                props.connection.authMode === 'free' &&
                !props.connection.hasCredential
              }
            >
              <span class="status-chip picked">{tr('Free tier', '免费体验')}</span>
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
              aria-label={tr('More actions', '更多操作')}
              title={tr('More actions', '更多操作')}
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
                  <span>{tr('Move connection up', '上移连接')}</span>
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
                  <span>{tr('Move connection down', '下移连接')}</span>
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
                      <span>{tr('Enable', '启用')}</span>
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
                    <span>{tr('Pause', '停用')}</span>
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
                    <span>{tr('Sign out / Disconnect', '退出登录 / 断开授权')}</span>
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
                <span>{tr('Remove connection', '删除连接')}</span>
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
          {tr('Connection and account', '连接与账号')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'catalogue' ? 'true' : 'false'}
          onClick={() => setTab('catalogue')}
        >
          {tr('Model catalogue', '模型目录')}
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
              <span class="muted">{tr('Model catalogue', '模型目录')}</span>
              <span class={`status-chip ${checkMeta(props.connection.catalogStatus).tone}`}>
                {checkMeta(props.connection.catalogStatus).label}
              </span>
            </div>
            <div class="verification-cell">
              <span class="muted">{tr('Authentication', '认证')}</span>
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
                {tr('Free tier · Data may be retained', '免费体验 · 数据可能被留存')}
              </span>
              <p class="muted">
                {tr(
                  'OpenCode Zen free models have dynamic rate limits and may retain prompts for model improvement. Avoid sending sensitive data, or add an OpenCode API key to upgrade to zero-retention Zen / Go models.',
                  'OpenCode Zen 免费模型存在动态限流，且请求内容可能被留存用于模型改进。请勿发送敏感信息，或填入 OpenCode API Key 升级为零留存付费 Zen / Go 模型。',
                )}
              </p>
              <Action icon="key" onClick={props.onEdit}>
                {tr('Add OpenCode API key', '填入 OpenCode API Key')}
              </Action>
            </div>
          </Show>

          <Show when={props.connection.kind === 'acp-plugin'}>
            <div class="provider-section">
              <h4>{tr('Standalone ACP engine boundaries', '单机 ACP 引擎能力与边界')}</h4>
              <Show when={props.connection.pluginEngineId}>
                <div class="provider-info-row">
                  <span class="muted">{tr('Engine ID', '引擎标识')}</span>
                  <code>{props.connection.pluginEngineId}</code>
                </div>
              </Show>
              <div class="import-source-pills">
                <span class={`status-chip ${props.connection.pluginCapabilities?.tools ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.tools
                    ? tr('Tools: declared', '受控工具：已声明')
                    : tr('Tools: fail-closed', '受控工具：未声明（拒绝）')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.permissionGate ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.permissionGate
                    ? tr('Permission gate: declared', '每轮权限闸：已声明')
                    : tr('Permission gate: fail-closed', '每轮权限闸：未声明（拒绝）')}
                </span>
                <span class={`status-chip ${props.connection.pluginCapabilities?.efforts ? 'passed' : 'muted'}`}>
                  {props.connection.pluginCapabilities?.efforts
                    ? tr('Efforts: declared', '推理强度：已声明')
                    : tr('Efforts: none', '推理强度：无')}
                </span>
              </div>
              <p class="muted">
                {tr(
                  'Local standalone ACP only. Unsupported capabilities fail closed without falling back to built-in harnesses.',
                  '仅限单机本地运行；缺失协议能力时显式降级或 fail-closed 拒绝，绝不静默回落到其他引擎。',
                )}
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
                <h4>{tr('Remaining quota', '剩余额度')}</h4>
                <Show when={props.connection.reportsQuota && props.connection.authStatus === 'passed'}>
                  <Action
                    icon="refresh"
                    disabled={action.pending() || !props.connection.enabled}
                    onClick={() => run('models.refreshQuota')}
                  >
                    {tr('Refresh quota', '刷新额度')}
                  </Action>
                </Show>
              </div>
              <Show
                when={quotaWindows().length > 0}
                fallback={<p class="muted">{tr('No recent quota snapshot yet.', '暂无最新额度读数。')}</p>}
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
                                {tr('Resets', '重置')} · {timestamp(win.resetsAt, language())}
                              </span>
                            </Show>
                          </div>
                          <div class="quota-bar">
                            <div class={['quota-bar-fill', { 'is-low': pct <= 15 }]} style={{ width: `${pct}%` }} />
                            <Show when={pacePct !== undefined && pacePct > 0 && pacePct < 100}>
                              <span
                                class="quota-bar-pace"
                                style={{ left: `${pacePct}%` }}
                                title={tr(
                                  `Window time left: ${Math.round(pacePct!)}%`,
                                  `周期剩余时间：${Math.round(pacePct!)}%`,
                                )}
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
                <h4>{tr('Account & pool policy', '账号与账号池策略')}</h4>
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
                      {tr('Renew sign-in', '续登')}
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
                      {tr('Reconnect local Codex', '重新连接本机 Codex')}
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
                      {tr('Renew sign-in', '续登')}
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
                      {tr('Reconnect local Claude Code', '重新连接本机 Claude Code')}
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
                      {tr('Renew sign-in', '续登')}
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
                      {tr('Reconnect local Antigravity', '重新连接本机 Antigravity')}
                    </Action>
                  </Show>
                  <Show when={props.connection.authMode === 'oauth' && oauthDescriptor()}>
                    <Action disabled={action.pending()} onClick={() => setRenewOAuth(true)}>
                      {tr('Renew sign-in', '续登')}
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
                        {tr('Split out of pool', '拆出为独立连接')}
                      </Action>
                    }
                  >
                    <Action
                      disabled={action.pending() || sameVendorSubscriptionPeers().length === 0}
                      onClick={() =>
                        run('models.setPoolMembership', { expectedVersion: props.connection.version, pooled: true })
                      }
                    >
                      {tr('Merge into account pool', '合并进账号池')}
                    </Action>
                  </Show>
                </div>
              </div>

              <Show when={loginUrl()}>
                {(url) => (
                  <div class="provider-login-bar">
                    <CommandButton
                      action="links.open"
                      label={tr('Open official login', '打开官方登录')}
                      input={() => ({ url: url() })}
                    />
                    <Action
                      icon="copy"
                      onClick={() =>
                        void action.execute(
                          () => navigator.clipboard.writeText(url()),
                          () => setFeedback(tr('Link copied', '链接已复制')),
                        )
                      }
                    >
                      {tr('Copy login link', '复制登录链接')}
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
                                ? tr('Connected', '已连接')
                                : tr('Finish signing in in your browser.', '请在浏览器完成登录。'),
                            ),
                        )
                      }
                    >
                      {tr('Check signed-in account', '检查已登录账号')}
                    </Action>
                  </div>
                )}
              </Show>

              <div class="settings-rows compact-rows">
                <div class="setting-row">
                  <SwitchField
                    label={tr('Accept new tasks', '允许接新任务')}
                    description={tr(
                      'When off, new runs skip this account while existing bound conversations keep working.',
                      '关闭后仅暂停该账号承接新分配，不影响已绑定的进行中对话。',
                    )}
                    checked={props.connection.acceptTasks !== false}
                    disabled={action.pending()}
                    onChange={(value) =>
                      run('models.setAccountPolicy', { expectedVersion: props.connection.version, acceptTasks: value })
                    }
                  />
                </div>
                <div class="setting-row">
                  <span>{tr('Concurrent runs', '并发上限')}</span>
                  <SelectField
                    label=""
                    value={String(props.connection.concurrency ?? '')}
                    items={[
                      { value: '', label: tr('Unlimited', '不限制') },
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
                      label={tr('Use paid credits after included quota', '套餐用完后允许使用付费额度')}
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
              <h4>{tr('Smart routing', '参与的路由')}</h4>
              <div class="provider-route-links">
                <For each={pools()}>
                  {(route) => (
                    <div class="provider-route-link-row">
                      <span>
                        <strong>{route.accountPool ? tr('Account allocation', '账号分配') : route.name}</strong>
                        <small class="muted"> · {strategyLabel(route.strategy, tr)}</small>
                      </span>
                      <a class="text-link" href={href('settings/models/routes/route/' + route.id)}>
                        {tr('Adjust routing', '调整路由')}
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
        <Modal title={tr('Renew sign-in', '续登') + ' · ' + props.connection.name} onClose={() => setRenewOAuth(false)}>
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
  const { t, tr } = usePreferences();
  const action = createHostAction();
  const affected = createHostQuery<Array<{ type: string; id?: string; name?: string }>>('models.previewImpact', () => ({
    id: props.connection.id,
  }));

  const copy = () => {
    if (props.mode === 'pause') {
      return {
        title: tr('Pause connection', '停用连接'),
        body: tr(
          'Pause this connection for future runs? Saved authorization and settings remain intact.',
          '停用此连接在后续运行中的使用？已保存的授权与配置会保留。',
        ),
        confirm: tr('Pause', '停用'),
      };
    }
    if (props.mode === 'disconnect') {
      return {
        title: tr('Disconnect authorization', '断开授权'),
        body: tr(
          'Stop using this authorization in TideHand? The connection ID and history remain available for reconnection.',
          '停止在搭把手中使用这份授权？连接标识和历史记录会保留，可随时重新连接。',
        ),
        confirm: tr('Disconnect', '断开'),
      };
    }
    return {
      title: tr('Remove connection', '删除连接'),
      body: tr(
        'Remove this connection and its saved authorization? Past run history remains readable.',
        '删除此连接及其保存的授权？已有运行历史仍可查看。',
      ),
      confirm: tr('Remove connection', '删除连接'),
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
          <h3>{tr('Used by', '受影响的使用位置')}</h3>
          <Loading active={affected.loading()} />
          <Show when={affected.data()}>{(rows) => <ImpactRows rows={rows()} />}</Show>
          <ErrorNotice error={affected.error()} onRetry={affected.refresh} />
        </div>
        <ErrorNotice error={action.error()} />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <Action primary disabled={action.pending()} onClick={confirm}>
            {action.pending() ? tr('Working…', '正在处理…') : copy().confirm}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

function ConnectionRuntime(props: { kind: ManagedRuntime; connection: ModelConnection }) {
  const { tr } = usePreferences();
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
          <span class="muted">{tr('Runtime override', '运行时覆盖')}</span>
          <Action disabled={action.pending()} onClick={() => prepare(true)}>
            {tr('Use the app-managed version', '使用应用管理的版本')}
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
