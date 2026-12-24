import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { AppCatalogCategory } from '../../../shared/app-catalog';
import type { McpInstallRefusalReason } from '../../../shared/mcp-install-link';
import { setPendingMcpInstall, usePendingMcpInstall } from '../../app/deep-link-intake';
import { createHostQuery, HostFailure, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { translateForShared } from '@tidehand/i18n/shared';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, SwitchControl } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { AppCatalogConnectModal } from './AppCatalogConnectModal';
import { HostProjectExtensionsSettings } from './HostProjectExtensionsSettings';
import { LocalCapabilitiesSettings } from './LocalCapabilitiesSettings';
import { useActiveSettingsTarget } from './search/anchor';
import { McpEditorModal, type McpEditorPreset } from './McpEditorModal';
import { McpExportModal, McpImportModal } from './McpImportExportModal';
import type {
  AppCatalogResponse,
  AppCatalogViewEntry,
  McpImportPreviewItem,
  McpServer,
  RegistryInputFieldHint,
} from './capability-types';

type AppsTab = 'catalog' | 'connected' | 'local' | 'extensions';
type CategoryFilter = 'all' | AppCatalogCategory;

function transportChip(server: McpServer, t: DesktopTranslate): string {
  if (server.transport === 'stdio') return t('desktop.settingsCapabilities.localStdio');
  if (server.authKind === 'oauth') return t('desktop.settingsCapabilities.httpOauth');
  if (server.authKind === 'headers') return t('desktop.settingsCapabilities.httpKey');
  return 'HTTP';
}

function statusDotClass(server: McpServer): string {
  if (!server.enabled) return 'status-dot paused';
  if (server.status === 'ready') return 'status-dot active';
  if (server.status === 'configured') return 'status-dot';
  return 'status-dot warn';
}

