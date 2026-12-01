import { createSignal, For, Match, Show, Switch } from 'solid-js';
import { href, settingsItems, type SettingsPage } from '../../app/navigation';
import { usePreferences, type Language } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { AppearanceSettings } from './AppearanceSettings';
import { ChannelSettings } from './ChannelSettings';
import { DesktopNotifications, DataSettings } from './DesktopPreferences';
import { DictationSettings } from './DictationSettings';
import { ModelConnections } from './ModelConnections';
import { ModelRoutes } from './ModelRoutes';
import { PermissionSettings } from './PermissionSettings';
import { RemoteSettings } from './RemoteSettings';
import { McpSettings } from './McpSettings';
import { SkillSettings } from './SkillSettings';
import { SetupForm, type SetupKind } from './SetupForm';
import { UsageSettings } from '../usage/UsageSettings';
import { DiagnosticsSettings } from '../diagnostics/DiagnosticsSettings';
import './settings.css';

const LANGUAGE_OPTIONS = [
  { value: 'en' as Language, labelKey: 'common.language.english' as const },
  { value: 'zh-CN' as Language, labelKey: 'common.language.zhCN' as const },
] as const;
const setup = {
  models: { title: 'addConnection', empty: 'noConnections', icon: 'link' },
  routes: { title: 'newRoute', empty: 'noRoutes', icon: 'layers' },
  skills: { title: 'addSkill', empty: 'noSkills', icon: 'sparkles' },
  mcp: { title: 'addServer', empty: 'noServers', icon: 'plug' },
  channels: { title: 'addChannel', empty: 'noChannels', icon: 'chat' },
  permissions: { title: 'addFolder', empty: 'noFolders', icon: 'folder' },
} as const;

export function Settings(props: {
  page: SettingsPage;
  subTab?: string;
  botId?: string;
  routeId?: string;
  desktop?: boolean;
}) {
  const { t } = usePreferences();

  return (
    <section class="page settings-page">
      <PageHead title={t('settings')} />
      <div class="settings-layout">
        <nav class="settings-nav" aria-label={t('settings')}>
          <For each={settingsItems}>
            {(item) => (
              <a
                class="nav-link"
                href={href(`settings/${item.key}`)}
                aria-current={
                  props.page === item.key || (props.page === 'routes' && item.key === 'models') ? 'page' : undefined
                }
              >
                <Icon name={item.icon} />
                <span>{t(item.key)}</span>
              </a>
            )}
          </For>
        </nav>
        <div class="settings-content">
          <Switch>
            <Match when={props.page === 'general'}>
              <GeneralSettings />
              <Show when={props.desktop}>
                <DataSettings />
              </Show>
            </Match>
            <Match when={props.page === 'appearance'}>
              <AppearanceSettings />
            </Match>
            <Match when={props.page === 'notifications'}>
              <Show when={props.desktop} fallback={<NotificationSettings />}>
                <DesktopNotifications />
              </Show>
            </Match>
            <Match when={props.page === 'diagnostics'}>
              <DiagnosticsSettings desktop={props.desktop} />
            </Match>
            <Match when={props.page === 'models' || props.page === 'routes'}>
              <Show
                when={props.desktop}
                fallback={
                  <>
                    <div class="model-settings-bar">
                      <nav class="model-settings-tabs" aria-label={t('models')}>
                        <a href={href('settings/models')} aria-current={props.page === 'models' ? 'page' : undefined}>
                          {t('providers')}
                        </a>
                        <a
                          href={href('settings/models/routes')}
                          aria-current={props.page === 'routes' ? 'page' : undefined}
                        >
                          {t('routes')}
                        </a>
                      </nav>
                    </div>
                    <SetupSettings kind={props.page as 'models' | 'routes'} />
                  </>
                }
              >
                <Show when={props.page === 'routes'} fallback={<ModelConnections page={props.page} />}>
                  <ModelRoutes botId={props.botId} routeId={props.routeId} />
                </Show>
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
                props.page !== 'diagnostics' &&
                props.page !== 'usage' &&
                props.page !== 'voice' &&
                props.page !== 'remote' &&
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

function GeneralSettings() {
  const { t, i18nT, language, setLanguage } = usePreferences();
  return (
    <>
      <h2>{t('general')}</h2>
      <div class="settings-rows">
        <div class="setting-row">
          <span>{t('language')}</span>
          <ChoiceGroup
            label={t('language')}
            items={LANGUAGE_OPTIONS.map((item) => ({ value: item.value, label: i18nT(item.labelKey) }))}
            value={language()}
            onChange={setLanguage}
          />
        </div>
      </div>
    </>
  );
}

function NotificationSettings() {
  const { t } = usePreferences();
  return (
    <>
      <h2>{t('notifications')}</h2>
      <div class="settings-rows">
        <For each={['desktopNotifications', 'resultPreviews'] as const}>
          {(item) => (
            <div class="setting-row">
              <span>{t(item)}</span>
              <button type="button" class="toggle" role="switch" aria-label={t(item)} aria-checked="false" disabled />
            </div>
          )}
        </For>
      </div>
      <p class="muted">{t('unavailable')}</p>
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
        <h2>{t(props.kind)}</h2>
        <Action icon="plus" onClick={() => setOpened(true)}>
          {t(data().title)}
        </Action>
      </header>
      <Show when={props.kind === 'permissions'}>
        <div class="settings-rows">
          <h3>{t('localData')}</h3>
          <KeyValues items={[[t('dataLocation'), '~/Library/Application Support/TideHand']]} />
          <h3>{t('authorizedFolders')}</h3>
        </div>
      </Show>
      <Empty icon={data().icon} compact label={t(data().empty)} />
      <Show when={props.kind === 'models'}>
        <div class="settings-rows">
          <div class="setting-row">
            <span>{t('defaultModel')}</span>
            <button type="button" class="action" disabled>
              {t('noModel')}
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
