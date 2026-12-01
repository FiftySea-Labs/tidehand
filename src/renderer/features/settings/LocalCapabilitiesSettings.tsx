import { createEffect, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { ErrorNotice, SwitchField } from '../../ui/live';
import type {
  BrowserProfileColor,
  BrowserProfileSummary,
  BrowserSettingsState,
  ComputerUseSettingsState,
  LocalApiScope,
  LocalApiStatusState,
  WebSearchProviderOption,
  WebSearchSettingsState,
} from './capability-types';

const WEB_SEARCH_PROVIDERS = [
  { value: 'auto' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.auto' as const },
  { value: 'tavily' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.tavily' as const },
  { value: 'brave' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.brave' as const },
  { value: 'exa' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.exa' as const },
  { value: 'firecrawl' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.firecrawl' as const },
  { value: 'searxng' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.searxng' as const },
] as const;

const PROFILE_COLORS = [
  { value: 'coral' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.coral' as const },
  { value: 'slate' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.slate' as const },
  { value: 'sage' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.sage' as const },
  { value: 'amber' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.amber' as const },
  { value: 'ink' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.ink' as const },
] as const;

const ALL_SCOPES = [
  { value: 'bots:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.botsRead' as const },
  { value: 'flows:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.flowsRead' as const },
  { value: 'runs:write' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.runsWrite' as const },
] as const;

/**
 * Local Mac capabilities panel rendered under Settings -> Apps -> Local:
 * Web Search override, Built-in Browser & Profiles (F25), Local Agent API v1 (F26),
 * and macOS Computer Use (F27).
 */
export function LocalCapabilitiesSettings() {
  const { t, tr, i18nT } = usePreferences();
  const remote = useRemoteContext();
  const localOnlyParams = () => (remote.isRemote() ? undefined : {});
  const webSearch = createHostQuery<WebSearchSettingsState>('webSearch.settings', localOnlyParams, true);
  const browser = createHostQuery<BrowserSettingsState>('browser.settings', localOnlyParams, true);
  const localApi = createHostQuery<LocalApiStatusState>('localApi.status', localOnlyParams, true);
  const computer = createHostQuery<ComputerUseSettingsState>('computer.settings', localOnlyParams, true);

  const [searchKeyDraft, setSearchKeyDraft] = createSignal('');
  const [searchUrlDraft, setSearchUrlDraft] = createSignal<string | undefined>();
  const [domainsDraft, setDomainsDraft] = createSignal<string | undefined>();
  const [busyKey, setBusyKey] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  const [tokenModalOpen, setTokenModalOpen] = createSignal(false);
  const [profileModalOpen, setProfileModalOpen] = createSignal(false);
  const [cookieImportTarget, setCookieImportTarget] = createSignal<{ profileKey: string; profileName: string }>();
  const [copiedId, setCopiedId] = createSignal('');

  async function runBusy(key: string, fn: () => Promise<unknown>) {
    setError(undefined);
    setBusyKey(key);
    try {
      await fn();
      refreshHostViews();
      webSearch.refresh();
      browser.refresh();
      localApi.refresh();
      computer.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  function copyText(tag: string, value: string) {
    void navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedId(tag);
    setTimeout(() => {
      if (copiedId() === tag) setCopiedId('');
    }, 1500);
  }

  const screenGranted = () => computer.data()?.permissions.screenRecording === 'granted';
  const accessGranted = () => computer.data()?.permissions.accessibility === 'granted';
  const driver = () => computer.data()?.driver;
  const downloadPercent = () => {
    const d = driver();
    if (!d || d.status !== 'downloading' || !d.downloadTotalBytes) return 0;
    return Math.min(100, Math.round(((d.downloadReceivedBytes ?? 0) / d.downloadTotalBytes) * 100));
  };

  const currentSearchProvider = (): WebSearchProviderOption => webSearch.data()?.provider ?? 'auto';
  const browserProfiles = (): BrowserProfileSummary[] => browser.data()?.profiles ?? [];
  const profileKeyOf = (profile: BrowserProfileSummary) => (profile.isDefault ? 'default' : `named:${profile.id}`);

  return (
    <RemoteLockBox class="apps-connected-panel">
      <ErrorNotice error={webSearch.error() ?? browser.error() ?? localApi.error() ?? computer.error() ?? error()} />

      {/* 0. Web Search Engine (optional BYO override; web search is always on by default) */}
      <section class="local-cap-section">
        <div class="settings-rows">
          <div class="setting-row">
            <div class="setting-label">
              <span>{i18nT('desktop.settingsCapabilities.webSearchEngine')}</span>
            </div>
            <div class="setting-inline-control">
              <select
                class="setting-input"
                aria-label={i18nT('desktop.settingsCapabilities.webSearchEngine')}
                value={currentSearchProvider()}
                disabled={busyKey() === 'web-search'}
                onChange={(event) => {
                  const provider = event.currentTarget.value as WebSearchProviderOption;
                  void runBusy('web-search', () => invoke('webSearch.saveSettings', { provider }));
                }}
              >
                <For each={WEB_SEARCH_PROVIDERS}>
                  {(item) => <option value={item.value}>{i18nT(item.labelKey)}</option>}
                </For>
              </select>
            </div>
          </div>

          <Show when={currentSearchProvider() === 'searxng'}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsCapabilities.searxngUrl')}</span>
              </div>
              <div class="setting-inline-control">
                <input
                  class="setting-input"
                  value={searchUrlDraft() ?? webSearch.data()?.baseUrl ?? ''}
                  placeholder="http://127.0.0.1:8080"
                  onInput={(event) => setSearchUrlDraft(event.currentTarget.value)}
                />
                <Action
                  disabled={busyKey() === 'web-search-url'}
                  onClick={() =>
                    void runBusy('web-search-url', async () => {
                      const baseUrl = (searchUrlDraft() ?? webSearch.data()?.baseUrl ?? '').trim();
                      await invoke('webSearch.saveSettings', { provider: 'searxng', baseUrl });
                      setSearchUrlDraft(undefined);
                    })
                  }
                >
                  {t('save')}
                </Action>
              </div>
            </div>
          </Show>

          <Show when={currentSearchProvider() !== 'auto' && currentSearchProvider() !== 'searxng'}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsCapabilities.apiKey')}</span>
              </div>
              <div class="setting-inline-control">
                <input
                  class="setting-input"
                  type="password"
                  value={searchKeyDraft()}
                  placeholder={
                    webSearch.data()?.hasApiKey
                      ? i18nT('desktop.settingsCapabilities.configuredEnterNewKeyTo')
                      : 'sk-...'
                  }
                  onInput={(event) => setSearchKeyDraft(event.currentTarget.value)}
                />
                <Action
                  disabled={busyKey() === 'web-search-key' || !searchKeyDraft().trim()}
                  onClick={() =>
                    void runBusy('web-search-key', async () => {
                      await invoke('webSearch.saveSettings', {
                        provider: currentSearchProvider(),
                        apiKey: searchKeyDraft().trim(),
                      });
                      setSearchKeyDraft('');
                    })
                  }
                >
                  {t('save')}
                </Action>
                <Show when={webSearch.data()?.hasApiKey}>
                  <Action
                    disabled={busyKey() === 'web-search-clear'}
                    onClick={() =>
                      void runBusy('web-search-clear', () => invoke('webSearch.saveSettings', { clearApiKey: true }))
                    }
                  >
                    {i18nT('desktop.flows.clear')}
                  </Action>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </section>

      {/* 1. Built-in Browser & Isolated Profiles (F25) */}
      <section class="local-cap-section">
        <div class="settings-rows">
          <div class="setting-row">
            <SwitchField
              label={i18nT('desktop.settingsCapabilities.builtInBrowser')}
              description={
                browser.data()?.engine === 'electron'
                  ? i18nT('desktop.settingsCapabilities.builtInChromiumIsolatedProfiles')
                  : browser.data()?.detectedBinary
                    ? i18nT('desktop.settingsCapabilities.localChromium', {
                        detectedBinary: browser.data()?.detectedBinary ?? '',
                      })
                    : i18nT('desktop.settingsCapabilities.builtInChromiumReady')
              }
              checked={browser.data()?.enabled !== false}
              disabled={busyKey() === 'browser'}
              onChange={(checked) =>
                void runBusy('browser', () => invoke('browser.saveSettings', { enabled: checked }))
              }
            />
          </div>

          <Show when={browser.data()?.enabled !== false}>
            {/* Profiles list */}
            <div class="browser-profiles-block">
              <div class="provider-section-head">
                <h4>{i18nT('desktop.settingsCapabilities.browserProfiles')}</h4>
                <Action icon="plus" onClick={() => setProfileModalOpen(true)}>
                  {i18nT('desktop.settingsCapabilities.newProfile')}
                </Action>
              </div>
              <ul class="live-rows browser-profile-list">
                <For each={browserProfiles()}>
                  {(profile) => {
                    const key = () => profileKeyOf(profile);
                    return (
                      <li class="live-row browser-profile-row">
                        <div class="browser-profile-main">
                          <span class={`browser-profile-dot profile-color-${profile.color}`} aria-hidden="true" />
                          <strong>{profile.isDefault ? i18nT('desktop.settingsCapabilities.default') : profile.name}</strong>
                          <Show when={profile.boundExecutorCount > 0}>
                            <span class="status-chip">
                              {i18nT('desktop.settingsCapabilities.bound', { boundExecutorCount: profile.boundExecutorCount })}
                            </span>
                          </Show>
                          <Show when={profile.running}>
                            <span class="status-chip passed">{i18nT('desktop.settingsCapabilities.active')}</span>
                          </Show>
                          <Show when={profile.humanTakeover}>
                            <span class="status-chip warn">{i18nT('desktop.settingsCapabilities.takeover')}</span>
                          </Show>
                        </div>
                        <div class="live-actions row-secondary">
                          <Action
                            disabled={busyKey() === `open:${key()}`}
                            onClick={() =>
                              void runBusy(`open:${key()}`, () => invoke('browser.openWindow', { profileKey: key() }))
                            }
                          >
                            {i18nT('desktop.settingsCapabilities.openWindow')}
                          </Action>
                          <Action
                            onClick={() =>
                              setCookieImportTarget({
                                profileKey: key(),
                                profileName: profile.isDefault ? i18nT('desktop.settingsCapabilities.default') : profile.name,
                              })
                            }
                          >
                            {i18nT('desktop.settingsCapabilities.importCookies')}
                          </Action>
                          <Action
                            disabled={busyKey() === `clear:${key()}`}
                            onClick={() =>
                              void runBusy(`clear:${key()}`, () =>
                                invoke('browser.profiles.clearData', { profileKey: key() }),
                              )
                            }
                          >
                            {i18nT('desktop.settingsCapabilities.clearData')}
                          </Action>
                          <Show when={!profile.isDefault}>
                            <Action
                              disabled={busyKey() === `delete:${profile.id}`}
                              onClick={() =>
                                void runBusy(`delete:${profile.id}`, () =>
                                  invoke('browser.profiles.delete', { id: profile.id }),
                                )
                              }
                            >
                              {i18nT('common.action.delete')}
                            </Action>
                          </Show>
                        </div>
                      </li>
                    );
                  }}
                </For>
              </ul>
            </div>

            <div class="setting-row">
              <SwitchField
                label={i18nT('desktop.settingsCapabilities.allowLocalhost12700')}
                description={i18nT('desktop.settingsCapabilities.whenOffLocalDevelopmentUrls')}
                checked={Boolean(browser.data()?.allowLocalhost)}
                disabled={busyKey() === 'browser-localhost'}
                onChange={(checked) =>
                  void runBusy('browser-localhost', () => invoke('browser.saveSettings', { allowLocalhost: checked }))
                }
              />
            </div>

            <div class="setting-row">
              <SwitchField
                label={i18nT('desktop.settingsCapabilities.humanTakeoverPauseAutomation')}
                description={i18nT('desktop.settingsCapabilities.pauseAutomatedInteractionsWhileSigning')}
                checked={Boolean(browser.data()?.humanTakeover)}
                disabled={busyKey() === 'browser-takeover'}
                onChange={(checked) =>
                  void runBusy('browser-takeover', () => invoke('browser.setHumanTakeover', { active: checked }))
                }
              />
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsCapabilities.allowedDomainsOptional')}</span>
              </div>
              <div class="setting-inline-control">
                <input
                  class="setting-input"
                  value={domainsDraft() ?? (browser.data()?.allowedDomains ?? []).join(', ')}
                  placeholder="github.com, x.com"
                  onInput={(event) => setDomainsDraft(event.currentTarget.value)}
                />
                <Action
                  disabled={busyKey() === 'browser-domains'}
                  onClick={() =>
                    void runBusy('browser-domains', async () => {
                      const raw = domainsDraft() ?? (browser.data()?.allowedDomains ?? []).join(', ');
                      const allowedDomains = raw
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean);
                      await invoke('browser.saveSettings', { allowedDomains });
                      setDomainsDraft(undefined);
                    })
                  }
                >
                  {t('save')}
                </Action>
              </div>
            </div>
          </Show>
        </div>
      </section>

      {/* 2. Local Agent API v1 (F26) */}
      <section class="local-cap-section">
        <div class="settings-rows">
          <div class="setting-row">
            <SwitchField
              label={i18nT('desktop.settingsCapabilities.localAgentApi1270')}
              description={
                localApi.data()?.running && localApi.data()?.baseUrl
                  ? i18nT('desktop.settingsCapabilities.listeningOnLoopbackOnly', {
                      baseUrl: localApi.data()?.baseUrl ?? '',
                    })
                  : i18nT('desktop.settingsCapabilities.allowLocalCliScriptsRaycast')
              }
              checked={Boolean(localApi.data()?.enabled)}
              disabled={busyKey() === 'local-api'}
              onChange={(checked) =>
                void runBusy('local-api', () => invoke('localApi.setEnabled', { enabled: checked }))
              }
            />
          </div>

          <Show when={localApi.data()?.enabled}>
            <Show when={localApi.data()?.baseUrl}>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{i18nT('desktop.settingsCapabilities.endpointDiscoveryFile')}</span>
                  <small class="muted runtime-resolved">{localApi.data()!.discoveryPath}</small>
                </div>
                <div class="setting-inline-control">
                  <span class="status-chip passed">{localApi.data()!.baseUrl}</span>
                  <Action onClick={() => copyText('discovery', localApi.data()!.discoveryPath)}>
                    {copiedId() === 'discovery' ? i18nT('common.action.copied') : i18nT('desktop.settingsCapabilities.copyPath')}
                  </Action>
                  <Action primary icon="plus" onClick={() => setTokenModalOpen(true)}>
                    {i18nT('desktop.settingsCapabilities.newCliToken')}
                  </Action>
                </div>
              </div>
            </Show>

            <Show when={(localApi.data()?.pendingRequests.length ?? 0) > 0}>
              <div class="local-api-subsection">
                <h4>{i18nT('desktop.settingsCapabilities.pendingAuthorizationRequests')}</h4>
                <ul class="live-rows">
                  <For each={localApi.data()?.pendingRequests ?? []}>
                    {(req) => (
                      <li class="live-row app-server-row">
                        <div class="live-step-head">
                          <div class="apps-catalog-title">
                            <span class="status-dot warn" />
                            <strong>{req.appName}</strong>
                            <For each={req.scopes}>{(scope) => <span class="status-chip">{scope}</span>}</For>
                          </div>
                          <div class="live-actions">
                            <Action
                              disabled={busyKey() === `req:${req.requestId}`}
                              onClick={() =>
                                void runBusy(`req:${req.requestId}`, () =>
                                  invoke('localApi.decideRequest', { requestId: req.requestId, decision: 'deny' }),
                                )
                              }
                            >
                              {i18nT('desktop.settingsCapabilities.decline')}
                            </Action>
                            <Action
                              primary
                              disabled={busyKey() === `req:${req.requestId}`}
                              onClick={() =>
                                void runBusy(`req:${req.requestId}`, () =>
                                  invoke('localApi.decideRequest', { requestId: req.requestId, decision: 'allow' }),
                                )
                              }
                            >
                              {i18nT('desktop.settingsCapabilities.approve')}
                            </Action>
                          </div>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>

            <Show when={(localApi.data()?.clients.length ?? 0) > 0}>
              <div class="local-api-subsection">
                <div class="provider-section-head">
                  <h4>{i18nT('desktop.settingsCapabilities.authorizedLocalApps')}</h4>
                  <Action
                    disabled={busyKey() === 'revoke-all'}
                    onClick={() => void runBusy('revoke-all', () => invoke('localApi.revokeAll'))}
                  >
                    {i18nT('desktop.settingsCapabilities.revokeAll')}
                  </Action>
                </div>
                <ul class="live-rows">
                  <For each={localApi.data()?.clients ?? []}>
                    {(client) => (
                      <li class="live-row app-server-row">
                        <div class="live-step-head">
                          <div class="apps-catalog-title">
                            <span class="status-dot active" />
                            <strong>{client.appName}</strong>
                            <span class="status-chip">{client.tokenPrefix}…</span>
                            <For each={client.scopes}>{(scope) => <span class="status-chip">{scope}</span>}</For>
                          </div>
                          <Action
                            disabled={busyKey() === `revoke:${client.id}`}
                            onClick={() =>
                              void runBusy(`revoke:${client.id}`, () =>
                                invoke('localApi.revokeClient', {
                                  clientId: client.id,
                                  expectedVersion: client.version,
                                }),
                              )
                            }
                          >
                            {i18nT('desktop.settingsCapabilities.revoke')}
                          </Action>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          </Show>
        </div>
      </section>

      {/* 3. macOS Computer Use & Privacy (F27 · trycua/cua MIT) */}
      <section class="local-cap-section">
        <div class="settings-rows">
          <div class="setting-row">
            <SwitchField
              label={i18nT('desktop.settingsCapabilities.macosComputerUse')}
              description={i18nT('desktop.settingsCapabilities.poweredByOpenSourceTrycua')}
              checked={Boolean(computer.data()?.enabled)}
              disabled={busyKey() === 'computer' || driver()?.status === 'downloading'}
              onChange={(checked) =>
                void runBusy('computer', () => invoke('computer.saveSettings', { enabled: checked }))
              }
            />
          </div>

          <div class="setting-row">
            <div class="setting-label">
              <div class="apps-catalog-title">
                <span>{i18nT('desktop.settingsCapabilities.cuaDriverRuntime')}</span>
                <span class="status-chip">trycua/cua · {driver()?.version ?? '0.52.9'} · MIT</span>
                <Show when={driver()?.status === 'running'}>
                  <span class="status-chip passed">
                    {i18nT('desktop.settingsCapabilities.runningTools', { toolsCount: driver()!.toolsCount })}
                  </span>
                </Show>
                <Show when={computer.data()?.displayWakeLocked}>
                  <span class="status-chip">
                    {i18nT('desktop.settingsCapabilities.displayAwakeUserYieldActive')}
                  </span>
                </Show>
                <Show when={driver()?.status === 'installed'}>
                  <span class="status-chip passed">{i18nT('desktop.settingsCapabilities.installed')}</span>
                </Show>
                <Show when={driver()?.status === 'downloading'}>
                  <span class="status-chip">
                    {i18nT('desktop.settingsCapabilities.downloading', { p0: downloadPercent() })}
                  </span>
                </Show>
                <Show when={driver()?.status === 'not_installed'}>
                  <span class="status-chip">{i18nT('desktop.settingsCapabilities.notInstalled')}</span>
                </Show>
              </div>
              <small class="muted">
                {driver()?.binaryPath
                  ? driver()!.binaryPath
                  : i18nT('desktop.settingsCapabilities.downloadedOnDemand43Mb')}
              </small>
            </div>
            <div class="setting-inline-control">
              <Show
                when={driver()?.status === 'not_installed' || driver()?.status === 'error'}
                fallback={
                  <Show when={computer.data()?.enabled}>
                    <Action
                      disabled={busyKey() === 'computer-refresh' || driver()?.status === 'downloading'}
                      onClick={() => void runBusy('computer-refresh', () => invoke('computer.refresh'))}
                    >
                      {i18nT('desktop.settingsCapabilities.refresh')}
                    </Action>
                  </Show>
                }
              >
                <Action
                  primary
                  disabled={busyKey() === 'computer-install' || driver()?.status === 'downloading'}
                  onClick={() => void runBusy('computer-install', () => invoke('computer.installDriver'))}
                >
                  {driver()?.status === 'downloading' ? i18nT('desktop.settingsCapabilities.installing') : i18nT('desktop.settingsCapabilities.installDriver')}
                </Action>
              </Show>
            </div>
          </div>
          <Show when={driver()?.lastError}>
            <ErrorNotice error={driver()!.lastError} />
          </Show>

          <Show when={computer.data()?.enabled}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsCapabilities.screenRecordingPermission')}</span>
                <small class="muted">
                  {i18nT('desktop.settingsCapabilities.requiredForDesktopCaptureTools')}
                </small>
              </div>
              <div class="setting-inline-control">
                <span class={`status-chip ${screenGranted() ? 'passed' : ''}`}>
                  {screenGranted() ? i18nT('desktop.settingsCapabilities.granted') : i18nT('desktop.settingsCapabilities.notGranted')}
                </span>
                <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'screen' })}>
                  {i18nT('desktop.settingsCapabilities.openSettings')}
                </Action>
              </div>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsCapabilities.accessibilityPermission')}</span>
                <small class="muted">
                  {i18nT('desktop.settingsCapabilities.requiredForAccessibilityTreeReads')}
                </small>
              </div>
              <div class="setting-inline-control">
                <span class={`status-chip ${accessGranted() ? 'passed' : ''}`}>
                  {accessGranted() ? i18nT('desktop.settingsCapabilities.granted') : i18nT('desktop.settingsCapabilities.notGranted')}
                </span>
                <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'accessibility' })}>
                  {i18nT('desktop.settingsCapabilities.openSettings')}
                </Action>
              </div>
            </div>
          </Show>

          <div class="setting-row">
            <div class="setting-label">
              <span>{i18nT('desktop.settingsCapabilities.macosAutomation')}</span>
              <small class="muted">
                {i18nT('desktop.settingsCapabilities.grantMailCalendarNotesAnd')}
              </small>
            </div>
            <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'automation' })}>
              {i18nT('desktop.settingsCapabilities.openSystemSettings')}
            </Action>
          </div>
        </div>
      </section>

      <Show when={profileModalOpen()}>
        <CreateBrowserProfileModal
          onCreated={() => {
            refreshHostViews();
            browser.refresh();
          }}
          onClose={() => setProfileModalOpen(false)}
        />
      </Show>

      <Show when={cookieImportTarget()} keyed>
        {(target) => (
          <ImportBrowserCookiesModal
            profileKey={target.profileKey}
            profileName={target.profileName}
            onImported={() => {
              refreshHostViews();
              browser.refresh();
            }}
            onClose={() => setCookieImportTarget(undefined)}
          />
        )}
      </Show>

      <Show when={tokenModalOpen()}>
        <CreateLocalTokenModal
          baseUrl={localApi.data()?.baseUrl}
          onCreated={() => {
            refreshHostViews();
            localApi.refresh();
          }}
          onClose={() => setTokenModalOpen(false)}
        />
      </Show>
    </RemoteLockBox>
  );
}

function CreateBrowserProfileModal(props: { onCreated: () => void; onClose: () => void }) {
  const { tr, i18nT } = usePreferences();
  const [name, setName] = createSignal('');
  const [color, setColor] = createSignal<BrowserProfileColor>('coral');
  const [proxyUrl, setProxyUrl] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      await invoke('browser.profiles.create', {
        name: name().trim(),
        color: color(),
        ...(proxyUrl().trim() ? { proxyUrl: proxyUrl().trim() } : {}),
      });
      props.onCreated();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={i18nT('desktop.settingsCapabilities.newBrowserProfile')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Field
          label={i18nT('desktop.settingsCapabilities.profileName')}
          required
          value={name()}
          onInput={setName}
          placeholder={i18nT('desktop.settingsCapabilities.workXResearchPersonal')}
        />
        <div class="field">
          <span>{i18nT('desktop.settingsCapabilities.color')}</span>
          <div class="browser-color-picker" role="radiogroup" aria-label={i18nT('desktop.settingsCapabilities.color')}>
            <For each={PROFILE_COLORS}>
              {(item) => (
                <button
                  type="button"
                  role="radio"
                  class={`browser-color-swatch profile-color-${item.value}`}
                  aria-checked={color() === item.value ? 'true' : 'false'}
                  aria-label={i18nT(item.labelKey)}
                  title={i18nT(item.labelKey)}
                  onClick={() => setColor(item.value)}
                />
              )}
            </For>
          </div>
        </div>
        <Field
          label={i18nT('desktop.settingsCapabilities.proxyUrlOptional')}
          value={proxyUrl()}
          onInput={setProxyUrl}
          placeholder="http://127.0.0.1:7890"
        />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{i18nT('common.action.cancel')}</Action>
          <Action primary disabled={busy() || !name().trim()} onClick={() => void submit()}>
            {i18nT('common.action.create')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

type HostCookieSourceOption = {
  id: string;
  browser: string;
  profileName: string;
};

type CookieImportResponse = {
  ok: true;
  site: string;
  source: string;
  imported: number;
  skipped: number;
  refused: number;
};

function ImportBrowserCookiesModal(props: {
  profileKey: string;
  profileName: string;
  onImported: () => void;
  onClose: () => void;
}) {
  const { tr, i18nT } = usePreferences();
  const sourcesQuery = createHostQuery<{ sources: HostCookieSourceOption[] }>(
    'browser.cookies.sources',
    () => ({}),
    true,
  );
  const [mode, setMode] = createSignal<'browser' | 'paste'>('browser');
  const [site, setSite] = createSignal('');
  const [sourceId, setSourceId] = createSignal('');
  const [payload, setPayload] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [result, setResult] = createSignal<CookieImportResponse>();

  const sources = () => sourcesQuery.data()?.sources ?? [];

  createEffect(
    () => ({ data: sourcesQuery.data(), loading: sourcesQuery.loading() }),
    ({ data, loading }) => {
      const list = data?.sources ?? [];
      if (list.length > 0 && !sourceId()) {
        setSourceId(list[0]!.id);
      } else if (data !== undefined && !loading && list.length === 0 && mode() === 'browser') {
        setMode('paste');
      }
    },
  );

  const canSubmit = () => {
    if (busy() || !site().trim()) return false;
    if (mode() === 'browser') return Boolean(sourceId());
    return Boolean(payload().trim());
  };

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      const res = await invoke<CookieImportResponse>('browser.cookies.import', {
        profileKey: props.profileKey,
        site: site().trim(),
        ...(mode() === 'browser' ? { sourceId: sourceId() } : { payload: payload() }),
      });
      setResult(res);
      setPayload('');
      props.onImported();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={i18nT('desktop.settingsCapabilities.importCookies2', { profileName: props.profileName })}
      onClose={props.onClose}
    >
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={result()}
          fallback={
            <>
              <Field
                label={i18nT('desktop.settingsCapabilities.siteDomain')}
                required
                value={site()}
                onInput={setSite}
                placeholder="x.com"
              />
              <ChoiceGroup
                label={i18nT('desktop.settingsCapabilities.source')}
                items={[
                  { value: 'browser', label: i18nT('desktop.settingsCapabilities.localBrowser') },
                  { value: 'paste', label: i18nT('desktop.settingsCapabilities.pasteJsonCookiesTxt') },
                ]}
                value={mode()}
                onChange={setMode}
              />
              <Show
                when={mode() === 'browser'}
                fallback={
                  <Field
                    label={i18nT('desktop.settingsCapabilities.cookiePayload')}
                    required
                    multiline
                    value={payload()}
                    onInput={setPayload}
                    placeholder='[{"name":"auth_token","value":"...","domain":".x.com"}]'
                  />
                }
              >
                <div class="field">
                  <span>{i18nT('desktop.settingsCapabilities.browserProfile')}</span>
                  <Show
                    when={sources().length > 0}
                    fallback={
                      <p class="muted">
                        {i18nT('desktop.settingsCapabilities.noLocalChromiumProfileDetected')}
                      </p>
                    }
                  >
                    <select
                      class="setting-input"
                      aria-label={i18nT('desktop.settingsCapabilities.browserProfile')}
                      value={sourceId()}
                      onChange={(event) => setSourceId(event.currentTarget.value)}
                    >
                      <For each={sources()}>
                        {(src) => (
                          <option value={src.id} selected={sourceId() === src.id}>
                            {src.browser} · {src.profileName}
                          </option>
                        )}
                      </For>
                    </select>
                  </Show>
                </div>
              </Show>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{i18nT('common.action.cancel')}</Action>
                <Action primary disabled={!canSubmit()} onClick={() => void submit()}>
                  {i18nT('common.action.import')}
                </Action>
              </div>
            </>
          }
        >
          {(summary) => (
            <>
              <div class="app-connect-note">
                <strong>
                  {i18nT('desktop.settingsCapabilities.importedCookiesFor', { imported: summary().imported, site: summary().site })}
                </strong>
                <Show when={summary().skipped > 0 || summary().refused > 0}>
                  <p class="muted">
                    {i18nT('desktop.settingsCapabilities.skippedRefused', { skipped: summary().skipped, refused: summary().refused })}
                  </p>
                </Show>
              </div>
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    setResult(undefined);
                    setSite('');
                  }}
                >
                  {i18nT('desktop.settingsCapabilities.importAnother')}
                </Action>
                <Action primary onClick={props.onClose}>
                  {i18nT('common.action.done')}
                </Action>
              </div>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}

function CreateLocalTokenModal(props: { baseUrl?: string; onCreated: () => void; onClose: () => void }) {
  const { tr, i18nT } = usePreferences();
  const [appName, setAppName] = createSignal('Local CLI');
  const [scopes, setScopes] = createSignal<LocalApiScope[]>(['bots:read', 'flows:read', 'runs:write']);
  const [createdToken, setCreatedToken] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [copied, setCopied] = createSignal(false);

  function toggleScope(scope: LocalApiScope) {
    const current = scopes();
    setScopes(current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]);
  }

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      const res = await invoke<{ token: string }>('localApi.createToken', {
        appName: appName().trim(),
        scopes: scopes(),
      });
      setCreatedToken(res.token);
      props.onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const curlSnippet = () =>
    `curl -H "Authorization: Bearer ${createdToken()}" "${props.baseUrl ?? 'http://127.0.0.1:<port>'}/v1/bots"`;

  return (
    <Modal title={i18nT('desktop.settingsCapabilities.newLocalCliToken')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={createdToken()}
          fallback={
            <>
              <Field
                label={i18nT('desktop.settingsCapabilities.applicationOrScriptName')}
                required
                value={appName()}
                onInput={setAppName}
                placeholder="Raycast / Shell CLI"
              />
              <div class="field">
                <span>{i18nT('desktop.settingsCapabilities.allowedScopes')}</span>
                <div class="route-day-pills">
                  <For each={ALL_SCOPES}>
                    {(item) => (
                      <button
                        type="button"
                        class="day-pill"
                        aria-pressed={scopes().includes(item.value) ? 'true' : 'false'}
                        onClick={() => toggleScope(item.value)}
                      >
                        {i18nT(item.labelKey)}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{i18nT('common.action.cancel')}</Action>
                <Action
                  primary
                  disabled={busy() || !appName().trim() || scopes().length === 0}
                  onClick={() => void submit()}
                >
                  {i18nT('desktop.settingsCapabilities.createToken')}
                </Action>
              </div>
            </>
          }
        >
          <p class="muted">
            {i18nT('desktop.settingsCapabilities.copyThisTokenNowTidehand')}
          </p>
          <div class="app-connect-note">
            <p class="runtime-resolved">{createdToken()}</p>
            <p class="muted runtime-resolved">{curlSnippet()}</p>
            <div class="live-actions">
              <Action
                primary
                onClick={() => {
                  void navigator.clipboard?.writeText(createdToken()).catch(() => {});
                  setCopied(true);
                }}
              >
                {copied() ? i18nT('desktop.settingsCapabilities.copiedToken') : i18nT('desktop.settingsCapabilities.copyToken')}
              </Action>
              <Action onClick={props.onClose}>{i18nT('common.action.done')}</Action>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
