import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { RuntimesInventoryResponse, ToolRuntimeSnapshot } from '../../../shared/model-runtimes';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { ErrorNotice, SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { BrowserProfileModal, ConfirmActionModal } from './LocalCapabilityModals';
import type {
  BrowserProfileSummary,
  BrowserSettingsState,
  ComputerUseSettingsState,
  LocalApiScope,
  LocalApiStatusState,
  WebSearchProviderOption,
  WebSearchSettingsState,
} from './capability-types';

type LocalSectionFilter = 'all' | 'search' | 'browser' | 'localApi' | 'computer';

interface WebSearchTestResult {
  ok: true;
  provider: string;
  resultCount: number;
  latencyMs: number;
  sampleTitle?: string;
}

interface LocalApiHealthResult {
  ok: boolean;
  running: boolean;
  statusCode?: number;
  latencyMs?: number;
  baseUrl?: string;
}

interface PendingConfirm {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

const WEB_SEARCH_PROVIDERS = [
  { value: 'auto' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.auto' as const },
  { value: 'tavily' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.tavily' as const },
  { value: 'brave' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.brave' as const },
  { value: 'exa' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.exa' as const },
  {
    value: 'firecrawl' as WebSearchProviderOption,
    labelKey: 'desktop.settingsCapabilities.webSearch.firecrawl' as const,
  },
  { value: 'searxng' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.searxng' as const },
] as const;

const ALL_SCOPES = [
  { value: 'bots:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.botsRead' as const },
  { value: 'flows:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.flowsRead' as const },
  { value: 'runs:write' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.runsWrite' as const },
] as const;

function formatDetectedSourceLabel(source: string): string {
  if (source === 'deepseek') return 'DeepSeek';
  if (source === 'exa_keyless') return 'Exa Keyless';
  if (source === 'codex') return 'Codex';
  return source;
}

function redactProxyUrlForTitle(raw?: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return raw.replace(/\/\/[^/@]+@/u, '//***@');
  }
}

function formatCompactTimestamp(ts: number | undefined, locale?: string): string {
  if (!ts) return '';
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16);
  }
}

/**
 * Local Mac capabilities panel rendered under Settings -> Apps -> Local:
 * Web Search override & live test, Built-in Browser & Profiles (F25),
 * Local Agent API v1 (F26), and macOS Computer Use (F27) connected to the
 * unified Runtime Version & Update Center.
 */
export function LocalCapabilitiesSettings() {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const localOnlyParams = () => (remote.isRemote() ? undefined : {});
  const webSearch = createHostQuery<WebSearchSettingsState>('webSearch.settings', localOnlyParams, true);
  const browser = createHostQuery<BrowserSettingsState>('browser.settings', localOnlyParams, true);
  const localApi = createHostQuery<LocalApiStatusState>('localApi.status', localOnlyParams, true);
  const computer = createHostQuery<ComputerUseSettingsState>('computer.settings', localOnlyParams, true);
  const cuaRuntimeInventory = createHostQuery<RuntimesInventoryResponse>(
    'models.runtimesInventory',
    () => (remote.isRemote() ? undefined : { ids: ['cua-driver'], checkUpdates: false }),
    true,
  );

  const [section, setSection] = createSignal<LocalSectionFilter>('all');
  const [searchKeyDraft, setSearchKeyDraft] = createSignal('');
  const [searchUrlDraft, setSearchUrlDraft] = createSignal<string | undefined>();
  const [searchTestResult, setSearchTestResult] = createSignal<WebSearchTestResult>();
  const [searchTestError, setSearchTestError] = createSignal<unknown>();
  const [domainsDraft, setDomainsDraft] = createSignal<string | undefined>();
  const [healthResult, setHealthResult] = createSignal<LocalApiHealthResult>();
  const [busyKey, setBusyKey] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  const [tokenModalOpen, setTokenModalOpen] = createSignal(false);
  const [profileModalTarget, setProfileModalTarget] = createSignal<'new' | BrowserProfileSummary>();
  const [cookieImportTarget, setCookieImportTarget] = createSignal<{ profileKey: string; profileName: string }>();
  const [confirmModal, setConfirmModal] = createSignal<PendingConfirm>();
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

  /** Variant for confirmation modals that propagates errors so the modal stays open and displays them inline. */
  async function runConfirmedAction(key: string, fn: () => Promise<unknown>) {
    setBusyKey(key);
    try {
      await fn();
      refreshHostViews();
      webSearch.refresh();
      browser.refresh();
      localApi.refresh();
      computer.refresh();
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

  async function runWebSearchTest() {
    setSearchTestError(undefined);
    setSearchTestResult(undefined);
    setBusyKey('web-search-test');
    try {
      const res = await invoke<WebSearchTestResult>('webSearch.test', {});
      setSearchTestResult(res);
    } catch (err) {
      setSearchTestError(err);
    } finally {
      setBusyKey('');
    }
  }

  async function checkLocalApiHealth() {
    setBusyKey('local-api-health');
    try {
      const res = await invoke<LocalApiHealthResult>('localApi.health', {});
      setHealthResult(res);
    } catch {
      setHealthResult({ ok: false, running: Boolean(localApi.data()?.running) });
    } finally {
      setBusyKey('');
    }
  }

  async function checkCuaDriverUpdate() {
    setBusyKey('cua-update-check');
    setError(undefined);
    try {
      await invoke('models.runtimesInventory', { ids: ['cua-driver'], checkUpdates: true, force: true });
      cuaRuntimeInventory.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  const screenGranted = () => computer.data()?.permissions.screenRecording === 'granted';
  const accessGranted = () => computer.data()?.permissions.accessibility === 'granted';
  const driver = () => computer.data()?.driver;
  const cuaUpdateSnapshot = createMemo<ToolRuntimeSnapshot | undefined>(() =>
    cuaRuntimeInventory.data()?.tools.find((item) => item.id === 'cua-driver'),
  );
  const downloadPercent = () => {
    const d = driver();
    if (!d || d.status !== 'downloading' || !d.downloadTotalBytes) return 0;
    return Math.min(100, Math.round(((d.downloadReceivedBytes ?? 0) / d.downloadTotalBytes) * 100));
  };

  // Automatically re-check macOS Screen Recording & Accessibility permissions when
  // returning from System Settings so granted toggles turn green immediately.
  createEffect(
    () => ({
      active: !remote.isRemote() && Boolean(computer.data()?.enabled) && (!screenGranted() || !accessGranted()),
    }),
    ({ active }) => {
      if (!active) return;
      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      const onFocus = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          void invoke('computer.refresh')
            .then(() => computer.refresh())
            .catch(() => {});
        }, 600);
      };
      window.addEventListener('focus', onFocus);
      return () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        window.removeEventListener('focus', onFocus);
      };
    },
  );

  const currentSearchProvider = (): WebSearchProviderOption => webSearch.data()?.provider ?? 'auto';
  const browserProfiles = (): BrowserProfileSummary[] => browser.data()?.profiles ?? [];
  const anyBrowserTakeoverActive = createMemo(
    () => Boolean(browser.data()?.humanTakeover) || browserProfiles().some((profile) => profile.humanTakeover),
  );
  const profileKeyOf = (profile: BrowserProfileSummary) => (profile.isDefault ? 'default' : `named:${profile.id}`);
  const profileLabelOf = (profile: BrowserProfileSummary) =>
    profile.isDefault ? t('desktop.settingsCapabilities.default') : profile.name;

  const sectionVisible = (id: Exclude<LocalSectionFilter, 'all'>) => section() === 'all' || section() === id;

  const sectionTabs: Array<{ value: LocalSectionFilter; label: () => string }> = [
    { value: 'all', label: () => t('desktop.base.all') },
    { value: 'search', label: () => t('desktop.settingsCapabilities.sectionWebSearch') },
    { value: 'browser', label: () => t('desktop.settingsCapabilities.sectionBrowser') },
    { value: 'localApi', label: () => t('desktop.settingsCapabilities.sectionLocalApi') },
    { value: 'computer', label: () => t('desktop.settingsCapabilities.sectionDesktopControl') },
  ];

  const curlHealthSnippet = () => {
    const base = localApi.data()?.baseUrl ?? 'http://127.0.0.1:<port>';
    return `curl -sS "${base}/v1/health"`;
  };

  return (
    <RemoteLockBox class="apps-connected-panel">
      <div class="route-day-pills local-cap-filters" role="group" aria-label={t('desktop.settingsCapabilities.local')}>
        <For each={sectionTabs}>
          {(item) => (
            <button
              type="button"
              class="day-pill"
              aria-pressed={section() === item.value ? 'true' : 'false'}
              onClick={() => setSection(item.value)}
            >
              {item.label()}
            </button>
          )}
        </For>
      </div>

      <ErrorNotice error={webSearch.error() ?? browser.error() ?? localApi.error() ?? computer.error() ?? error()} />

      {/* 0. Web Search Engine (optional BYO override; web search is always on by default) */}
      <Show when={sectionVisible('search')}>
        <section class="local-cap-section" data-setting-target="local.webSearch">
          <div class="local-cap-section-head">
            <h3>{t('desktop.settingsCapabilities.sectionWebSearch')}</h3>
            <span class="status-chip">
              {t(
                WEB_SEARCH_PROVIDERS.find((item) => item.value === currentSearchProvider())?.labelKey ??
                  'desktop.settingsCapabilities.webSearch.auto',
              )}
            </span>
          </div>

          <div class="settings-rows">
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.settingsCapabilities.webSearchEngine')}</span>
              </div>
              <div class="setting-inline-control">
                <SelectMenu
                  variant="compact"
                  align="end"
                  class="setting-input"
                  ariaLabel={t('desktop.settingsCapabilities.webSearchEngine')}
                  value={currentSearchProvider()}
                  disabled={busyKey() === 'web-search'}
                  options={WEB_SEARCH_PROVIDERS.map((item) => ({
                    value: item.value,
                    label: t(item.labelKey),
                  }))}
                  onChange={(next) => {
                    const provider = next as WebSearchProviderOption;
                    setSearchTestResult(undefined);
                    setSearchTestError(undefined);
                    void runBusy('web-search', () => invoke('webSearch.saveSettings', { provider }));
                  }}
                />
                <Action disabled={busyKey() === 'web-search-test'} onClick={() => void runWebSearchTest()}>
                  {busyKey() === 'web-search-test'
                    ? t('desktop.settingsCapabilities.testingSearch')
                    : t('desktop.settingsCapabilities.testSearch')}
                </Action>
              </div>
            </div>

            <Show when={currentSearchProvider() === 'auto' && (webSearch.data()?.detectedSources.length ?? 0) > 0}>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsCapabilities.detectedSourcesLabel')}</span>
                </div>
                <div class="local-cap-chip-group">
                  <For each={webSearch.data()?.detectedSources ?? []}>
                    {(src) => <span class="status-chip">{formatDetectedSourceLabel(src)}</span>}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={searchTestResult()}>
              {(res) => (
                <div class="local-cap-feedback passed">
                  <span>
                    {t('desktop.settingsCapabilities.searchTestSuccess', {
                      provider: formatDetectedSourceLabel(res().provider),
                      count: res().resultCount,
                      latencyMs: res().latencyMs,
                    })}
                  </span>
                </div>
              )}
            </Show>
            <Show when={searchTestError()}>
              <ErrorNotice error={searchTestError()} />
            </Show>

            <Show when={currentSearchProvider() === 'searxng'}>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsCapabilities.searxngUrl')}</span>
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
                    {t('desktop.base.save')}
                  </Action>
                </div>
              </div>
            </Show>

            <Show when={currentSearchProvider() !== 'auto' && currentSearchProvider() !== 'searxng'}>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsCapabilities.apiKey')}</span>
                </div>
                <div class="setting-inline-control">
                  <input
                    class="setting-input"
                    type="password"
                    value={searchKeyDraft()}
                    placeholder={
                      webSearch.data()?.hasApiKey ? t('desktop.settingsCapabilities.configuredEnterNewKeyTo') : 'sk-...'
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
                    {t('desktop.base.save')}
                  </Action>
                  <Show when={webSearch.data()?.hasApiKey}>
                    <Action
                      disabled={busyKey() === 'web-search-clear'}
                      onClick={() =>
                        void runBusy('web-search-clear', () => invoke('webSearch.saveSettings', { clearApiKey: true }))
                      }
                    >
                      {t('desktop.flows.clear')}
                    </Action>
                  </Show>
                </div>
              </div>
            </Show>
          </div>
        </section>
      </Show>

      {/* 1. Built-in Browser & Isolated Profiles (F25) */}
      <Show when={sectionVisible('browser')}>
        <section class="local-cap-section" data-setting-target="local.browser">
          <div class="local-cap-section-head">
            <h3>{t('desktop.settingsCapabilities.sectionBrowser')}</h3>
            <Show when={browser.data()?.enabled !== false && anyBrowserTakeoverActive()}>
              <span class="status-chip warn">{t('desktop.settingsCapabilities.takeover')}</span>
            </Show>
          </div>

          <Show when={browser.data()?.enabled !== false && anyBrowserTakeoverActive()}>
            <div class="local-takeover-banner">
              <p>{t('desktop.settingsCapabilities.takeoverActiveBanner')}</p>
              <Action
                disabled={busyKey() === 'browser-resume-all'}
                onClick={() =>
                  void runBusy('browser-resume-all', () => invoke('browser.setHumanTakeover', { active: false }))
                }
              >
                {t('desktop.settingsCapabilities.resumeAutomation')}
              </Action>
            </div>
          </Show>

          <div class="settings-rows">
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsCapabilities.builtInBrowser')}
                description={
                  browser.data()?.engine === 'electron'
                    ? t('desktop.settingsCapabilities.builtInChromiumIsolatedProfiles')
                    : browser.data()?.detectedBinary
                      ? t('desktop.settingsCapabilities.localChromium', {
                          detectedBinary: browser.data()?.detectedBinary ?? '',
                        })
                      : t('desktop.settingsCapabilities.builtInChromiumReady')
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
                  <h4>{t('desktop.settingsCapabilities.browserProfiles')}</h4>
                  <Action icon="plus" onClick={() => setProfileModalTarget('new')}>
                    {t('desktop.settingsCapabilities.newProfile')}
                  </Action>
                </div>
                <ul class="live-rows browser-profile-list">
                  <For each={browserProfiles()}>
                    {(profile) => {
                      const key = () => profileKeyOf(profile);
                      const label = () => profileLabelOf(profile);
                      return (
                        <li class="live-row browser-profile-row">
                          <div class="browser-profile-main">
                            <span class={`browser-profile-dot profile-color-${profile.color}`} aria-hidden="true" />
                            <strong>{label()}</strong>
                            <Show when={profile.boundExecutorCount > 0}>
                              <span class="status-chip">
                                {t('desktop.settingsCapabilities.bound', {
                                  boundExecutorCount: profile.boundExecutorCount,
                                })}
                              </span>
                            </Show>
                            <Show when={profile.proxyUrl}>
                              <span class="status-chip" title={redactProxyUrlForTitle(profile.proxyUrl)}>
                                {t('desktop.settingsCapabilities.proxyConfigured')}
                              </span>
                            </Show>
                            <Show when={profile.openTabCount > 0}>
                              <span class="status-chip">
                                {t('desktop.settingsCapabilities.openTabsCount', { count: profile.openTabCount })}
                              </span>
                            </Show>
                            <Show when={profile.running}>
                              <span class="status-chip passed">{t('desktop.settingsCapabilities.active')}</span>
                            </Show>
                            <Show when={profile.humanTakeover}>
                              <span class="status-chip warn">{t('desktop.settingsCapabilities.takeover')}</span>
                            </Show>
                          </div>
                          <div class="live-actions row-secondary">
                            <Action
                              disabled={busyKey() === `open:${key()}`}
                              onClick={() =>
                                void runBusy(`open:${key()}`, () => invoke('browser.openWindow', { profileKey: key() }))
                              }
                            >
                              {t('desktop.settingsCapabilities.openWindow')}
                            </Action>
                            <Action onClick={() => setProfileModalTarget(profile)}>{t('common.action.edit')}</Action>
                            <Action
                              disabled={busyKey() === `takeover:${key()}`}
                              onClick={() =>
                                void runBusy(`takeover:${key()}`, () =>
                                  invoke('browser.setHumanTakeover', {
                                    profileKey: key(),
                                    active: !profile.humanTakeover,
                                  }),
                                )
                              }
                            >
                              {profile.humanTakeover
                                ? t('desktop.settingsCapabilities.resumeAutomation')
                                : t('desktop.settingsCapabilities.pauseForTakeover')}
                            </Action>
                            <Action
                              onClick={() =>
                                setCookieImportTarget({
                                  profileKey: key(),
                                  profileName: label(),
                                })
                              }
                            >
                              {t('desktop.settingsCapabilities.importCookies')}
                            </Action>
                            <Action
                              disabled={busyKey() === `clear:${key()}`}
                              onClick={() =>
                                setConfirmModal({
                                  title: t('desktop.settingsCapabilities.confirmClearDataTitle'),
                                  body: t('desktop.settingsCapabilities.confirmClearDataBody', { name: label() }),
                                  confirmLabel: t('desktop.settingsCapabilities.clearData'),
                                  danger: true,
                                  onConfirm: () =>
                                    runConfirmedAction(`clear:${key()}`, () =>
                                      invoke('browser.profiles.clearData', { profileKey: key() }),
                                    ),
                                })
                              }
                            >
                              {t('desktop.settingsCapabilities.clearData')}
                            </Action>
                            <Show when={!profile.isDefault}>
                              <Action
                                disabled={busyKey() === `delete:${profile.id}`}
                                onClick={() =>
                                  setConfirmModal({
                                    title: t('desktop.settingsCapabilities.confirmDeleteProfileTitle'),
                                    body: t('desktop.settingsCapabilities.confirmDeleteProfileBody', { name: label() }),
                                    confirmLabel: t('common.action.delete'),
                                    danger: true,
                                    onConfirm: () =>
                                      runConfirmedAction(`delete:${profile.id}`, () =>
                                        invoke('browser.profiles.delete', { id: profile.id }),
                                      ),
                                  })
                                }
                              >
                                {t('common.action.delete')}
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
                  label={t('desktop.settingsCapabilities.allowLocalhost12700')}
                  description={t('desktop.settingsCapabilities.whenOffLocalDevelopmentUrls')}
                  checked={Boolean(browser.data()?.allowLocalhost)}
                  disabled={busyKey() === 'browser-localhost'}
                  onChange={(checked) =>
                    void runBusy('browser-localhost', () => invoke('browser.saveSettings', { allowLocalhost: checked }))
                  }
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={t('desktop.settingsCapabilities.humanTakeoverPauseAutomation')}
                  description={t('desktop.settingsCapabilities.pauseAutomatedInteractionsWhileSigning')}
                  checked={Boolean(browser.data()?.humanTakeover)}
                  disabled={busyKey() === 'browser-takeover'}
                  onChange={(checked) =>
                    void runBusy('browser-takeover', () => invoke('browser.setHumanTakeover', { active: checked }))
                  }
                />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsCapabilities.allowedDomainsOptional')}</span>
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
                    {t('desktop.base.save')}
                  </Action>
                </div>
              </div>
            </Show>
          </div>
        </section>
      </Show>

      {/* 2. Local Agent API v1 (F26) */}
      <Show when={sectionVisible('localApi')}>
        <section class="local-cap-section">
          <div class="local-cap-section-head">
            <h3>{t('desktop.settingsCapabilities.sectionLocalApi')}</h3>
            <Show when={localApi.data()?.running && localApi.data()?.baseUrl}>
              <span class="status-chip passed">{localApi.data()!.baseUrl}</span>
            </Show>
          </div>

          <div class="settings-rows">
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsCapabilities.localAgentApi1270')}
                description={
                  localApi.data()?.running && localApi.data()?.baseUrl
                    ? t('desktop.settingsCapabilities.listeningOnLoopbackOnly', {
                        baseUrl: localApi.data()?.baseUrl ?? '',
                      })
                    : t('desktop.settingsCapabilities.allowLocalCliScriptsRaycast')
                }
                checked={Boolean(localApi.data()?.enabled)}
                disabled={busyKey() === 'local-api'}
                onChange={(checked) => {
                  setHealthResult(undefined);
                  void runBusy('local-api', () => invoke('localApi.setEnabled', { enabled: checked }));
                }}
              />
            </div>

            <Show when={localApi.data()?.enabled}>
              <Show when={localApi.data()?.baseUrl}>
                <div class="setting-row setting-row-stacked">
                  <div class="setting-row-stacked-top">
                    <div class="setting-label">
                      <span>{t('desktop.settingsCapabilities.endpointDiscoveryFile')}</span>
                      <small class="muted runtime-resolved">{localApi.data()!.discoveryPath}</small>
                    </div>
                    <Show when={healthResult()}>
                      {(health) => (
                        <span class={`status-chip ${health().ok ? 'passed' : 'warn'}`}>
                          {health().ok
                            ? t('desktop.settingsCapabilities.healthHealthy', {
                                latencyMs: health().latencyMs ?? 1,
                              })
                            : t('desktop.settingsCapabilities.healthUnreachable')}
                        </span>
                      )}
                    </Show>
                  </div>
                  <div class="live-actions">
                    <Action disabled={busyKey() === 'local-api-health'} onClick={() => void checkLocalApiHealth()}>
                      {t('desktop.settingsCapabilities.checkHealth')}
                    </Action>
                    <Action onClick={() => copyText('curl', curlHealthSnippet())}>
                      {copiedId() === 'curl' ? t('common.action.copied') : t('desktop.settingsCapabilities.copyCurl')}
                    </Action>
                    <Action onClick={() => copyText('discovery', localApi.data()!.discoveryPath)}>
                      {copiedId() === 'discovery'
                        ? t('common.action.copied')
                        : t('desktop.settingsCapabilities.copyPath')}
                    </Action>
                    <Action primary icon="plus" onClick={() => setTokenModalOpen(true)}>
                      {t('desktop.settingsCapabilities.newCliToken')}
                    </Action>
                  </div>
                </div>
              </Show>

              <Show when={(localApi.data()?.pendingRequests.length ?? 0) > 0}>
                <div class="local-api-subsection">
                  <h4>{t('desktop.settingsCapabilities.pendingAuthorizationRequests')}</h4>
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
                                {t('desktop.settingsCapabilities.decline')}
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
                                {t('desktop.settingsCapabilities.approve')}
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
                    <h4>{t('desktop.settingsCapabilities.authorizedLocalApps')}</h4>
                    <Action
                      disabled={busyKey() === 'revoke-all'}
                      onClick={() =>
                        setConfirmModal({
                          title: t('desktop.settingsCapabilities.confirmRevokeAllTitle'),
                          body: t('desktop.settingsCapabilities.confirmRevokeAllBody', {
                            count: localApi.data()?.clients.length ?? 0,
                          }),
                          confirmLabel: t('desktop.settingsCapabilities.revokeAll'),
                          danger: true,
                          onConfirm: () => runConfirmedAction('revoke-all', () => invoke('localApi.revokeAll')),
                        })
                      }
                    >
                      {t('desktop.settingsCapabilities.revokeAll')}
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
                              <small class="muted">
                                {client.lastUsedAt
                                  ? t('desktop.settingsCapabilities.lastActiveAt', {
                                      time: formatCompactTimestamp(client.lastUsedAt, language()),
                                    })
                                  : t('desktop.settingsCapabilities.neverUsed')}
                              </small>
                            </div>
                            <Action
                              disabled={busyKey() === `revoke:${client.id}`}
                              onClick={() =>
                                setConfirmModal({
                                  title: t('desktop.settingsCapabilities.confirmRevokeClientTitle'),
                                  body: t('desktop.settingsCapabilities.confirmRevokeClientBody', {
                                    name: client.appName,
                                    prefix: client.tokenPrefix,
                                  }),
                                  confirmLabel: t('desktop.settingsCapabilities.revoke'),
                                  danger: true,
                                  onConfirm: () =>
                                    runConfirmedAction(`revoke:${client.id}`, () =>
                                      invoke('localApi.revokeClient', {
                                        clientId: client.id,
                                        expectedVersion: client.version,
                                      }),
                                    ),
                                })
                              }
                            >
                              {t('desktop.settingsCapabilities.revoke')}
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
      </Show>

      {/* 3. macOS Computer Use & Privacy (F27 · trycua/cua MIT) */}
      <Show when={sectionVisible('computer')}>
        <section class="local-cap-section" data-setting-target="local.computerUse">
          <div class="local-cap-section-head">
            <h3>{t('desktop.settingsCapabilities.sectionDesktopControl')}</h3>
            <Show when={cuaUpdateSnapshot()?.updateAvailable && cuaUpdateSnapshot()?.latestVersion}>
              <span class="status-chip warn">
                {t('desktop.settingsCapabilities.driverUpdateAvailable', {
                  version: cuaUpdateSnapshot()!.latestVersion!,
                })}
              </span>
            </Show>
          </div>

          <div class="settings-rows">
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsCapabilities.macosComputerUse')}
                description={t('desktop.settingsCapabilities.poweredByOpenSourceTrycua')}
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
                  <span>{t('desktop.settingsCapabilities.cuaDriverRuntime')}</span>
                  <span class="status-chip">trycua/cua · {driver()?.version ?? '0.52.9'} · MIT</span>
                  <Show when={driver()?.status === 'running'}>
                    <span class="status-chip passed">
                      {t('desktop.settingsCapabilities.runningTools', { toolsCount: driver()!.toolsCount })}
                    </span>
                  </Show>
                  <Show when={computer.data()?.displayWakeLocked}>
                    <span class="status-chip">{t('desktop.settingsCapabilities.displayAwakeUserYieldActive')}</span>
                  </Show>
                  <Show when={driver()?.status === 'installed'}>
                    <span class="status-chip passed">{t('desktop.settingsCapabilities.installed')}</span>
                  </Show>
                  <Show when={driver()?.status === 'downloading'}>
                    <span class="status-chip">
                      {t('desktop.settingsCapabilities.downloading', { p0: downloadPercent() })}
                    </span>
                  </Show>
                  <Show when={driver()?.status === 'not_installed'}>
                    <span class="status-chip">{t('desktop.settingsCapabilities.notInstalled')}</span>
                  </Show>
                </div>
                <small class="muted">
                  {driver()?.binaryPath
                    ? driver()!.binaryPath
                    : t('desktop.settingsCapabilities.downloadedOnDemand43Mb')}
                </small>
              </div>
              <div class="setting-inline-control">
                <Show when={driver()?.status === 'downloading'}>
                  <Action
                    disabled={busyKey() === 'computer-cancel'}
                    onClick={() => void runBusy('computer-cancel', () => invoke('computer.cancelInstall'))}
                  >
                    {t('desktop.settingsCapabilities.cancelDownload')}
                  </Action>
                </Show>
                <Show when={driver()?.status !== 'downloading'}>
                  <Action disabled={busyKey() === 'cua-update-check'} onClick={() => void checkCuaDriverUpdate()}>
                    {t('desktop.settingsCapabilities.checkDriverUpdate')}
                  </Action>
                  <Action
                    onClick={() => {
                      location.hash = href('settings/models/runtimes');
                    }}
                  >
                    {t('desktop.settingsCapabilities.openRuntimeCenter')}
                  </Action>
                </Show>
                <Show
                  when={driver()?.status === 'not_installed' || driver()?.status === 'error'}
                  fallback={
                    <Show when={computer.data()?.enabled && driver()?.status !== 'downloading'}>
                      <Action
                        disabled={busyKey() === 'computer-refresh'}
                        onClick={() => void runBusy('computer-refresh', () => invoke('computer.refresh'))}
                      >
                        {t('desktop.settingsCapabilities.refresh')}
                      </Action>
                    </Show>
                  }
                >
                  <Action
                    primary
                    disabled={busyKey() === 'computer-install' || driver()?.status === 'downloading'}
                    onClick={() => void runBusy('computer-install', () => invoke('computer.installDriver'))}
                  >
                    {driver()?.status === 'downloading'
                      ? t('desktop.settingsCapabilities.installing')
                      : t('desktop.settingsCapabilities.installDriver')}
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
                  <span>{t('desktop.settingsCapabilities.screenRecordingPermission')}</span>
                  <small class="muted">{t('desktop.settingsCapabilities.requiredForDesktopCaptureTools')}</small>
                </div>
                <div class="setting-inline-control">
                  <span class={`status-chip ${screenGranted() ? 'passed' : ''}`}>
                    {screenGranted()
                      ? t('desktop.settingsCapabilities.granted')
                      : t('desktop.settingsCapabilities.notGranted')}
                  </span>
                  <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'screen' })}>
                    {t('desktop.settingsCapabilities.openSettings')}
                  </Action>
                </div>
              </div>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsCapabilities.accessibilityPermission')}</span>
                  <small class="muted">{t('desktop.settingsCapabilities.requiredForAccessibilityTreeReads')}</small>
                </div>
                <div class="setting-inline-control">
                  <span class={`status-chip ${accessGranted() ? 'passed' : ''}`}>
                    {accessGranted()
                      ? t('desktop.settingsCapabilities.granted')
                      : t('desktop.settingsCapabilities.notGranted')}
                  </span>
                  <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'accessibility' })}>
                    {t('desktop.settingsCapabilities.openSettings')}
                  </Action>
                </div>
              </div>
            </Show>

            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.settingsCapabilities.macosAutomation')}</span>
                <small class="muted">{t('desktop.settingsCapabilities.grantMailCalendarNotesAnd')}</small>
              </div>
              <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'automation' })}>
                {t('desktop.settingsCapabilities.openSystemSettings')}
              </Action>
            </div>
          </div>
        </section>
      </Show>

      <Show when={profileModalTarget()} keyed>
        {(target) => (
          <BrowserProfileModal
            profile={target === 'new' ? undefined : target}
            onSaved={() => {
              refreshHostViews();
              browser.refresh();
            }}
            onClose={() => setProfileModalTarget(undefined)}
          />
        )}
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

      <Show when={confirmModal()} keyed>
        {(item) => (
          <ConfirmActionModal
            title={item.title}
            body={item.body}
            confirmLabel={item.confirmLabel}
            danger={item.danger}
            onConfirm={item.onConfirm}
            onClose={() => setConfirmModal(undefined)}
          />
        )}
      </Show>
    </RemoteLockBox>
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
  const { t } = usePreferences();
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
      title={t('desktop.settingsCapabilities.importCookies2', { profileName: props.profileName })}
      onClose={props.onClose}
    >
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={result()}
          fallback={
            <>
              <Field
                label={t('desktop.settingsCapabilities.siteDomain')}
                required
                value={site()}
                onInput={setSite}
                placeholder="x.com"
              />
              <ChoiceGroup
                label={t('desktop.settingsCapabilities.source')}
                items={[
                  { value: 'browser', label: t('desktop.settingsCapabilities.localBrowser') },
                  { value: 'paste', label: t('desktop.settingsCapabilities.pasteJsonCookiesTxt') },
                ]}
                value={mode()}
                onChange={setMode}
              />
              <Show
                when={mode() === 'browser'}
                fallback={
                  <Field
                    label={t('desktop.settingsCapabilities.cookiePayload')}
                    required
                    multiline
                    value={payload()}
                    onInput={setPayload}
                    placeholder='[{"name":"auth_token","value":"...","domain":".x.com"}]'
                  />
                }
              >
                <div class="field">
                  <span>{t('desktop.settingsCapabilities.browserProfile')}</span>
                  <Show
                    when={sources().length > 0}
                    fallback={<p class="muted">{t('desktop.settingsCapabilities.noLocalChromiumProfileDetected')}</p>}
                  >
                    <SelectMenu
                      variant="field"
                      ariaLabel={t('desktop.settingsCapabilities.browserProfile')}
                      value={sourceId()}
                      options={sources().map((src) => ({
                        value: src.id,
                        label: `${src.browser} · ${src.profileName}`,
                      }))}
                      onChange={(next) => setSourceId(next)}
                    />
                  </Show>
                </div>
              </Show>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
                <Action primary disabled={!canSubmit()} onClick={() => void submit()}>
                  {t('common.action.import')}
                </Action>
              </div>
            </>
          }
        >
          {(summary) => (
            <>
              <div class="app-connect-note">
                <strong>
                  {t('desktop.settingsCapabilities.importedCookiesFor', {
                    imported: summary().imported,
                    site: summary().site,
                  })}
                </strong>
                <Show when={summary().skipped > 0 || summary().refused > 0}>
                  <p class="muted">
                    {t('desktop.settingsCapabilities.skippedRefused', {
                      skipped: summary().skipped,
                      refused: summary().refused,
                    })}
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
                  {t('desktop.settingsCapabilities.importAnother')}
                </Action>
                <Action primary onClick={props.onClose}>
                  {t('common.action.done')}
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
  const { t } = usePreferences();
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
    <Modal title={t('desktop.settingsCapabilities.newLocalCliToken')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={createdToken()}
          fallback={
            <>
              <Field
                label={t('desktop.settingsCapabilities.applicationOrScriptName')}
                required
                value={appName()}
                onInput={setAppName}
                placeholder="Raycast / Shell CLI"
              />
              <div class="field">
                <span>{t('desktop.settingsCapabilities.allowedScopes')}</span>
                <div class="route-day-pills">
                  <For each={ALL_SCOPES}>
                    {(item) => (
                      <button
                        type="button"
                        class="day-pill"
                        aria-pressed={scopes().includes(item.value) ? 'true' : 'false'}
                        onClick={() => toggleScope(item.value)}
                      >
                        {t(item.labelKey)}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
                <Action
                  primary
                  disabled={busy() || !appName().trim() || scopes().length === 0}
                  onClick={() => void submit()}
                >
                  {t('desktop.settingsCapabilities.createToken')}
                </Action>
              </div>
            </>
          }
        >
          <p class="muted">{t('desktop.settingsCapabilities.copyThisTokenNowTidehand')}</p>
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
                {copied() ? t('desktop.settingsCapabilities.copiedToken') : t('desktop.settingsCapabilities.copyToken')}
              </Action>
              <Action onClick={props.onClose}>{t('common.action.done')}</Action>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
