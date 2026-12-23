import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Loading as SolidLoading,
  Match,
  Show,
  Switch,
} from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { setQueryCacheHostScope } from '../../app/query-cache';
import { href, settingsItems, type SettingsPage } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Loading } from '../../ui/live';
import { SectionErrorBoundary } from '../../ui/SectionErrorBoundary';
import { splitHighlightSegments } from '../search/engine';
import { createSettingsTargetAnchor, navigateToSetting, syncSettingsTargetFromHash } from './search/anchor';
import { buildSettingSearchDocuments, type SettingSearchMatch, searchSettingDocuments } from './search/matcher';
import { isPinyinMatcherReady, preloadPinyinMatcher } from './search/pinyin';
import type { SettingsSearchRuntimeContext } from './search/types';
import type { SetupKind } from './SetupForm';
import './settings.css';
import './settings-overview.css';

const DiagnosticsSettings = lazy(() => import('../diagnostics/DiagnosticsSettings'), { export: 'DiagnosticsSettings' });
const UsageSettings = lazy(() => import('../usage/UsageSettings'), { export: 'UsageSettings' });
const AppearanceSettings = lazy(() => import('./AppearanceSettings'), { export: 'AppearanceSettings' });
const ChannelSettings = lazy(() => import('./ChannelSettings'), { export: 'ChannelSettings' });
const DataBackupSettings = lazy(() => import('./DataBackupSettings'), { export: 'DataBackupSettings' });
const DesktopNotifications = lazy(() => import('./DesktopPreferences'), { export: 'DesktopNotifications' });
const DictationSettings = lazy(() => import('./DictationSettings'), { export: 'DictationSettings' });
const GeneralSettings = lazy(() => import('./GeneralSettings'), { export: 'GeneralSettings' });
const McpSettings = lazy(() => import('./McpSettings'), { export: 'McpSettings' });
const ModelConnections = lazy(() => import('./ModelConnections'), { export: 'ModelConnections' });
const ModelRoutes = lazy(() => import('./ModelRoutes'), { export: 'ModelRoutes' });
const ModelRuntimes = lazy(() => import('./ModelRuntimes'), { export: 'ModelRuntimes' });
const SettingsOverview = lazy(() => import('./overview/SettingsOverview'), { export: 'SettingsOverview' });
const PermissionSettings = lazy(() => import('./PermissionSettings'), { export: 'PermissionSettings' });
const RemoteSettings = lazy(() => import('./RemoteSettings'), { export: 'RemoteSettings' });
const SetupForm = lazy(() => import('./SetupForm'), { export: 'SetupForm' });
const ShortcutsSettings = lazy(() => import('./ShortcutsSettings'), { export: 'ShortcutsSettings' });
const SkillSettings = lazy(() => import('./SkillSettings'), { export: 'SkillSettings' });
const UpdatesAboutSettings = lazy(() => import('./UpdatesAboutSettings'), { export: 'UpdatesAboutSettings' });

const setup = {
  models: { title: 'desktop.base.addConnection', empty: 'desktop.base.noConnections', icon: 'link' },
  routes: { title: 'desktop.base.newRoute', empty: 'desktop.base.noRoutes', icon: 'layers' },
  skills: { title: 'desktop.base.addSkill', empty: 'desktop.base.noSkills', icon: 'sparkles' },
  mcp: { title: 'desktop.base.addServer', empty: 'desktop.base.noServers', icon: 'plug' },
  channels: { title: 'desktop.base.addChannel', empty: 'desktop.base.noChannels', icon: 'chat' },
  permissions: { title: 'desktop.base.addFolder', empty: 'desktop.base.noFolders', icon: 'folder' },
} as const;

