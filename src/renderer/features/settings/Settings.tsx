import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { SETTINGS_PLACES, searchSettingsPlaces } from '../../../shared/settings-places';
import { href, settingsGroups, settingsItems, type SettingsPage } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { DiagnosticsSettings } from '../diagnostics/DiagnosticsSettings';
import { UsageSettings } from '../usage/UsageSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { ChannelSettings } from './ChannelSettings';
import { DataBackupSettings } from './DataBackupSettings';
import { DesktopNotifications } from './DesktopPreferences';
import { DictationSettings } from './DictationSettings';
import { GeneralSettings } from './GeneralSettings';
import { McpSettings } from './McpSettings';
import { ModelConnections } from './ModelConnections';
import { ModelRoutes } from './ModelRoutes';
import { ModelRuntimes } from './ModelRuntimes';
import { PermissionSettings } from './PermissionSettings';
import { RemoteSettings } from './RemoteSettings';
import { SetupForm, type SetupKind } from './SetupForm';
import { ShortcutsSettings } from './ShortcutsSettings';
import { SkillSettings } from './SkillSettings';
import { UpdatesAboutSettings } from './UpdatesAboutSettings';
import './settings.css';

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
  const { t } = usePreferences();
  const [filterQuery, setFilterQuery] = createSignal('');

  const matchingKeys = createMemo<Set<string> | null>(() => {
    const q = filterQuery().trim().toLowerCase();
    if (!q) return null;
    const matched = new Set<string>();
    for (const item of settingsItems) {
      const label = t(`desktop.base.${item.key}`).toLowerCase();
      if (label.includes(q) || item.key.includes(q)) {
        matched.add(item.key);
      }
    }
    for (const place of searchSettingsPlaces(q, SETTINGS_PLACES.length)) {
      if (place.id === 'routes' || place.id === 'runtimes') matched.add('models');
      else if (place.id === 'browser') matched.add('mcp');
      else matched.add(place.id);
    }
    return matched;
  });

  const visibleGroups = createMemo(() => {
    const filter = matchingKeys();
    return settingsGroups
      .map((group) => ({
        ...group,
        items: settingsItems.filter((item) => item.group === group.key && (!filter || filter.has(item.key))),
      }))
      .filter((group) => group.items.length > 0);
  });

  return (
    <section class="page settings-page">
      <PageHead title={t('desktop.base.settings')} />
      <div class="settings-layout">
        <nav class="settings-nav" aria-label={t('desktop.base.settings')}>
          <div class="settings-nav-search">
            <Icon name="search" />
            <input
              type="text"
              role="searchbox"
              class="settings-nav-search-input"
              aria-label={t('desktop.base.filterSettings')}
              placeholder={t('desktop.base.filterSettings')}
              value={filterQuery()}
              onInput={(event) => setFilterQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && filterQuery()) {
                  event.preventDefault();
                  setFilterQuery('');
                }
              }}
            />
            <Show when={filterQuery()}>
              <button
                type="button"
                class="settings-nav-search-clear"
                aria-label={t('desktop.settingsGeneral.clearKey')}
                onClick={() => setFilterQuery('')}
              >
                <Icon name="close" />
              </button>
            </Show>
          </div>
          <Show
            when={visibleGroups().length > 0}
            fallback={<p class="muted settings-nav-empty">{t('desktop.base.noMatches')}</p>}
          >
            <For each={visibleGroups()}>
              {(group) => (
                <div class="settings-nav-group" role="group" aria-label={t(group.labelKey)}>
                  <div class="settings-nav-group-label" aria-hidden="true">
                    {t(group.labelKey)}
                  </div>
                  <For each={group.items}>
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
              )}
            </For>
          </Show>
        </nav>
        <div class="settings-content">
          <Switch>
            <Match when={props.page === 'general'}>
              <GeneralSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'appearance'}>
              <AppearanceSettings />
            </Match>
            <Match when={props.page === 'notifications'}>
              <Show when={props.desktop} fallback={<NotificationSettings />}>
                <DesktopNotifications />
              </Show>
            </Match>
            <Match when={props.page === 'shortcuts'}>
              <ShortcutsSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'data'}>
              <DataBackupSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'updates'}>
              <UpdatesAboutSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'diagnostics'}>
              <DiagnosticsSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'models' || props.page === 'routes' || props.page === 'runtimes'}>
              <Show
                when={props.desktop}
                fallback={
                  <>
                    <div class="model-settings-bar">
                      <nav class="model-settings-tabs" aria-label={t('desktop.base.models')}>
                        <a href={href('settings/models')} aria-current={props.page === 'models' ? 'page' : undefined}>
                          {t('desktop.base.providers')}
                        </a>
                        <a
                          href={href('settings/models/routes')}
                          aria-current={props.page === 'routes' ? 'page' : undefined}
                        >
                          {t('desktop.base.routes')}
                        </a>
                        <a
                          href={href('settings/models/runtimes')}
                          aria-current={props.page === 'runtimes' ? 'page' : undefined}
                        >
                          {t('desktop.base.runtimes')}
                        </a>
                      </nav>
                    </div>
                    <Show
                      when={props.page !== 'runtimes'}
                      fallback={<p class="muted">{t('desktop.base.unavailable')}</p>}
                    >
                      <SetupSettings kind={props.page as 'models' | 'routes'} />
                    </Show>
                  </>
                }
              >
                <Switch fallback={<ModelConnections page={props.page === 'routes' ? 'routes' : 'models'} />}>
                  <Match when={props.page === 'routes'}>
                    <ModelRoutes botId={props.botId} routeId={props.routeId} />
                  </Match>
                  <Match when={props.page === 'runtimes'}>
                    <ModelRuntimes />
                  </Match>
                </Switch>
              </Show>
            </Match>
            <Match when={props.page === 'voice'}>
              <DictationSettings />
            </Match>
            <Match when={props.page === 'usage'}>
              <UsageSettings desktop={props.desktop} />
            </Match>
            <Match when={props.desktop && props.page === 'skills'}>
              <SkillSettings />
            </Match>
            <Match when={props.desktop && props.page === 'mcp'}>
              <McpSettings
                initialTab={props.subTab === 'local' ? 'local' : props.subTab === 'connected' ? 'connected' : undefined}
              />
            </Match>
            <Match when={props.desktop && props.page === 'channels'}>
              <ChannelSettings />
            </Match>
            <Match when={props.page === 'remote'}>
              <RemoteSettings desktop={props.desktop} />
            </Match>
            <Match when={props.desktop && props.page === 'permissions'}>
              <PermissionSettings />
            </Match>
            <Match
              when={
                props.page !== 'general' &&
                props.page !== 'appearance' &&
                props.page !== 'notifications' &&
                props.page !== 'shortcuts' &&
                props.page !== 'data' &&
                props.page !== 'updates' &&
                props.page !== 'diagnostics' &&
                props.page !== 'usage' &&
                props.page !== 'voice' &&
                props.page !== 'remote' &&
                props.page !== 'runtimes' &&
                props.page
              }
              keyed
            >
              {(page) => <SetupSettings kind={page} />}
            </Match>
          </Switch>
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
          <SetupForm kind={props.kind} />
        </Modal>
      </Show>
    </>
  );
}
