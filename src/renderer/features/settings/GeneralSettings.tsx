import { Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { type Language, usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';
import type { DesktopSettingsData } from './DesktopPreferences';

const LANGUAGE_OPTIONS = [
  { value: 'en' as Language, labelKey: 'common.language.english' as const },
  { value: 'zh-CN' as Language, labelKey: 'common.language.zhCN' as const },
] as const;

export function GeneralSettings(props: { desktop?: boolean }) {
  const { t, language, setLanguage } = usePreferences();
  const data = createHostQuery<DesktopSettingsData>('settings.get', () => (props.desktop ? {} : undefined), true);
  const action = createHostAction();

  function updateBehavior(patch: Partial<{ keepRunningInBackground: boolean; preventSleepDuringRuns: boolean }>) {
    const current = data.data();
    if (!current) return;
    void action.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            keepRunningInBackground: current.behavior?.keepRunningInBackground ?? true,
            preventSleepDuringRuns: current.behavior?.preventSleepDuringRuns ?? true,
            remoteChatContentEnabled: current.behavior?.remoteChatContentEnabled ?? false,
            ...patch,
          },
        }),
      () => data.refresh(),
    );
  }

  function toggleLoginItem(enabled: boolean) {
    void action.execute(
      () => invoke('settings.setLaunchAtLogin', { enabled }),
      () => data.refresh(),
    );
  }

  function openLoginItemsSettings() {
    void action.execute(() => invoke('settings.openLoginItemsSettings', {}));
  }

  return (
    <>
      <h2>{t('desktop.base.general')}</h2>
      <div class="settings-rows">
        <div class="setting-row" data-setting-target="general.language">
          <span>{t('desktop.base.language')}</span>
          <ChoiceGroup
            label={t('desktop.base.language')}
            items={LANGUAGE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
            value={language()}
            onChange={setLanguage}
          />
        </div>
      </div>

      <Show when={props.desktop}>
        <Loading active={data.loading()} />
        <ErrorNotice error={data.error() ?? action.error()} onRetry={data.refresh} />
        <Show when={data.data()}>
          {(settings) => (
            <div class="settings-rows" data-setting-target="general.lifecycle">
              <h3>{t('desktop.settingsGeneral.desktopLifecycle')}</h3>
              <div class="setting-row" data-setting-target="general.keepRunningInBackground">
                <SwitchField
                  label={t('desktop.settingsGeneral.keepRunningInBackground')}
                  description={t('desktop.settingsGeneral.keepsSchedulesImChannelsAnd')}
                  checked={settings().behavior?.keepRunningInBackground ?? true}
                  disabled={action.pending()}
                  onChange={(checked) => updateBehavior({ keepRunningInBackground: checked })}
                />
              </div>
              <div class="setting-row" data-setting-target="general.preventSleepDuringRuns">
                <SwitchField
                  label={t('desktop.settingsGeneral.preventSystemSleepDuringActive')}
                  description={t('desktop.settingsGeneral.allowsTheDisplayToDim')}
                  checked={settings().behavior?.preventSleepDuringRuns ?? true}
                  disabled={action.pending()}
                  onChange={(checked) => updateBehavior({ preventSleepDuringRuns: checked })}
                />
              </div>
              <div class="setting-row" data-setting-target="general.launchAtLogin">
                <SwitchField
                  label={t('desktop.settingsGeneral.launchAtLogin')}
                  description={
                    settings().loginItem?.supported
                      ? t('desktop.settingsGeneral.automaticallyStartTidehandWhenYou')
                      : t('desktop.settingsGeneral.availableInPackagedDesktopBuilds')
                  }
                  checked={settings().loginItem?.enabled ?? false}
                  disabled={!settings().loginItem?.supported || action.pending()}
                  onChange={(checked) => toggleLoginItem(checked)}
                />
              </div>
              <Show when={settings().loginItem?.requiresApproval}>
                <div class="setting-row">
                  <small class="danger-link">{t('desktop.settingsGeneral.loginItemRequiresApproval')}</small>
                  <Action disabled={action.pending()} onClick={openLoginItemsSettings}>
                    {t('desktop.settingsGeneral.openLoginItemsSettings')}
                  </Action>
                </div>
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </>
  );
}