export function Settings(props: {
  page: SettingsPage;
  subTab?: string;
  botId?: string;
  routeId?: string;
  desktop?: boolean;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const shortcutOverrides = useShortcutOverrides();
  const [filterQuery, setFilterQuery] = createSignal('');
  const [activeMatchIdx, setActiveMatchIdx] = createSignal(0);
  let contentRef: HTMLDivElement | undefined;

  createSettingsTargetAnchor(() => contentRef);

  createEffect(
    () => true,
    () => {
      syncSettingsTargetFromHash();
      const onHash = () => syncSettingsTargetFromHash();
      window.addEventListener('hashchange', onHash);
      return () => window.removeEventListener('hashchange', onHash);
    },
  );

  const searchCtx = createMemo<SettingsSearchRuntimeContext>(() => ({
    platform:
      typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent) ? 'darwin' : 'web',
    isDesktop: Boolean(props.desktop),
    isRemoteHost: remote.isRemote(),
    canManage: !remote.isRemote(),
  }));

  const searchDocs = createMemo(() => buildSettingSearchDocuments(language(), searchCtx()));

  const itemMatches = createMemo<SettingSearchMatch[]>(() => {
    void isPinyinMatcherReady();
    const q = filterQuery().trim();
    if (!q) return [];
    return searchSettingDocuments(searchDocs(), q, { limit: 14 });
  });

  const hasQuery = () => filterQuery().trim().length > 0;

  createEffect(
    () => itemMatches().length,
    (len) => {
      setActiveMatchIdx((cur) => (len === 0 ? 0 : Math.min(cur, len - 1)));
    },
  );

  function selectMatch(match: SettingSearchMatch) {
    navigateToSetting({
      placeId: match.doc.entry.placeId,
      subTab: match.doc.entry.subTab,
      anchorId: match.doc.entry.anchorId,
      fallbackAnchorId: match.doc.entry.fallbackAnchorId,
      expandSectionId: match.doc.entry.expandSectionId,
    });
    setFilterQuery('');
    setActiveMatchIdx(0);
  }

  const searchShortcutText = createMemo(() =>
    formatShortcutDisplay(resolveShortcutChord('search', shortcutOverrides()), t),
  );

  return (
    <section class="page settings-page">
      <PageHead title={t('desktop.base.settings')} />
      <div class="settings-layout">
        <nav class="settings-nav" aria-label={t('desktop.base.settings')}>
          <div class="settings-nav-search">
            <Icon name="search" size="sm" />
            <input
              type="text"
              role="combobox"
              aria-expanded={hasQuery() ? 'true' : 'false'}
              aria-controls={hasQuery() ? 'settings-nav-item-results' : undefined}
              aria-autocomplete="list"
              aria-activedescendant={
                hasQuery() && itemMatches().length > 0 ? `settings-nav-match-${activeMatchIdx()}` : undefined
              }
              class="settings-nav-search-input"
              aria-label={t('desktop.base.filterSettings')}
              placeholder={t('desktop.base.filterSettings')}
              value={filterQuery()}
              onFocus={() => void preloadPinyinMatcher()}
              onInput={(event) => {
                setFilterQuery(event.currentTarget.value);
                setActiveMatchIdx(0);
              }}
              onKeyDown={(event) => {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape' && filterQuery()) {
                  event.preventDefault();
                  setFilterQuery('');
                  setActiveMatchIdx(0);
                  return;
                }
                const list = itemMatches();
                if (!hasQuery() || list.length === 0) return;
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActiveMatchIdx((cur) => (cur + 1) % list.length);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActiveMatchIdx((cur) => (cur - 1 + list.length) % list.length);
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  const hit = list[activeMatchIdx()] ?? list[0];
                  if (hit) selectMatch(hit);
                }
              }}
            />
            <Show when={filterQuery()}>
              <button
                type="button"
                class="settings-nav-search-clear"
                aria-label={t('desktop.settingsGeneral.clearKey')}
                onClick={() => {
                  setFilterQuery('');
                  setActiveMatchIdx(0);
                }}
              >
                <Icon name="close" size="sm" />
              </button>
            </Show>
          </div>

          <Show
            when={hasQuery()}
            fallback={
              <>
                <div
                  class="settings-nav-group settings-nav-scope-host"
                  role="group"
                  aria-label={
                    remote.isRemote()
                      ? (remote.activeHost()?.hostName ?? t('desktop.settingsOverview.remoteBadge'))
                      : t('desktop.base.settingsScopeThisHost')
                  }
                >
                  <div class="settings-nav-group-label settings-nav-scope-head">
                    <span class="settings-nav-scope-title">
                      {remote.isRemote()
                        ? (remote.activeHost()?.hostName ?? t('desktop.settingsOverview.remoteBadge'))
                        : t('desktop.base.settingsScopeThisHost')}
                    </span>
                    <Show when={remote.isRemote() && props.desktop}>
                      <button
                        type="button"
                        class="settings-nav-scope-escape"
                        onClick={() => {
                          void invoke('remoteClients.selectHost', { hostId: 'local' })
                            .then(() => {
                              setQueryCacheHostScope('local');
                              refreshHostViews();
                            })
                            .catch(() => {});
                        }}
                      >
                        {t('desktop.base.settingsSwitchToLocal')}
                      </button>
                    </Show>
                  </div>
                  <a
                    class="nav-link"
                    href={href('settings/overview')}
                    aria-current={props.page === 'overview' ? 'page' : undefined}
                  >
                    <Icon name="compass" />
                    <span>{t('desktop.base.overview')}</span>
                  </a>
                  <For each={settingsItems.filter((item) => item.scope === 'host')}>
                    {(item) => (
                      <a
                        class="nav-link"
                        href={href(`settings/${item.key}`)}
                        aria-current={
                          props.page === item.key ||
                          ((props.page === 'routes' || props.page === 'runtimes') && item.key === 'models')
                            ? 'page'
                            : undefined
                        }
                      >
                        <Icon name={item.icon} />
                        <span>{t(`desktop.base.${item.key}`)}</span>
                      </a>
                    )}
                  </For>
                </div>

                <div
                  class="settings-nav-group settings-nav-scope-app"
                  role="group"
                  aria-label={t('desktop.base.settingsScopeThisApp')}
                >
                  <div class="settings-nav-group-label" aria-hidden="true">
                    {t('desktop.base.settingsScopeThisApp')}
                  </div>
                  <For each={settingsItems.filter((item) => item.scope === 'app')}>
                    {(item) => (
                      <a
                        class="nav-link"
                        href={href(`settings/${item.key}`)}
                        aria-current={props.page === item.key ? 'page' : undefined}
                      >
                        <Icon name={item.icon} />
                        <span>{t(`desktop.base.${item.key}`)}</span>
                      </a>
                    )}
                  </For>
                </div>
              </>
            }
          >
            <div
              id="settings-nav-item-results"
              role="listbox"
              aria-label={t('desktop.base.filterSettings')}
              class="settings-nav-results"
            >
              <Show
                when={itemMatches().length > 0}
                fallback={<p class="muted settings-nav-empty">{t('desktop.base.noMatches')}</p>}
              >
                <For each={itemMatches()}>
                  {(match, idx) => (
                    <button
                      id={`settings-nav-match-${idx()}`}
                      type="button"
                      role="option"
                      aria-selected={activeMatchIdx() === idx() ? 'true' : 'false'}
                      class="settings-nav-result-row"
                      data-active={activeMatchIdx() === idx() ? 'true' : undefined}
                      onMouseMove={() => {
                        if (activeMatchIdx() !== idx()) setActiveMatchIdx(idx());
                      }}
                      onClick={() => selectMatch(match)}
                    >
                      <span class="settings-nav-result-title">
                        <For each={splitHighlightSegments(match.doc.displayTitle, match.titleHighlights)}>
                          {(seg) => (seg.highlighted ? <mark class="search-mark">{seg.text}</mark> : seg.text)}
                        </For>
                      </span>
                      <span class="muted settings-nav-result-meta">
                        {match.doc.displaySection === match.doc.displayPlace
                          ? match.doc.displayPlace
                          : `${match.doc.displayPlace} · ${match.doc.displaySection}`}
                      </span>
                    </button>
                  )}
                </For>
              </Show>
              <p class="muted settings-nav-search-hint">
                {t('desktop.search.settingsSidebarHint', { shortcut: searchShortcutText() })}
              </p>
            </div>
          </Show>
        </nav>

        <div class="settings-content" ref={contentRef}>
          <Show when={props.page} keyed>
            {(activePage) => (
              <SectionErrorBoundary scope={`settings:${activePage}`} showOverviewLink={activePage !== 'overview'}>
                <SolidLoading fallback={<Loading active />}>
                  <Switch>
                    <Match when={activePage === 'overview'}>
                      <SettingsOverview desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'general'}>
                      <GeneralSettings desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'appearance'}>
                      <AppearanceSettings />
                    </Match>
                    <Match when={activePage === 'notifications'}>
                      <Show when={props.desktop} fallback={<NotificationSettings />}>
                        <DesktopNotifications />
                      </Show>
                    </Match>
                    <Match when={activePage === 'shortcuts'}>
                      <ShortcutsSettings desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'data'}>
                      <DataBackupSettings desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'updates'}>
                      <UpdatesAboutSettings desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'diagnostics'}>
                      <DiagnosticsSettings desktop={props.desktop} />
                    </Match>
                    <Match when={activePage === 'models' || activePage === 'routes' || activePage === 'runtimes'}>
                      <Show
                        when={props.desktop}
                        fallback={
                          <>
                            <div class="model-settings-bar">
                              <nav class="model-settings-tabs" aria-label={t('desktop.base.models')}>
                                <a
                                  href={href('settings/models')}
                                  aria-current={activePage === 'models' ? 'page' : undefined}
                                >
                                  {t('desktop.base.providers')}
                                </a>
                                <a
                                  href={href('settings/models/routes')}
                                  aria-current={activePage === 'routes' ? 'page' : undefined}
                                >
                                  {t('desktop.base.routes')}
                                </a>
                                <a
                                  href={href('settings/models/runtimes')}
                                  aria-current={activePage === 'runtimes' ? 'page' : undefined}
                                >
                                  {t('desktop.base.runtimes')}
                                </a>
                              </nav>
                            </div>
                            <Show
                              when={activePage !== 'runtimes'}
                              fallback={<p class="muted">{t('desktop.base.unavailable')}</p>}
                            >
                              <SetupSettings kind={activePage as 'models' | 'routes'} />
                            </Show>
                          </>
                        }
                      >
                        <Switch fallback={<ModelConnections page={activePage === 'routes' ? 'routes' : 'models'} />}>
                          <Match when={activePage === 'routes'}>
                            <ModelRoutes botId={props.botId} routeId={props.routeId} />
                          </Match>
                          <Match when={activePage === 'runtimes'}>
                            <ModelRuntimes />
                          </Match>
                        </Switch>
                      </Show>
                    </Match>
                    <Match when={activePage === 'voice'}>
                      <DictationSettings />
                    </Match>
                    <Match when={activePage === 'usage'}>
                      <UsageSettings desktop={props.desktop} />
                    </Match>
                    <Match when={props.desktop && activePage === 'skills'}>
                      <SkillSettings />
                    </Match>
                    <Match when={props.desktop && activePage === 'mcp'}>
                      <McpSettings
                        initialTab={
                          props.subTab === 'extensions'
                            ? 'extensions'
                            : props.subTab === 'local'
                              ? 'local'
                              : props.subTab === 'connected'
                                ? 'connected'
                                : undefined
                        }
                      />
                    </Match>
                    <Match when={props.desktop && activePage === 'channels'}>
                      <ChannelSettings />
                    </Match>
                    <Match when={activePage === 'remote'}>
                      <RemoteSettings desktop={props.desktop} />
                    </Match>
                    <Match when={props.desktop && activePage === 'permissions'}>
                      <PermissionSettings
                        initialTab={
                          props.subTab === 'system' ? 'system' : props.subTab === 'grants' ? 'grants' : undefined
                        }
                      />
                    </Match>
                    <Match
                      when={
                        activePage !== 'overview' &&
                        activePage !== 'general' &&
                        activePage !== 'appearance' &&
                        activePage !== 'notifications' &&
                        activePage !== 'shortcuts' &&
                        activePage !== 'data' &&
                        activePage !== 'updates' &&
                        activePage !== 'diagnostics' &&
                        activePage !== 'usage' &&
                        activePage !== 'voice' &&
                        activePage !== 'remote' &&
                        activePage !== 'runtimes' &&
                        activePage
                      }
                      keyed
                    >
                      {(page) => <SetupSettings kind={page} />}
                    </Match>
                  </Switch>
                </SolidLoading>
              </SectionErrorBoundary>
            )}
          </Show>
        </div>
      </div>
    </section>
  );
}

