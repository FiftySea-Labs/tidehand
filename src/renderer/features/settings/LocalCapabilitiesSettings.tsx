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

const WEB_SEARCH_PROVIDERS: { value: WebSearchProviderOption; labelEn: string; labelZh: string }[] = [
  { value: 'auto', labelEn: 'Automatic (Built-in)', labelZh: '自动（开箱即用）' },
  { value: 'tavily', labelEn: 'Tavily', labelZh: 'Tavily' },
  { value: 'brave', labelEn: 'Brave Search', labelZh: 'Brave Search' },
  { value: 'exa', labelEn: 'Exa', labelZh: 'Exa' },
  { value: 'firecrawl', labelEn: 'Firecrawl', labelZh: 'Firecrawl' },
  { value: 'searxng', labelEn: 'SearXNG (Self-hosted)', labelZh: 'SearXNG（自建）' },
];

const PROFILE_COLORS: readonly { value: BrowserProfileColor; labelEn: string; labelZh: string }[] = [
  { value: 'coral', labelEn: 'Coral', labelZh: '珊瑚' },
  { value: 'slate', labelEn: 'Slate', labelZh: '板岩' },
  { value: 'sage', labelEn: 'Sage', labelZh: '鼠尾草' },
  { value: 'amber', labelEn: 'Amber', labelZh: '琥珀' },
  { value: 'ink', labelEn: 'Ink', labelZh: '墨石' },
];

const ALL_SCOPES: { value: LocalApiScope; labelEn: string; labelZh: string }[] = [
  { value: 'bots:read', labelEn: 'Read BOTs', labelZh: '读取 BOT' },
  { value: 'flows:read', labelEn: 'Read Flows', labelZh: '读取流程' },
  { value: 'runs:write', labelEn: 'Start & cancel runs', labelZh: '发起与取消运行' },
];

/**
 * Local Mac capabilities panel rendered under Settings -> Apps -> Local:
 * Web Search override, Built-in Browser & Profiles (F25), Local Agent API v1 (F26),
 * and macOS Computer Use (F27).
 */
