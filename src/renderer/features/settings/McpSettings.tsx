import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { AppCatalogCategory } from '../../../shared/app-catalog';
import { createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { translateForShared } from '@tidehand/i18n/shared';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, SwitchControl } from '../../ui/live';
import { AppCatalogConnectModal } from './AppCatalogConnectModal';
import { LocalCapabilitiesSettings } from './LocalCapabilitiesSettings';
import { McpEditorModal } from './McpEditorModal';
import type { AppCatalogResponse, AppCatalogViewEntry, McpServer } from './capability-types';

type AppsTab = 'catalog' | 'connected' | 'local';
type CategoryFilter = 'all' | AppCatalogCategory;

function transportChip(server: McpServer, i18nT: DesktopTranslate): string {
  if (server.transport === 'stdio') return i18nT('desktop.settingsCapabilities.localStdio');
  if (server.authKind === 'oauth') return i18nT('desktop.settingsCapabilities.httpOauth');
  if (server.authKind === 'headers') return i18nT('desktop.settingsCapabilities.httpKey');
  return 'HTTP';
}

function statusDotClass(server: McpServer): string {
  if (!server.enabled) return 'status-dot paused';
  if (server.status === 'ready') return 'status-dot active';
  if (server.status === 'configured') return 'status-dot';
  return 'status-dot warn';
}