function NotificationSettings() {
  const { t } = usePreferences();
  return (
    <>
      <h2>{t('desktop.base.notifications')}</h2>
      <div class="settings-rows">
        <For each={['desktop.base.desktopNotifications', 'desktop.base.resultPreviews'] as const}>
          {(item) => (
            <div class="setting-row">
              <span>{t(item)}</span>
              <button type="button" class="toggle" role="switch" aria-label={t(item)} aria-checked="false" disabled />
            </div>
          )}
        </For>
      </div>
      <p class="muted">{t('desktop.base.unavailable')}</p>
    </>
  );
}

function SetupSettings(props: { kind: SetupKind }) {
  const { t } = usePreferences();
  const [opened, setOpened] = createSignal(false);
  const data = () => setup[props.kind];
  return (
    <>
      <header class="settings-section-head">
        <h2>{t(`desktop.base.${props.kind}`)}</h2>
        <Action icon="plus" onClick={() => setOpened(true)}>
          {t(data().title)}
        </Action>
      </header>
      <Show when={props.kind === 'permissions'}>
        <div class="settings-rows">
          <h3>{t('desktop.base.localData')}</h3>
          <KeyValues items={[[t('desktop.base.dataLocation'), '~/Library/Application Support/TideHand']]} />
          <h3>{t('desktop.base.authorizedFolders')}</h3>
        </div>
      </Show>
      <Empty icon={data().icon} compact label={t(data().empty)} />
      <Show when={props.kind === 'models'}>
        <div class="settings-rows">
          <div class="setting-row">
            <span>{t('desktop.base.defaultModel')}</span>
            <button type="button" class="action" disabled>
              {t('desktop.base.noModel')}
              <Icon name="down" />
            </button>
          </div>
        </div>
      </Show>
      <Show when={opened()}>
        <Modal title={t(data().title)} onClose={() => setOpened(false)}>
          <SolidLoading>
            <SetupForm kind={props.kind} />
          </SolidLoading>
        </Modal>
      </Show>
    </>
  );
}