export function LocalCapabilitiesSettings() {
  const { t, tr } = usePreferences();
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
              <span>{tr('Web search engine', '联网搜索引擎')}</span>
            </div>
            <div class="setting-inline-control">
              <select
                class="setting-input"
                aria-label={tr('Web search engine', '联网搜索引擎')}
                value={currentSearchProvider()}
                disabled={busyKey() === 'web-search'}
                onChange={(event) => {
                  const provider = event.currentTarget.value as WebSearchProviderOption;
                  void runBusy('web-search', () => invoke('webSearch.saveSettings', { provider }));
                }}
              >
                <For each={WEB_SEARCH_PROVIDERS}>
                  {(item) => <option value={item.value}>{tr(item.labelEn, item.labelZh)}</option>}
                </For>
              </select>
            </div>
          </div>

          <Show when={currentSearchProvider() === 'searxng'}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{tr('SearXNG URL', 'SearXNG 地址')}</span>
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
                <span>{tr('API Key', 'API Key')}</span>
              </div>
              <div class="setting-inline-control">
                <input
                  class="setting-input"
                  type="password"
                  value={searchKeyDraft()}
                  placeholder={
                    webSearch.data()?.hasApiKey
                      ? tr('Configured · enter new key to replace', '已配置 · 输入新 Key 可替换')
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
                    {tr('Clear', '清除')}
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
              label={tr('Built-in Browser', '内置浏览器')}
              description={
                browser.data()?.engine === 'electron'
                  ? tr('Built-in Chromium · Isolated Profiles', '内置 Chromium 引擎 · 支持多配置档案隔离')
                  : browser.data()?.detectedBinary
                    ? tr(
                        `Local Chromium · ${browser.data()!.detectedBinary}`,
                        `本地 Chromium · ${browser.data()!.detectedBinary}`,
                      )
                    : tr('Built-in Chromium ready', '内置 Chromium 就绪')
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
                <h4>{tr('Browser Profiles', '浏览器配置档案')}</h4>
                <Action icon="plus" onClick={() => setProfileModalOpen(true)}>
                  {tr('New profile', '新建档案')}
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
                          <strong>{profile.isDefault ? tr('Default', '默认档案') : profile.name}</strong>
                          <Show when={profile.boundExecutorCount > 0}>
                            <span class="status-chip">
                              {tr(`${profile.boundExecutorCount} bound`, `已绑定 ${profile.boundExecutorCount}`)}
                            </span>
                          </Show>
                          <Show when={profile.running}>
                            <span class="status-chip passed">{tr('Active', '运行中')}</span>
                          </Show>
                          <Show when={profile.humanTakeover}>
                            <span class="status-chip warn">{tr('Takeover', '接管中')}</span>
                          </Show>
                        </div>
                        <div class="live-actions row-secondary">
                          <Action
                            disabled={busyKey() === `open:${key()}`}
                            onClick={() =>
                              void runBusy(`open:${key()}`, () => invoke('browser.openWindow', { profileKey: key() }))
                            }
                          >
                            {tr('Open window', '打开窗口')}
                          </Action>
                          <Action
                            onClick={() =>
                              setCookieImportTarget({
                                profileKey: key(),
                                profileName: profile.isDefault ? tr('Default', '默认档案') : profile.name,
                              })
                            }
                          >
                            {tr('Import cookies', '导入登录态')}
                          </Action>
                          <Action
                            disabled={busyKey() === `clear:${key()}`}
                            onClick={() =>
                              void runBusy(`clear:${key()}`, () =>
                                invoke('browser.profiles.clearData', { profileKey: key() }),
                              )
                            }
                          >
                            {tr('Clear data', '清理数据')}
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
                              {tr('Delete', '删除')}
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
                label={tr('Allow localhost & 127.0.0.1', '允许访问本机地址（localhost）')}
                description={tr(
                  'When off, local development URLs require single-call approval.',
                  '关闭时访问 localhost / 127.0.0.1 将触发单次审批确认。',
                )}
                checked={Boolean(browser.data()?.allowLocalhost)}
                disabled={busyKey() === 'browser-localhost'}
                onChange={(checked) =>
                  void runBusy('browser-localhost', () => invoke('browser.saveSettings', { allowLocalhost: checked }))
                }
              />
            </div>

            <div class="setting-row">
              <SwitchField
                label={tr('Human takeover (pause automation)', '人工接管（暂停浏览器自动化）')}
                description={tr(
                  'Pause automated interactions while signing in or solving challenges.',
                  '手动登录或处理验证码时开启，恢复前拦截自动化点击与输入。',
                )}
                checked={Boolean(browser.data()?.humanTakeover)}
                disabled={busyKey() === 'browser-takeover'}
                onChange={(checked) =>
                  void runBusy('browser-takeover', () => invoke('browser.setHumanTakeover', { active: checked }))
                }
              />
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span>{tr('Allowed domains (optional)', '允许访问的域名（可选）')}</span>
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
              label={tr('Local Agent API (127.0.0.1)', '本机外部应用 API（127.0.0.1）')}
              description={
                localApi.data()?.running && localApi.data()?.baseUrl
                  ? tr(
                      `Listening on ${localApi.data()!.baseUrl} · Loopback only`,
                      `已监听 ${localApi.data()!.baseUrl} · 仅限本机回环访问`,
                    )
                  : tr(
                      'Allow local CLI scripts, Raycast, or editors to call BOTs and Flows after approval.',
                      '允许本机 CLI、Raycast 或编辑器经授权调用 BOT 与流程，不对外网暴露。',
                    )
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
                  <span>{tr('Endpoint & discovery file', '本机端点与发现文件')}</span>
                  <small class="muted runtime-resolved">{localApi.data()!.discoveryPath}</small>
                </div>
                <div class="setting-inline-control">
                  <span class="status-chip passed">{localApi.data()!.baseUrl}</span>
                  <Action onClick={() => copyText('discovery', localApi.data()!.discoveryPath)}>
                    {copiedId() === 'discovery' ? tr('Copied', '已复制') : tr('Copy path', '复制路径')}
                  </Action>
                  <Action primary icon="plus" onClick={() => setTokenModalOpen(true)}>
                    {tr('New CLI token', '新建 CLI 令牌')}
                  </Action>
                </div>
              </div>
            </Show>

            <Show when={(localApi.data()?.pendingRequests.length ?? 0) > 0}>
              <div class="local-api-subsection">
                <h4>{tr('Pending authorization requests', '待确认的应用授权申请')}</h4>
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
                              {tr('Decline', '拒绝')}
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
                              {tr('Approve', '批准')}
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
                  <h4>{tr('Authorized local apps', '已授权的本机应用与令牌')}</h4>
                  <Action
                    disabled={busyKey() === 'revoke-all'}
                    onClick={() => void runBusy('revoke-all', () => invoke('localApi.revokeAll'))}
                  >
                    {tr('Revoke all', '全部撤销')}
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
                            {tr('Revoke', '撤销')}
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
              label={tr('macOS Computer Use', 'macOS 桌面控制（Computer Use）')}
              description={tr(
                'Powered by open-source trycua/cua (MIT): Accessibility tree & background GUI tools, gated by F10 approval.',
                '基于开源 trycua/cua（MIT）：支持控件树与后台操作，全部交互写动作均强制走 F10 逐次审批。',
              )}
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
                <span>{tr('cua-driver runtime', 'cua-driver 开源驱动')}</span>
                <span class="status-chip">trycua/cua · {driver()?.version ?? '0.52.9'} · MIT</span>
                <Show when={driver()?.status === 'running'}>
                  <span class="status-chip passed">
                    {tr(`Running · ${driver()!.toolsCount} tools`, `运行中 · ${driver()!.toolsCount} 个工具`)}
                  </span>
                </Show>
                <Show when={computer.data()?.displayWakeLocked}>
                  <span class="status-chip">
                    {tr('Display awake · User yield active', '防息屏已锁定 · 键鼠避让中')}
                  </span>
                </Show>
                <Show when={driver()?.status === 'installed'}>
                  <span class="status-chip passed">{tr('Installed', '已安装')}</span>
                </Show>
                <Show when={driver()?.status === 'downloading'}>
                  <span class="status-chip">
                    {tr(`Downloading ${downloadPercent()}%`, `下载中 ${downloadPercent()}%`)}
                  </span>
                </Show>
                <Show when={driver()?.status === 'not_installed'}>
                  <span class="status-chip">{tr('Not installed', '未安装')}</span>
                </Show>
              </div>
              <small class="muted">
                {driver()?.binaryPath
                  ? driver()!.binaryPath
                  : tr(
                      'Downloaded on demand (~43 MB) and verified with SHA-256.',
                      '按需从 GitHub 官方发布下载（约 43 MB）并执行 SHA-256 双重校验。',
                    )}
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
                      {tr('Refresh', '刷新状态')}
                    </Action>
                  </Show>
                }
              >
                <Action
                  primary
                  disabled={busyKey() === 'computer-install' || driver()?.status === 'downloading'}
                  onClick={() => void runBusy('computer-install', () => invoke('computer.installDriver'))}
                >
                  {driver()?.status === 'downloading' ? tr('Installing…', '安装中…') : tr('Install driver', '安装驱动')}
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
                <span>{tr('Screen Recording permission', '屏幕录制权限')}</span>
                <small class="muted">
                  {tr('Required for desktop capture tools.', '供桌面截图与视觉读取工具使用。')}
                </small>
              </div>
              <div class="setting-inline-control">
                <span class={`status-chip ${screenGranted() ? 'passed' : ''}`}>
                  {screenGranted() ? tr('Granted', '已授权') : tr('Not granted', '未授权')}
                </span>
                <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'screen' })}>
                  {tr('Open Settings', '打开设置')}
                </Action>
              </div>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <span>{tr('Accessibility permission', '辅助功能权限')}</span>
                <small class="muted">
                  {tr(
                    'Required for Accessibility tree reads and approved GUI actions.',
                    '供控件树读取与经审批的点击/输入动作使用。',
                  )}
                </small>
              </div>
              <div class="setting-inline-control">
                <span class={`status-chip ${accessGranted() ? 'passed' : ''}`}>
                  {accessGranted() ? tr('Granted', '已授权') : tr('Not granted', '未授权')}
                </span>
                <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'accessibility' })}>
                  {tr('Open Settings', '打开设置')}
                </Action>
              </div>
            </div>
          </Show>

          <div class="setting-row">
            <div class="setting-label">
              <span>{tr('macOS Automation', 'macOS 系统自动化权限')}</span>
              <small class="muted">
                {tr(
                  'Grant Mail, Calendar, Notes, and Reminders access for Apple Apps.',
                  '为 Apple 原生应用授予邮件、日历、备忘录和提醒事项访问权限。',
                )}
              </small>
            </div>
            <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'automation' })}>
              {tr('Open System Settings', '打开系统设置')}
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
  const { tr } = usePreferences();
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
    <Modal title={tr('New Browser Profile', '新建浏览器档案')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Field
          label={tr('Profile name', '档案名称')}
          required
          value={name()}
          onInput={setName}
          placeholder={tr('Work / X Research / Personal', '工作账号 / X 调研 / 个人')}
        />
        <div class="field">
          <span>{tr('Color', '标识色')}</span>
          <div class="browser-color-picker" role="radiogroup" aria-label={tr('Color', '标识色')}>
            <For each={PROFILE_COLORS}>
              {(item) => (
                <button
                  type="button"
                  role="radio"
                  class={`browser-color-swatch profile-color-${item.value}`}
                  aria-checked={color() === item.value ? 'true' : 'false'}
                  aria-label={tr(item.labelEn, item.labelZh)}
                  title={tr(item.labelEn, item.labelZh)}
                  onClick={() => setColor(item.value)}
                />
              )}
            </For>
          </div>
        </div>
        <Field
          label={tr('Proxy URL (optional)', '代理地址（可选）')}
          value={proxyUrl()}
          onInput={setProxyUrl}
          placeholder="http://127.0.0.1:7890"
        />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{tr('Cancel', '取消')}</Action>
          <Action primary disabled={busy() || !name().trim()} onClick={() => void submit()}>
            {tr('Create', '创建')}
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
  const { tr } = usePreferences();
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
      title={tr(`Import cookies · ${props.profileName}`, `导入登录态 · ${props.profileName}`)}
      onClose={props.onClose}
    >
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={result()}
          fallback={
            <>
              <Field
                label={tr('Site domain', '站点域名')}
                required
                value={site()}
                onInput={setSite}
                placeholder="x.com"
              />
              <ChoiceGroup
                label={tr('Source', '来源')}
                items={[
                  { value: 'browser', label: tr('Local browser', '本机浏览器') },
                  { value: 'paste', label: tr('Paste JSON / cookies.txt', '粘贴 JSON / cookies.txt') },
                ]}
                value={mode()}
                onChange={setMode}
              />
              <Show
                when={mode() === 'browser'}
                fallback={
                  <Field
                    label={tr('Cookie payload', 'Cookie 内容')}
                    required
                    multiline
                    value={payload()}
                    onInput={setPayload}
                    placeholder='[{"name":"auth_token","value":"...","domain":".x.com"}]'
                  />
                }
              >
                <div class="field">
                  <span>{tr('Browser profile', '浏览器配置')}</span>
                  <Show
                    when={sources().length > 0}
                    fallback={
                      <p class="muted">
                        {tr(
                          'No local Chromium profile detected. Switch to paste mode instead.',
                          '未检测到本机 Chromium 配置，可切换到粘贴模式导入。',
                        )}
                      </p>
                    }
                  >
                    <select
                      class="setting-input"
                      aria-label={tr('Browser profile', '浏览器配置')}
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
                <Action onClick={props.onClose}>{tr('Cancel', '取消')}</Action>
                <Action primary disabled={!canSubmit()} onClick={() => void submit()}>
                  {tr('Import', '导入')}
                </Action>
              </div>
            </>
          }
        >
          {(summary) => (
            <>
              <div class="app-connect-note">
                <strong>
                  {tr(
                    `Imported ${summary().imported} cookies for ${summary().site}`,
                    `已为 ${summary().site} 导入 ${summary().imported} 条 Cookie`,
                  )}
                </strong>
                <Show when={summary().skipped > 0 || summary().refused > 0}>
                  <p class="muted">
                    {tr(
                      `Skipped ${summary().skipped} · Refused ${summary().refused}`,
                      `已跳过 ${summary().skipped} 条 · 拒绝 ${summary().refused} 条`,
                    )}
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
                  {tr('Import another', '继续导入')}
                </Action>
                <Action primary onClick={props.onClose}>
                  {tr('Done', '完成')}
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
  const { tr } = usePreferences();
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
    <Modal title={tr('New local CLI token', '新建本机 CLI 令牌')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={createdToken()}
          fallback={
            <>
              <Field
                label={tr('Application or script name', '应用或脚本名称')}
                required
                value={appName()}
                onInput={setAppName}
                placeholder="Raycast / Shell CLI"
              />
              <div class="field">
                <span>{tr('Allowed scopes', '授权范围')}</span>
                <div class="route-day-pills">
                  <For each={ALL_SCOPES}>
                    {(item) => (
                      <button
                        type="button"
                        class="day-pill"
                        aria-pressed={scopes().includes(item.value) ? 'true' : 'false'}
                        onClick={() => toggleScope(item.value)}
                      >
                        {tr(item.labelEn, item.labelZh)}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{tr('Cancel', '取消')}</Action>
                <Action
                  primary
                  disabled={busy() || !appName().trim() || scopes().length === 0}
                  onClick={() => void submit()}
                >
                  {tr('Create token', '生成令牌')}
                </Action>
              </div>
            </>
          }
        >
          <p class="muted">
            {tr(
              'Copy this token now. TideHand stores only its SHA-256 hash and will not show it again.',
              '请立即复制此令牌。搭把手仅保存其 SHA-256 哈希，关闭后不再展示明文。',
            )}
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
                {copied() ? tr('Copied token', '已复制令牌') : tr('Copy token', '复制令牌')}
              </Action>
              <Action onClick={props.onClose}>{tr('Done', '完成')}</Action>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