export function McpSettings(props: { initialTab?: AppsTab } = {}) {
  const { t, i18nT } = usePreferences();
  const { t: ti } = useI18n();
  const remote = useRemoteContext();
  const servers = createHostQuery<McpServer[]>('tools.list', () => ({}), true);
  const catalog = createHostQuery<AppCatalogResponse>('apps.catalog', () => (remote.isRemote() ? undefined : {}), true);
  const [tab, setTab] = createSignal<AppsTab>(props.initialTab ?? (remote.isRemote() ? 'connected' : 'catalog'));
  createEffect(
    () => props.initialTab,
    (next) => {
      if (next) setTab(next);
    },
  );
  const [category, setCategory] = createSignal<CategoryFilter>('all');
  const [query, setQuery] = createSignal('');
  const [editor, setEditor] = createSignal<McpServer | 'new'>();
  const [registryOpen, setRegistryOpen] = createSignal(false);
  const [connectingEntry, setConnectingEntry] = createSignal<AppCatalogViewEntry>();
  const [oauthServerId, setOauthServerId] = createSignal('');
  const [oauthError, setOauthError] = createSignal<unknown>();
  const [toolBusyKey, setToolBusyKey] = createSignal('');
  const [toolError, setToolError] = createSignal<unknown>();

  async function toggleServerTool(server: McpServer, toolName: string, enabled: boolean) {
    const key = `${server.id}:${toolName}`;
    setToolError(undefined);
    setToolBusyKey(key);
    try {
      await invoke('tools.setToolDisabled', {
        serverId: server.id,
        expectedVersion: server.version,
        toolName,
        disabled: !enabled,
      });
      servers.refresh();
    } catch (err) {
      setToolError(err);
    } finally {
      setToolBusyKey('');
    }
  }

  async function toggleTrustReadOnly(server: McpServer, trusted: boolean) {
    const key = `${server.id}:readonly`;
    if (toolBusyKey()) return;
    setToolBusyKey(key);
    setToolError(undefined);
    try {
      await invoke('tools.setTrustReadOnlyHint', {
        serverId: server.id,
        expectedVersion: server.version,
        trustReadOnlyHint: trusted,
      });
      servers.refresh();
    } catch (err) {
      setToolError(err);
    } finally {
      setToolBusyKey('');
    }
  }

  async function setProgressiveMode(server: McpServer, mode: 'auto' | 'always' | 'never') {
    const key = `${server.id}:mode`;
    setToolError(undefined);
    setToolBusyKey(key);
    try {
      await invoke('tools.setProgressiveDiscovery', {
        serverId: server.id,
        expectedVersion: server.version,
        mode,
      });
      servers.refresh();
    } catch (err) {
      setToolError(err);
    } finally {
      setToolBusyKey('');
    }
  }

  const [testingServerId, setTestingServerId] = createSignal('');
  const [testErrors, setTestErrors] = createSignal<Record<string, unknown>>({});
  let oauthPoll: ReturnType<typeof setInterval> | undefined;

  async function runTestConnection(server: McpServer) {
    if (testingServerId()) return;
    setTestingServerId(server.id);
    setTestErrors((prev) => {
      const next = { ...prev };
      delete next[server.id];
      return next;
    });
    try {
      await invoke('tools.testConnection', { serverId: server.id, expectedVersion: server.version });
      servers.refresh();
      catalog.refresh();
    } catch (error) {
      setTestErrors((prev) => ({ ...prev, [server.id]: error }));
      servers.refresh();
    } finally {
      setTestingServerId('');
    }
  }

  function stopOAuthPoll() {
    if (oauthPoll) {
      clearInterval(oauthPoll);
      oauthPoll = undefined;
    }
  }
  onCleanup(stopOAuthPoll);

  const filteredCatalog = createMemo(() => {
    const entries = catalog.data()?.entries ?? [];
    const term = query().trim().toLowerCase();
    const cat = category();
    return entries.filter((entry) => {
      if (cat !== 'all' && entry.category !== cat) return false;
      if (!term) return true;
      const tEn = translateForShared('en');
      const tZh = translateForShared('zh-CN');
      return (
        entry.name.toLowerCase().includes(term) ||
        tZh(entry.nameKey).toLowerCase().includes(term) ||
        tEn(entry.taglineKey).toLowerCase().includes(term) ||
        tZh(entry.taglineKey).toLowerCase().includes(term)
      );
    });
  });

  async function startServerOAuth(server: McpServer) {
    setOauthError(undefined);
    setOauthServerId(server.id);
    try {
      const flow = await invoke<{ authorizeUrl: string }>('tools.oauthStart', {
        serverId: server.id,
        expectedVersion: server.version,
      });
      await invoke('links.open', { url: flow.authorizeUrl });
      stopOAuthPoll();
      oauthPoll = setInterval(async () => {
        try {
          const status = await invoke<{ oauthStatus: string; oauthLastError?: string }>('tools.oauthStatus', {
            serverId: server.id,
          });
          if (status.oauthStatus === 'signed_in') {
            stopOAuthPoll();
            setOauthServerId('');
            const latest = (await invoke<McpServer[]>('tools.list')).find((item) => item.id === server.id);
            if (latest) {
              try {
                await invoke('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version });
                setTestErrors((prev) => {
                  const next = { ...prev };
                  delete next[server.id];
                  return next;
                });
              } catch (err) {
                setTestErrors((prev) => ({ ...prev, [server.id]: err }));
              }
            }
            servers.refresh();
            catalog.refresh();
          } else if (status.oauthStatus === 'error') {
            stopOAuthPoll();
            setOauthServerId('');
            setOauthError(status.oauthLastError ?? 'MCP_OAUTH_TOKEN_FAILED');
          }
        } catch {
          // Keep polling while flow is active.
        }
      }, 1200);
    } catch (error) {
      setOauthServerId('');
      setOauthError(error);
    }
  }

  const categories: { value: CategoryFilter; label: () => string }[] = [
    { value: 'all', label: () => t('all') },
    { value: 'productivity', label: () => i18nT('desktop.settingsCapabilities.productivity') },
    { value: 'development', label: () => i18nT('desktop.settingsCapabilities.development') },
    { value: 'macos', label: () => 'macOS' },
    { value: 'knowledge', label: () => i18nT('desktop.settingsCapabilities.knowledge') },
  ];

  return (
    <>
      <div class="model-settings-header">
        <div class="model-settings-top">
          <h2>{t('mcp')}</h2>
          <RemoteLockBox inline class="live-actions model-settings-actions">
            <Action icon="globe" onClick={() => setRegistryOpen(true)}>
              {i18nT('desktop.settingsCapabilities.registry')}
            </Action>
            <Action primary icon="plus" onClick={() => setEditor('new')}>
              {i18nT('desktop.settingsCapabilities.addCustomMcp')}
            </Action>
          </RemoteLockBox>
        </div>
        <div class="model-settings-tabs" role="tablist" aria-label={t('mcp')}>
          <button
            type="button"
            role="tab"
            class="apps-tab-btn"
            aria-selected={tab() === 'catalog' ? 'true' : 'false'}
            onClick={() => setTab('catalog')}
          >
            {i18nT('desktop.settingsCapabilities.catalog')}
          </button>
          <button
            type="button"
            role="tab"
            class="apps-tab-btn"
            aria-selected={tab() === 'connected' ? 'true' : 'false'}
            onClick={() => setTab('connected')}
          >
            <span>{i18nT('desktop.settingsCapabilities.connected')}</span>
            <Show when={(servers.data()?.length ?? 0) > 0}>
              <span class="tab-count">{servers.data()!.length}</span>
            </Show>
          </button>
          <button
            type="button"
            role="tab"
            class="apps-tab-btn"
            aria-selected={tab() === 'local' ? 'true' : 'false'}
            onClick={() => setTab('local')}
          >
            {i18nT('desktop.settingsCapabilities.local')}
          </button>
        </div>
      </div>

      <ErrorNotice error={oauthError()} showCode={false} />

      <Show when={tab() === 'catalog'}>
        <RemoteLockBox class="apps-catalog-panel">
          <div class="catalogue-toolbar">
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                value={query()}
                placeholder={i18nT('desktop.settingsCapabilities.searchApps')}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <div class="route-day-pills" role="group" aria-label={i18nT('desktop.settingsCapabilities.category')}>
              <For each={categories}>
                {(item) => (
                  <button
                    type="button"
                    class="day-pill"
                    aria-pressed={category() === item.value ? 'true' : 'false'}
                    onClick={() => setCategory(item.value)}
                  >
                    {item.label()}
                  </button>
                )}
              </For>
            </div>
          </div>

          <Loading active={catalog.loading()} />
          <ErrorNotice error={catalog.error()} onRetry={catalog.refresh} />

          <Show
            when={filteredCatalog().length}
            fallback={
              <Show when={!catalog.loading()}>
                <Empty icon="plug" compact label={t('noMatches')} />
              </Show>
            }
          >
            <ul class="apps-catalog-grid">
              <For each={filteredCatalog()}>
                {(entry) => {
                  const title = () => ti(entry.nameKey);
                  const tagline = () => ti(entry.taglineKey);
                  const connectedCount = () => entry.installedServers.length;
                  const authLabel = () =>
                    entry.transport === 'stdio'
                      ? i18nT('desktop.settingsCapabilities.localMac')
                      : entry.authKind === 'oauth'
                        ? 'OAuth'
                        : entry.authKind === 'headers'
                          ? i18nT('desktop.settingsCapabilities.apiKey2')
                          : i18nT('desktop.settingsCapabilities.open');
                  return (
                    <li class="apps-catalog-row">
                      <div class="apps-catalog-main">
                        <div class="apps-catalog-title">
                          <strong>{title()}</strong>
                          <span class="status-chip">{authLabel()}</span>
                          <Show when={connectedCount() > 0}>
                            <span class="status-chip passed">
                              {connectedCount() === 1
                                ? i18nT('desktop.settingsCapabilities.connected')
                                : i18nT('desktop.settingsCapabilities.accounts', { p0: connectedCount() })}
                            </span>
                          </Show>
                        </div>
                        <p class="muted">{tagline()}</p>
                      </div>
                      <div class="apps-catalog-actions">
                        <Action onClick={() => setConnectingEntry(entry)}>
                          {connectedCount() > 0 && entry.multiAccount
                            ? i18nT('desktop.settingsCapabilities.addAccount')
                            : connectedCount() > 0
                              ? i18nT('desktop.settingsCapabilities.reconnect')
                              : i18nT('desktop.nav.connect')}
                        </Action>
                      </div>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </RemoteLockBox>
      </Show>

      <Show when={tab() === 'connected'}>
        <div class="apps-connected-panel">
          <Loading active={servers.loading()} />
          <ErrorNotice error={servers.error()} onRetry={servers.refresh} />
          <Show
            when={servers.data()?.length}
            fallback={
              <Show when={!servers.loading()}>
                <Empty icon="plug" compact label={t('noServers')} />
              </Show>
            }
          >
            <ul class="live-rows">
              <For each={servers.data()}>
                {(server) => {
                  const disabledSet = () => new Set(server.disabledTools ?? []);
                  const enabledToolCount = () => server.tools.filter((tool) => !disabledSet().has(tool.name)).length;
                  const discoveryMode = () => server.progressiveDiscovery ?? 'auto';
                  const isProgressiveActive = () =>
                    discoveryMode() === 'always' || (discoveryMode() === 'auto' && enabledToolCount() > 12);
                  return (
                    <li class="live-row app-server-row">
                      <div class="live-step-head">
                        <div class="apps-catalog-title">
                          <span class={statusDotClass(server)} />
                          <strong>{server.name}</strong>
                          <span class="status-chip">{transportChip(server, i18nT)}</span>
                          <Show when={isProgressiveActive()}>
                            <span class="status-chip info">{i18nT('desktop.settingsCapabilities.progressive')}</span>
                          </Show>
                          <Show when={server.authKind === 'oauth'}>
                            <span
                              class={`status-chip ${server.oauthStatus === 'signed_in' ? 'passed' : server.oauthStatus === 'expired' ? 'warn' : ''}`}
                            >
                              {server.oauthStatus === 'signed_in'
                                ? i18nT('desktop.settingsCapabilities.signedIn')
                                : server.oauthStatus === 'pending' || oauthServerId() === server.id
                                  ? i18nT('desktop.settingsCapabilities.waitingSignIn')
                                  : server.oauthStatus === 'expired'
                                    ? i18nT('desktop.settingsCapabilities.expired')
                                    : i18nT('desktop.settingsCapabilities.signInNeeded')}
                            </span>
                          </Show>
                        </div>
                        <Status value={server.enabled ? server.status : t('paused')} />
                      </div>
                      <p class="muted app-server-target">
                        {server.transport === 'http' ? server.url : server.command}
                        <Show when={server.tools.length > 0}>
                          {' · '}
                          {enabledToolCount() < server.tools.length
                            ? i18nT('desktop.settingsCapabilities.tools', { p0: enabledToolCount(), count: server.tools.length })
                            : i18nT('desktop.settingsCapabilities.tools2', { count: server.tools.length })}
                        </Show>
                      </p>
                      <div class="live-actions row-secondary">
                        <RemoteLockBox inline>
                          <Show when={server.transport === 'http' && server.authKind === 'oauth'}>
                            <Show
                              when={server.oauthStatus === 'signed_in'}
                              fallback={
                                <Action
                                  primary
                                  disabled={oauthServerId() === server.id}
                                  onClick={() => void startServerOAuth(server)}
                                >
                                  {oauthServerId() === server.id
                                    ? i18nT('desktop.settingsCapabilities.signingIn')
                                    : i18nT('desktop.settingsCapabilities.signIn')}
                                </Action>
                              }
                            >
                              <CommandButton
                                action="tools.oauthSignOut"
                                label={i18nT('desktop.settingsCapabilities.signOut')}
                                input={() => ({ serverId: server.id, expectedVersion: server.version })}
                              />
                            </Show>
                          </Show>
                          <Action onClick={() => setEditor(server)}>{t('edit')}</Action>
                          <Action
                            disabled={!server.enabled || testingServerId() === server.id}
                            onClick={() => void runTestConnection(server)}
                          >
                            {testingServerId() === server.id
                              ? i18nT('desktop.settingsCapabilities.working')
                              : i18nT('desktop.settingsCapabilities.testConnection')}
                          </Action>
                        </RemoteLockBox>
                        <CommandButton
                          action="tools.setEnabled"
                          label={server.enabled ? i18nT('desktop.bots.pause') : i18nT('common.action.enable')}
                          input={() => ({ id: server.id, expectedVersion: server.version, enabled: !server.enabled })}
                        />
                        <RemoteLockBox inline>
                          <CommandButton
                            action="tools.delete"
                            label={i18nT('common.action.remove')}
                            confirm={i18nT('desktop.settingsCapabilities.removeThisAppConnection')}
                            input={() => ({ id: server.id, expectedVersion: server.version })}
                          />
                        </RemoteLockBox>
                      </div>
                      <ErrorNotice error={testErrors()[server.id] ?? toolError()} showCode={false} />
                      <Show when={server.tools.length}>
                        <details class="live-disclosure app-tools-disclosure">
                          <summary>
                            {i18nT('desktop.settingsCapabilities.availableTools', { p0: enabledToolCount(), count: server.tools.length })}
                          </summary>
                          <div class="app-tools-mode-row">
                            <span class="muted">{i18nT('desktop.settingsCapabilities.toolDiscovery')}</span>
                            <select
                              class="setting-select app-tools-mode-select"
                              aria-label={i18nT('desktop.settingsCapabilities.toolDiscoveryMode')}
                              value={discoveryMode()}
                              disabled={toolBusyKey() === `${server.id}:mode`}
                              onChange={(e) =>
                                void setProgressiveMode(server, e.currentTarget.value as 'auto' | 'always' | 'never')
                              }
                            >
                              <option value="auto">{i18nT('desktop.settingsCapabilities.auto12Tools')}</option>
                              <option value="always">{i18nT('desktop.settingsCapabilities.alwaysProgressive')}</option>
                              <option value="never">{i18nT('desktop.settingsCapabilities.alwaysDirect')}</option>
                            </select>
                          </div>
                          <div class="app-tools-mode-row">
                            <span class="muted">{i18nT('desktop.settingsCapabilities.autoAllowReadOnlyTools')}</span>
                            <SwitchControl
                              label={i18nT('desktop.settingsCapabilities.autoAllowReadOnlyTools')}
                              checked={server.trustReadOnlyHint === true}
                              disabled={toolBusyKey() === `${server.id}:readonly`}
                              onChange={(checked) => void toggleTrustReadOnly(server, checked)}
                            />
                          </div>
                          <ul class="live-rows">
                            <For each={server.tools}>
                              {(tool) => {
                                const enabled = () => !disabledSet().has(tool.name);
                                const annotations = () => tool.annotations;
                                const isDestructive = () => annotations()?.destructiveHint === true;
                                const isReadOnly = () => annotations()?.readOnlyHint === true && !isDestructive();
                                const isExternal = () => annotations()?.openWorldHint === true;
                                return (
                                  <li class={`live-row app-tool-item ${enabled() ? '' : 'app-tool-disabled'}`}>
                                    <div class="app-tool-item-main">
                                      <div class="app-tool-item-head">
                                        <span class="app-tool-name">{tool.name}</span>
                                        <Show when={isDestructive()}>
                                          <span class="status-chip danger">{i18nT('desktop.settingsCapabilities.destructive')}</span>
                                        </Show>
                                        <Show when={isReadOnly()}>
                                          <span class="status-chip passed">{i18nT('common.state.readOnly')}</span>
                                        </Show>
                                        <Show when={isExternal()}>
                                          <span class="status-chip warn">{i18nT('desktop.settingsCapabilities.external')}</span>
                                        </Show>
                                      </div>
                                      <Show when={tool.description}>
                                        <p class="muted">{tool.description}</p>
                                      </Show>
                                    </div>
                                    <SwitchControl
                                      label={tool.name}
                                      checked={enabled()}
                                      disabled={toolBusyKey() === `${server.id}:${tool.name}`}
                                      onChange={(checked) => void toggleServerTool(server, tool.name, checked)}
                                    />
                                  </li>
                                );
                              }}
                            </For>
                          </ul>
                        </details>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </div>
      </Show>

      <Show when={tab() === 'local'}>
        <LocalCapabilitiesSettings />
      </Show>

      <Show when={editor()} keyed>
        {(server) => (
          <McpEditorModal
            server={server === 'new' ? undefined : server}
            onClose={() => {
              setEditor(undefined);
              servers.refresh();
              catalog.refresh();
            }}
          />
        )}
      </Show>

      <Show when={connectingEntry()} keyed>
        {(entry) => (
          <AppCatalogConnectModal
            entry={entry}
            runtimes={catalog.data()?.runtimes ?? { npx: null, uvx: null, node: null }}
            onConnected={() => {
              servers.refresh();
              catalog.refresh();
              setTab('connected');
            }}
            onClose={() => setConnectingEntry(undefined)}
          />
        )}
      </Show>

      <Show when={registryOpen()}>
        <McpRegistryModal
          onInstalled={() => {
            servers.refresh();
            catalog.refresh();
            setTab('connected');
          }}
          onClose={() => setRegistryOpen(false)}
        />
      </Show>
    </>
  );
}

interface RegistryMcpItem {
  id: string;
  name: string;
  description: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  version?: string;
  verified?: boolean;
}

function McpRegistryModal(props: { onInstalled: () => void; onClose: () => void }) {
  const { i18nT } = usePreferences();
  const [search, setSearch] = createSignal('');
  const [busyId, setBusyId] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  const results = createHostQuery<{ source: 'online' | 'fallback'; entries: RegistryMcpItem[] }>(
    'registry.searchMcp',
    () => ({ query: search().trim(), limit: 20 }),
    false,
  );

  async function installEntry(entry: RegistryMcpItem) {
    setBusyId(entry.id);
    setError(undefined);
    try {
      await invoke('tools.save', {
        name: entry.name,
        transport: entry.transport,
        ...(entry.transport === 'http' ? { url: entry.url } : { command: entry.command, args: entry.args ?? [] }),
      });
      props.onInstalled();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId('');
    }
  }

  return (
    <Modal title={i18nT('desktop.settingsCapabilities.mcpRegistry')} class="modal-wide" onClose={props.onClose}>
      <div class="live-stack">
        <div class="registry-search-bar">
          <label class="search-field compact-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={i18nT('desktop.settingsCapabilities.searchMcpServers')}
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <Show when={results.data()?.source === 'fallback'}>
            <span class="status-chip">{i18nT('desktop.settingsCapabilities.curatedOfflineCatalog')}</span>
          </Show>
        </div>
        <Loading active={results.loading()} />
        <ErrorNotice error={results.error() ?? error()} onRetry={results.refresh} />
        <ul class="live-rows">
          <For each={results.data()?.entries ?? []}>
            {(entry) => (
              <li class="live-row registry-row">
                <div class="registry-copy">
                  <div class="apps-catalog-title">
                    <strong>{entry.name}</strong>
                    <span class="status-chip">{entry.transport === 'http' ? 'HTTP' : (entry.command ?? 'stdio')}</span>
                    <Show when={entry.version}>
                      <span class="status-chip">v{entry.version}</span>
                    </Show>
                    <Show when={entry.verified}>
                      <span class="status-chip passed">{i18nT('desktop.settingsCapabilities.verified')}</span>
                    </Show>
                  </div>
                  <Show when={entry.id !== entry.name}>
                    <small class="muted">{entry.id}</small>
                  </Show>
                  <p class="muted">{entry.description || entry.id}</p>
                </div>
                <div class="local-server-action">
                  <Action primary disabled={busyId() === entry.id} onClick={() => void installEntry(entry)}>
                    {busyId() === entry.id ? i18nT('desktop.settingsCapabilities.installing') : i18nT('desktop.settingsCapabilities.install')}
                  </Action>
                </div>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Modal>
  );
}