export function McpSettings(props: { initialTab?: AppsTab } = {}) {
  const { t } = usePreferences();
  const { t: ti } = useI18n();
  const remote = useRemoteContext();
  const servers = createHostQuery<McpServer[]>('tools.list', () => ({}), true);
  const catalog = createHostQuery<AppCatalogResponse>('apps.catalog', () => (remote.isRemote() ? undefined : {}), true);
  const localCliConfigs = createHostQuery<{ sourcesScanned: string[]; entries: McpImportPreviewItem[] }>(
    'tools.discoverLocalConfigs',
    () => (remote.isRemote() ? undefined : {}),
    true,
  );
  const [tab, setTab] = createSignal<AppsTab>(props.initialTab ?? (remote.isRemote() ? 'connected' : 'catalog'));
  const activeSettingsTarget = useActiveSettingsTarget();
  createEffect(
    () => ({
      initialTab: props.initialTab,
      target: activeSettingsTarget(),
    }),
    ({ initialTab, target }) => {
      if (target?.target.placeId === 'mcp') {
        if (target.target.subTab === 'extensions' || target.target.anchorId === 'mcp.projectExtensions') {
          setTab('extensions');
          return;
        }
        if (target.target.subTab === 'local') {
          setTab('local');
          return;
        }
        if (target.target.subTab === 'connected') {
          setTab('connected');
          return;
        }
      }
      if (initialTab) setTab(initialTab);
    },
  );
  createEffect(
    () => remote.isRemote(),
    (isRemote) => {
      if (isRemote && tab() !== 'connected') {
        setTab('connected');
      }
    },
  );
  const [category, setCategory] = createSignal<CategoryFilter>('all');
  const [query, setQuery] = createSignal('');
  const [editor, setEditor] = createSignal<McpServer | 'new' | { preset: McpEditorPreset }>();
  const [refusedInstallLink, setRefusedInstallLink] = createSignal<{
    reason: McpInstallRefusalReason;
    name: string | null;
  }>();
  const pendingInstallSignal = usePendingMcpInstall();
  const remoteBlockedInstall = createMemo(() => {
    const pending = pendingInstallSignal();
    return remote.isRemote() && pending?.status === 'ready' ? pending.server : undefined;
  });
  createEffect(
    () => ({ pending: pendingInstallSignal(), isRemote: remote.isRemote() }),
    ({ pending, isRemote }) => {
      if (!pending) return;
      if (pending.status === 'refused') {
        setPendingMcpInstall(undefined);
        setRefusedInstallLink({ reason: pending.reason, name: pending.name });
        return;
      }
      setRefusedInstallLink(undefined);
      if (isRemote) return;
      setPendingMcpInstall(undefined);
      setTab('connected');
      setEditor({
        preset: {
          name: pending.server.name,
          transport: 'http',
          url: pending.server.url,
          authKind: 'oauth',
          fromUntrustedLink: true,
        },
      });
    },
  );
  const initialOpenLocalImport = !remote.isRemote() && /[?&]open=import-local(?:&|$)/.test(window.location.hash);
  if (initialOpenLocalImport) {
    try {
      window.history.replaceState(null, '', '#/settings/mcp');
    } catch {
      /* ignore */
    }
  }
  const [importModalMode, setImportModalMode] = createSignal<'json' | 'local' | undefined>(
    initialOpenLocalImport ? 'local' : undefined,
  );
  const [exportOpen, setExportOpen] = createSignal(false);
  const [registryOpen, setRegistryOpen] = createSignal(false);
  const [retrustingServerId, setRetrustingServerId] = createSignal('');

  const importableLocalCliCount = createMemo(
    () => (localCliConfigs.data()?.entries ?? []).filter((item) => item.valid && !item.duplicateOf).length,
  );

  async function retrustServerBinary(server: McpServer) {
    if (retrustingServerId()) return;
    setRetrustingServerId(server.id);
    setTestErrors((prev) => {
      const next = { ...prev };
      delete next[server.id];
      return next;
    });
    try {
      await invoke('tools.retrustCommand', { serverId: server.id, expectedVersion: server.version });
      servers.refresh();
      catalog.refresh();
    } catch (err) {
      setTestErrors((prev) => ({ ...prev, [server.id]: err }));
    } finally {
      setRetrustingServerId('');
    }
  }
  const [connectingEntry, setConnectingEntry] = createSignal<AppCatalogViewEntry>();
  const [oauthServerId, setOauthServerId] = createSignal('');
  const [oauthAuthorizeUrl, setOauthAuthorizeUrl] = createSignal('');
  const [oauthCopiedId, setOauthCopiedId] = createSignal('');
  const [oauthErrors, setOauthErrors] = createSignal<Record<string, unknown>>({});
  const [toolBusyKey, setToolBusyKey] = createSignal('');
  const [toolErrors, setToolErrors] = createSignal<Record<string, unknown>>({});

  function clearServerToolError(serverId: string) {
    setToolErrors((prev) => {
      if (!(serverId in prev)) return prev;
      const next = { ...prev };
      delete next[serverId];
      return next;
    });
  }

  function clearServerOAuthError(serverId: string) {
    setOauthErrors((prev) => {
      if (!(serverId in prev)) return prev;
      const next = { ...prev };
      delete next[serverId];
      return next;
    });
  }

  async function toggleServerTool(server: McpServer, toolName: string, enabled: boolean) {
    const key = `${server.id}:${toolName}`;
    clearServerToolError(server.id);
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
      setToolErrors((prev) => ({ ...prev, [server.id]: err }));
    } finally {
      setToolBusyKey('');
    }
  }

  async function toggleTrustReadOnly(server: McpServer, trusted: boolean) {
    const key = `${server.id}:readonly`;
    if (toolBusyKey()) return;
    setToolBusyKey(key);
    clearServerToolError(server.id);
    try {
      await invoke('tools.setTrustReadOnlyHint', {
        serverId: server.id,
        expectedVersion: server.version,
        trustReadOnlyHint: trusted,
      });
      servers.refresh();
    } catch (err) {
      setToolErrors((prev) => ({ ...prev, [server.id]: err }));
    } finally {
      setToolBusyKey('');
    }
  }

  async function setProgressiveMode(server: McpServer, mode: 'auto' | 'always' | 'never') {
    const key = `${server.id}:mode`;
    clearServerToolError(server.id);
    setToolBusyKey(key);
    try {
      await invoke('tools.setProgressiveDiscovery', {
        serverId: server.id,
        expectedVersion: server.version,
        mode,
      });
      servers.refresh();
    } catch (err) {
      setToolErrors((prev) => ({ ...prev, [server.id]: err }));
    } finally {
      setToolBusyKey('');
    }
  }

  const [testingServerId, setTestingServerId] = createSignal('');
  const [togglingServerIds, setTogglingServerIds] = createSignal<ReadonlySet<string>>(new Set());
  const [serverMenu, setServerMenu] = createSignal<{ server: McpServer; anchorEl: HTMLElement }>();
  const [deleteServerTarget, setDeleteServerTarget] = createSignal<McpServer>();
  const [testErrors, setTestErrors] = createSignal<Record<string, unknown>>({});

  async function toggleServerEnabled(server: McpServer, enabled: boolean) {
    if (togglingServerIds().has(server.id)) return;
    setTogglingServerIds((prev) => new Set(prev).add(server.id));
    clearServerToolError(server.id);
    try {
      await invoke('tools.setEnabled', {
        id: server.id,
        expectedVersion: server.version,
        enabled,
        confirmedHighRisk: true,
      });
      servers.refresh();
    } catch (err) {
      setToolErrors((prev) => ({ ...prev, [server.id]: err }));
    } finally {
      setTogglingServerIds((prev) => {
        const next = new Set(prev);
        next.delete(server.id);
        return next;
      });
    }
  }

  async function signOutServerOAuth(server: McpServer) {
    clearServerOAuthError(server.id);
    try {
      await invoke('tools.oauthSignOut', { serverId: server.id, expectedVersion: server.version });
      servers.refresh();
      catalog.refresh();
    } catch (err) {
      setOauthErrors((prev) => ({ ...prev, [server.id]: err }));
    }
  }
  let oauthPoll: ReturnType<typeof setInterval> | undefined;
  let oauthTimeout: ReturnType<typeof setTimeout> | undefined;
  let oauthFocusHandler: (() => void) | undefined;
  let checkingServerOAuth = false;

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
    if (oauthTimeout) {
      clearTimeout(oauthTimeout);
      oauthTimeout = undefined;
    }
    if (oauthFocusHandler) {
      window.removeEventListener('focus', oauthFocusHandler);
      oauthFocusHandler = undefined;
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

  async function checkServerOAuthStatus(serverId: string) {
    if (checkingServerOAuth) return;
    checkingServerOAuth = true;
    try {
      const status = await invoke<{ oauthStatus: string; oauthLastError?: string }>('tools.oauthStatus', {
        serverId,
      });
      if (status.oauthStatus === 'signed_in') {
        stopOAuthPoll();
        setOauthServerId('');
        setOauthAuthorizeUrl('');
        clearServerOAuthError(serverId);
        const latest = (await invoke<McpServer[]>('tools.list')).find((item) => item.id === serverId);
        if (latest) {
          try {
            await invoke('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version });
            setTestErrors((prev) => {
              const next = { ...prev };
              delete next[serverId];
              return next;
            });
          } catch (err) {
            setTestErrors((prev) => ({ ...prev, [serverId]: err }));
          }
        }
        servers.refresh();
        catalog.refresh();
      } else if (status.oauthStatus === 'error') {
        stopOAuthPoll();
        setOauthServerId('');
        setOauthAuthorizeUrl('');
        setOauthErrors((prev) => ({
          ...prev,
          [serverId]: new HostFailure(status.oauthLastError ?? 'MCP_OAUTH_TOKEN_FAILED'),
        }));
        servers.refresh();
      }
    } catch {
      // Keep polling while flow is active.
    } finally {
      checkingServerOAuth = false;
    }
  }

  async function cancelServerOAuth(serverId: string, timeoutCode?: string) {
    stopOAuthPoll();
    setOauthServerId('');
    setOauthAuthorizeUrl('');
    await invoke('tools.oauthCancel', { serverId }).catch(() => {});
    if (timeoutCode) {
      setOauthErrors((prev) => ({ ...prev, [serverId]: new HostFailure(timeoutCode) }));
    }
    servers.refresh();
  }

  async function startServerOAuth(server: McpServer) {
    clearServerOAuthError(server.id);
    setOauthServerId(server.id);
    setOauthAuthorizeUrl('');
    try {
      const flow = await invoke<{ authorizeUrl: string }>('tools.oauthStart', {
        serverId: server.id,
        expectedVersion: server.version,
      });
      setOauthAuthorizeUrl(flow.authorizeUrl);
      await invoke('links.open', { url: flow.authorizeUrl });
      stopOAuthPoll();
      oauthFocusHandler = () => {
        void checkServerOAuthStatus(server.id);
      };
      window.addEventListener('focus', oauthFocusHandler);
      oauthPoll = setInterval(() => {
        void checkServerOAuthStatus(server.id);
      }, 1200);
      oauthTimeout = setTimeout(() => {
        void cancelServerOAuth(server.id, 'MCP_OAUTH_TIMEOUT');
      }, 10 * 60_000);
    } catch (error) {
      setOauthServerId('');
      setOauthAuthorizeUrl('');
      setOauthErrors((prev) => ({ ...prev, [server.id]: error }));
    }
  }

  const categories: { value: CategoryFilter; label: () => string }[] = [
    { value: 'all', label: () => t('desktop.base.all') },
    { value: 'productivity', label: () => t('desktop.settingsCapabilities.productivity') },
    { value: 'development', label: () => t('desktop.settingsCapabilities.development') },
    { value: 'macos', label: () => 'macOS' },
    { value: 'knowledge', label: () => t('desktop.settingsCapabilities.knowledge') },
  ];

  return (
    <>
      <div class="model-settings-header" data-setting-target="mcp.root">
        <div class="model-settings-top">
          <h2>{t('desktop.base.mcp')}</h2>
          <RemoteLockBox inline class="live-actions model-settings-actions">
            <Action onClick={() => setImportModalMode('json')}>{t('desktop.settingsCapabilities.importJson')}</Action>
            <Show when={(servers.data()?.length ?? 0) > 0}>
              <Action onClick={() => setExportOpen(true)}>{t('desktop.settingsCapabilities.exportJson')}</Action>
            </Show>
            <Action icon="globe" onClick={() => setRegistryOpen(true)}>
              {t('desktop.settingsCapabilities.registry')}
            </Action>
            <Action primary icon="plus" onClick={() => setEditor('new')}>
              {t('desktop.settingsCapabilities.addCustomMcp')}
            </Action>
          </RemoteLockBox>
        </div>
        <div class="model-settings-tabs" role="tablist" aria-label={t('desktop.base.mcp')}>
          <button
            type="button"
            role="tab"
            class="apps-tab-btn"
            aria-selected={tab() === 'catalog' ? 'true' : 'false'}
            onClick={() => setTab('catalog')}
          >
            {t('desktop.settingsCapabilities.catalog')}
          </button>
          <button
            type="button"
            role="tab"
            class="apps-tab-btn"
            aria-selected={tab() === 'connected' ? 'true' : 'false'}
            onClick={() => setTab('connected')}
          >
            <span>{t('desktop.settingsCapabilities.connected')}</span>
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
            {t('desktop.settingsCapabilities.local')}
          </button>
          <Show when={!remote.isRemote()}>
            <button
              type="button"
              role="tab"
              class="apps-tab-btn"
              aria-selected={tab() === 'extensions' ? 'true' : 'false'}
              onClick={() => setTab('extensions')}
            >
              {t('desktop.settingsCapabilities.extensionsTab')}
            </button>
          </Show>
        </div>
      </div>

      <Show when={remoteBlockedInstall()}>
        {(server) => (
          <div
            class="mcp-discovery-banner mcp-install-remote-banner"
            role="status"
            data-testid="mcp-install-remote-notice"
          >
            <div>
              <strong>{t('desktop.settingsCapabilities.mcpInstallRemoteTitle')}</strong>
              <p class="muted">{t('desktop.settingsCapabilities.mcpInstallRemoteBody', { name: server().name })}</p>
            </div>
            <div class="live-actions">
              <Action primary onClick={() => void remote.switchToLocal()}>
                {t('desktop.settingsRemote.switchToThisMac')}
              </Action>
              <Action onClick={() => setPendingMcpInstall(undefined)}>{t('desktop.base.close')}</Action>
            </div>
          </div>
        )}
      </Show>

      <Show when={refusedInstallLink()}>
        {(refusal) => {
          const reasonKey = () => {
            switch (refusal().reason) {
              case 'stdio':
                return 'desktop.settingsCapabilities.mcpInstallRefusedStdio';
              case 'credentials':
                return 'desktop.settingsCapabilities.mcpInstallRefusedCredentials';
              case 'transport':
                return 'desktop.settingsCapabilities.mcpInstallRefusedTransport';
              case 'url':
                return 'desktop.settingsCapabilities.mcpInstallRefusedUrl';
              case 'name':
                return 'desktop.settingsCapabilities.mcpInstallRefusedName';
              default:
                return 'desktop.settingsCapabilities.mcpInstallRefusedConfig';
            }
          };
          return (
            <div class="mcp-discovery-banner mcp-install-refused-banner" role="alert" data-testid="mcp-install-refused">
              <div>
                <strong>
                  {refusal().name
                    ? t('desktop.settingsCapabilities.mcpInstallRefusedTitleNamed', { name: refusal().name! })
                    : t('desktop.settingsCapabilities.mcpInstallRefusedTitle')}
                </strong>
                <p class="muted">{t(reasonKey())}</p>
              </div>
              <Action onClick={() => setRefusedInstallLink(undefined)}>{t('desktop.base.close')}</Action>
            </div>
          );
        }}
      </Show>

      <Show when={tab() === 'catalog'}>
        <RemoteLockBox class="apps-catalog-panel">
          <Show when={importableLocalCliCount() > 0}>
            <div class="mcp-discovery-banner">
              <p>{t('desktop.settingsCapabilities.localCliDetected', { count: importableLocalCliCount() })}</p>
              <Action onClick={() => setImportModalMode('local')}>
                {t('desktop.settingsCapabilities.reviewAndImport')}
              </Action>
            </div>
          </Show>
          <div class="catalogue-toolbar">
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                value={query()}
                placeholder={t('desktop.settingsCapabilities.searchApps')}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <div class="route-day-pills" role="group" aria-label={t('desktop.settingsCapabilities.category')}>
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
                <Empty icon="plug" compact label={t('desktop.base.noMatches')} />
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
                      ? t('desktop.settingsCapabilities.localMac')
                      : entry.authKind === 'oauth'
                        ? 'OAuth'
                        : entry.authKind === 'headers'
                          ? t('desktop.settingsCapabilities.apiKey2')
                          : t('desktop.settingsCapabilities.open');
                  return (
                    <li class="apps-catalog-row">
                      <div class="apps-catalog-main">
                        <div class="apps-catalog-title">
                          <strong>{title()}</strong>
                          <span class="status-chip">{authLabel()}</span>
                          <Show when={connectedCount() > 0}>
                            <span class="status-chip passed">
                              {connectedCount() === 1
                                ? t('desktop.settingsCapabilities.connected')
                                : t('desktop.settingsCapabilities.accounts', { p0: connectedCount() })}
                            </span>
                          </Show>
                        </div>
                        <p class="muted">{tagline()}</p>
                      </div>
                      <div class="apps-catalog-actions">
                        <Action onClick={() => setConnectingEntry(entry)}>
                          {connectedCount() > 0 && entry.multiAccount
                            ? t('desktop.settingsCapabilities.addAccount')
                            : connectedCount() > 0
                              ? t('desktop.settingsCapabilities.reconnect')
                              : t('desktop.nav.connect')}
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
          <Show when={!remote.isRemote() && importableLocalCliCount() > 0}>
            <div class="mcp-discovery-banner">
              <p>{t('desktop.settingsCapabilities.localCliDetected', { count: importableLocalCliCount() })}</p>
              <Action onClick={() => setImportModalMode('local')}>
                {t('desktop.settingsCapabilities.reviewAndImport')}
              </Action>
            </div>
          </Show>
          <Loading active={servers.loading()} />
          <ErrorNotice error={servers.error()} onRetry={servers.refresh} />
          <Show
            when={servers.data()?.length}
            fallback={
              <Show when={!servers.loading()}>
                <Empty icon="plug" compact label={t('desktop.base.noServers')} />
              </Show>
            }
          >
            <ul class="live-rows cap-compact-list">
              <For each={servers.data()}>
                {(server) => {
                  const disabledSet = () => new Set(server.disabledTools ?? []);
                  const enabledToolCount = () => server.tools.filter((tool) => !disabledSet().has(tool.name)).length;
                  const discoveryMode = () => server.progressiveDiscovery ?? 'auto';
                  const needsOAuthSignIn = () =>
                    server.transport === 'http' && server.authKind === 'oauth' && server.oauthStatus !== 'signed_in';
                  const menuOpen = () => serverMenu()?.server.id === server.id;
                  return (
                    <li class={['live-row', 'app-server-row', 'cap-compact-row', { 'is-paused': !server.enabled }]}>
                      <div class="cap-row-header">
                        <div class="cap-row-main">
                          <div class="cap-row-title-line">
                            <span class={statusDotClass(server)} />
                            <strong>{server.name}</strong>
                            <span class="status-chip">{transportChip(server, t)}</span>
                            <Show when={server.authKind === 'oauth'}>
                              <span
                                class={`status-chip ${server.oauthStatus === 'signed_in' ? 'passed' : server.oauthStatus === 'expired' ? 'warn' : ''}`}
                              >
                                {server.oauthStatus === 'signed_in'
                                  ? t('desktop.settingsCapabilities.signedIn')
                                  : server.oauthStatus === 'pending' || oauthServerId() === server.id
                                    ? t('desktop.settingsCapabilities.waitingSignIn')
                                    : server.oauthStatus === 'expired'
                                      ? t('desktop.settingsCapabilities.expired')
                                      : t('desktop.settingsCapabilities.signInNeeded')}
                              </span>
                            </Show>
                            <Show when={(server.optedOutCount ?? 0) > 0}>
                              <span class="status-chip warn">
                                {t('desktop.settingsCapabilities.optedOutCount', { count: server.optedOutCount! })}
                              </span>
                            </Show>
                          </div>
                          <p class="muted app-server-target cap-row-desc">
                            {server.transport === 'http' ? server.url : server.command}
                            <Show when={server.tools.length > 0}>
                              {' · '}
                              {enabledToolCount() < server.tools.length
                                ? t('desktop.settingsCapabilities.tools', {
                                    p0: enabledToolCount(),
                                    count: server.tools.length,
                                  })
                                : t('desktop.settingsCapabilities.tools2', { count: server.tools.length })}
                            </Show>
                          </p>
                        </div>
                        <div class="cap-row-controls">
                          <Show
                            when={
                              !remote.isRemote() &&
                              server.transport === 'stdio' &&
                              server.status === 'MCP_COMMAND_CHANGED'
                            }
                          >
                            <Action
                              primary
                              disabled={retrustingServerId() === server.id}
                              onClick={() => void retrustServerBinary(server)}
                            >
                              {retrustingServerId() === server.id
                                ? t('desktop.settingsCapabilities.working')
                                : t('desktop.settingsCapabilities.retrustBinary')}
                            </Action>
                          </Show>
                          <Show when={!remote.isRemote() && needsOAuthSignIn()}>
                            <Show
                              when={oauthServerId() === server.id}
                              fallback={
                                <Action primary onClick={() => void startServerOAuth(server)}>
                                  {t('desktop.settingsCapabilities.signIn')}
                                </Action>
                              }
                            >
                              <Show when={oauthAuthorizeUrl()}>
                                <Action
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(oauthAuthorizeUrl()).catch(() => {});
                                    setOauthCopiedId(server.id);
                                    setTimeout(() => {
                                      if (oauthCopiedId() === server.id) setOauthCopiedId('');
                                    }, 1500);
                                  }}
                                >
                                  {oauthCopiedId() === server.id
                                    ? t('common.action.copied')
                                    : t('desktop.settingsCapabilities.copySignInLink')}
                                </Action>
                              </Show>
                              <Action onClick={() => void cancelServerOAuth(server.id)}>
                                {t('common.action.cancel')}
                              </Action>
                            </Show>
                          </Show>
                          <Status value={server.enabled ? server.status : t('desktop.base.paused')} />
                          <SwitchControl
                            label={server.name}
                            checked={server.enabled}
                            disabled={togglingServerIds().has(server.id)}
                            onChange={(checked) => void toggleServerEnabled(server, checked)}
                          />
                          <Show when={!remote.isRemote()}>
                            <button
                              type="button"
                              class="mini-icon-btn"
                              title={t('desktop.settingsCapabilities.testConnection')}
                              aria-label={t('desktop.settingsCapabilities.testConnection')}
                              disabled={testingServerId() === server.id}
                              onClick={() => void runTestConnection(server)}
                            >
                              <Icon name="refresh" size="sm" />
                            </button>
                            <button
                              type="button"
                              class="mini-icon-btn cap-more-btn"
                              aria-haspopup="menu"
                              aria-expanded={menuOpen() ? 'true' : 'false'}
                              aria-label={t('common.action.moreActions')}
                              title={t('common.action.moreActions')}
                              onClick={(event) => {
                                const target = event.currentTarget;
                                setServerMenu((prev) =>
                                  prev?.server.id === server.id ? undefined : { server, anchorEl: target },
                                );
                              }}
                            >
                              <Icon name="more" size="sm" />
                            </button>
                          </Show>
                        </div>
                      </div>
                      <ErrorNotice
                        error={testErrors()[server.id] ?? oauthErrors()[server.id] ?? toolErrors()[server.id]}
                        showCode={false}
                      />
                      <Show when={server.lastErrorDetail && server.status !== 'ready'}>
                        <details class="live-disclosure mcp-diagnostic-detail">
                          <summary>{t('desktop.settingsCapabilities.diagnosticDetail')}</summary>
                          <pre class="mcp-diagnostic-pre">{server.lastErrorDetail}</pre>
                        </details>
                      </Show>
                      <Show when={server.tools.length}>
                        <details class="live-disclosure app-tools-disclosure">
                          <summary>
                            {t('desktop.settingsCapabilities.availableTools', {
                              p0: enabledToolCount(),
                              count: server.tools.length,
                            })}
                          </summary>
                          <div class="app-tools-mode-row">
                            <span class="muted">{t('desktop.settingsCapabilities.toolDiscovery')}</span>
                            <SelectMenu
                              variant="compact"
                              align="end"
                              class="setting-select app-tools-mode-select"
                              ariaLabel={t('desktop.settingsCapabilities.toolDiscoveryMode')}
                              value={discoveryMode()}
                              disabled={toolBusyKey() === `${server.id}:mode`}
                              options={[
                                { value: 'auto', label: t('desktop.settingsCapabilities.auto12Tools') },
                                { value: 'always', label: t('desktop.settingsCapabilities.alwaysProgressive') },
                                { value: 'never', label: t('desktop.settingsCapabilities.alwaysDirect') },
                              ]}
                              onChange={(next) => void setProgressiveMode(server, next as 'auto' | 'always' | 'never')}
                            />
                          </div>
                          <div class="app-tools-mode-row">
                            <span class="muted">{t('desktop.settingsCapabilities.autoAllowReadOnlyTools')}</span>
                            <SwitchControl
                              label={t('desktop.settingsCapabilities.autoAllowReadOnlyTools')}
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
                                          <span class="status-chip danger">
                                            {t('desktop.settingsCapabilities.destructive')}
                                          </span>
                                        </Show>
                                        <Show when={isReadOnly()}>
                                          <span class="status-chip passed">{t('common.state.readOnly')}</span>
                                        </Show>
                                        <Show when={isExternal()}>
                                          <span class="status-chip warn">
                                            {t('desktop.settingsCapabilities.external')}
                                          </span>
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

      <Show when={tab() === 'extensions'}>
        <HostProjectExtensionsSettings />
      </Show>

      <AnchoredMenuPortal
        open={Boolean(serverMenu())}
        anchorEl={serverMenu()?.anchorEl}
        align="end"
        minWidth={172}
        onClose={() => setServerMenu(undefined)}
      >
        <Show when={serverMenu()?.server}>
          {(server) => (
            <>
              <button
                type="button"
                class="nav-link"
                disabled={remote.isRemote() || testingServerId() === server().id}
                onClick={() => {
                  const target = server();
                  setServerMenu(undefined);
                  void runTestConnection(target);
                }}
              >
                <Icon name="refresh" size="sm" />
                <span>{t('desktop.settingsCapabilities.testConnection')}</span>
              </button>
              <button
                type="button"
                class="nav-link"
                disabled={remote.isRemote()}
                onClick={() => {
                  const target = server();
                  setServerMenu(undefined);
                  setEditor(target);
                }}
              >
                <Icon name="edit" size="sm" />
                <span>{t('desktop.base.edit')}</span>
              </button>
              <Show
                when={
                  !remote.isRemote() &&
                  server().transport === 'http' &&
                  server().authKind === 'oauth' &&
                  server().oauthStatus === 'signed_in'
                }
              >
                <button
                  type="button"
                  class="nav-link"
                  onClick={() => {
                    const target = server();
                    setServerMenu(undefined);
                    void signOutServerOAuth(target);
                  }}
                >
                  <Icon name="close" size="sm" />
                  <span>{t('desktop.settingsCapabilities.signOut')}</span>
                </button>
              </Show>
              <div class="popover-divider" role="separator" />
              <button
                type="button"
                class="nav-link danger"
                disabled={remote.isRemote()}
                onClick={() => {
                  const target = server();
                  setServerMenu(undefined);
                  setDeleteServerTarget(target);
                }}
              >
                <Icon name="trash" size="sm" />
                <span>{t('common.action.remove')}</span>
              </button>
            </>
          )}
        </Show>
      </AnchoredMenuPortal>

      <Show when={deleteServerTarget()} keyed>
        {(server) => (
          <Modal title={t('common.action.remove')} onClose={() => setDeleteServerTarget(undefined)}>
            <div class="live-stack">
              <p>{t('desktop.settingsCapabilities.removeThisAppConnection')}</p>
              <div class="dialog-footer-actions">
                <Action onClick={() => setDeleteServerTarget(undefined)}>{t('desktop.base.cancel')}</Action>
                <CommandButton
                  primary
                  action="tools.delete"
                  label={t('common.action.remove')}
                  input={() => ({ id: server.id, expectedVersion: server.version })}
                  onSuccess={() => {
                    setDeleteServerTarget(undefined);
                    servers.refresh();
                    catalog.refresh();
                  }}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={editor()} keyed>
        {(target) => (
          <McpEditorModal
            server={target === 'new' || 'preset' in target ? undefined : target}
            preset={typeof target === 'object' && 'preset' in target ? target.preset : undefined}
            onClose={() => {
              setEditor(undefined);
              servers.refresh();
              catalog.refresh();
              localCliConfigs.refresh();
            }}
          />
        )}
      </Show>

      <Show when={importModalMode()} keyed>
        {(mode) => (
          <McpImportModal
            initialMode={mode}
            onImported={() => {
              servers.refresh();
              catalog.refresh();
              localCliConfigs.refresh();
              setTab('connected');
            }}
            onClose={() => setImportModalMode(undefined)}
          />
        )}
      </Show>

      <Show when={exportOpen()}>
        <McpExportModal onClose={() => setExportOpen(false)} />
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
          onConfigure={(preset) => {
            setRegistryOpen(false);
            setEditor({ preset });
          }}
          onInstalled={() => {
            servers.refresh();
            catalog.refresh();
            localCliConfigs.refresh();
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
  envVars?: RegistryInputFieldHint[];
  headers?: RegistryInputFieldHint[];
  version?: string;
  verified?: boolean;
}

function McpRegistryModal(props: {
  onConfigure: (preset: McpEditorPreset) => void;
  onInstalled: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [search, setSearch] = createSignal('');
  const [busyId, setBusyId] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  const results = createHostQuery<{ source: 'online' | 'fallback'; entries: RegistryMcpItem[] }>(
    'registry.searchMcp',
    () => ({ query: search().trim(), limit: 20 }),
    false,
  );

  function needsGuidedSetup(entry: RegistryMcpItem): boolean {
    return Boolean(entry.transport === 'http' || entry.envVars?.length || entry.headers?.length);
  }

  async function installEntry(entry: RegistryMcpItem) {
    if (needsGuidedSetup(entry)) {
      props.onConfigure({
        name: entry.name,
        transport: entry.transport,
        url: entry.url,
        authKind: entry.headers?.length ? 'headers' : 'oauth',
        command: entry.command,
        args: entry.args ?? [],
        envHints: entry.envVars,
        headerHints: entry.headers,
      });
      return;
    }
    setBusyId(entry.id);
    setError(undefined);
    try {
      const saved = await invoke<McpServer>('tools.save', {
        name: entry.name,
        transport: entry.transport,
        command: entry.command,
        args: entry.args ?? [],
      });
      await invoke('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version }).catch(() => {});
      props.onInstalled();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId('');
    }
  }

  return (
    <Modal title={t('desktop.settingsCapabilities.mcpRegistry')} class="modal-wide" onClose={props.onClose}>
      <div class="live-stack">
        <div class="registry-search-bar">
          <label class="search-field compact-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('desktop.settingsCapabilities.searchMcpServers')}
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <Show when={results.data()?.source === 'fallback'}>
            <span class="status-chip">{t('desktop.settingsCapabilities.curatedOfflineCatalog')}</span>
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
                      <span class="status-chip passed">{t('desktop.settingsCapabilities.verified')}</span>
                    </Show>
                    <Show when={entry.envVars?.length || entry.headers?.length}>
                      <span class="status-chip">{t('desktop.settingsCapabilities.requiresSetup')}</span>
                    </Show>
                  </div>
                  <Show when={entry.id !== entry.name}>
                    <small class="muted">{entry.id}</small>
                  </Show>
                  <p class="muted">{entry.description || entry.id}</p>
                </div>
                <div class="local-server-action">
                  <Action primary disabled={busyId() === entry.id} onClick={() => void installEntry(entry)}>
                    {busyId() === entry.id
                      ? t('desktop.settingsCapabilities.installing')
                      : needsGuidedSetup(entry)
                        ? t('desktop.settingsCapabilities.configureAndInstall')
                        : t('desktop.settingsCapabilities.install')}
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
