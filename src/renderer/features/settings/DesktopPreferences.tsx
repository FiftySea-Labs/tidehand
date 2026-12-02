import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import type { ShortcutOverrides } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';

export interface DesktopSettingsData {
  version: number;
  dataPath: string;
  botWorkspacesRoot?: string;
  notifications: { approval: boolean; completion: boolean; failure: boolean; sound?: boolean; summarize?: boolean };
  behavior?: { keepRunningInBackground: boolean; preventSleepDuringRuns: boolean; remoteChatContentEnabled?: boolean };
  sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
  shortcuts?: ShortcutOverrides;
  loginItem?: { supported: boolean; enabled: boolean; requiresApproval?: boolean };
  scheduleRunning: boolean;
  recoveryPending?: boolean;
}

export function DesktopNotifications() {
  const { t } = usePreferences();
  const settings = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const update = createHostAction();
  const testAction = createHostAction();
  const [testNotice, setTestNotice] = createSignal('');
  const options = [
    {
      key: 'approval',
      label: () => t('desktop.settingsGeneral.approvalAndInputRequests'),
      description: () => t('desktop.settingsGeneral.notifyWhenABotOr'),
    },
    {
      key: 'completion',
      label: () => t('desktop.settingsGeneral.successfulRuns'),
      description: () => t('desktop.settingsGeneral.notifyWhenABotOr2'),
    },
    {
      key: 'failure',
      label: () => t('desktop.settingsGeneral.failedRuns'),
      description: () => t('desktop.settingsGeneral.notifyWhenARunFails'),
    },
    {
      key: 'summarize',
      label: () => t('desktop.settingsGeneral.includeSummarizedResultPreview'),
      description: () => t('desktop.settingsGeneral.showTheEntityNameAnd'),
    },
    {
      key: 'sound',
      label: () => t('desktop.settingsGeneral.playSubtleNotificationSound'),
      description: () => t('desktop.settingsGeneral.playASubtleSystemSound'),
    },
  ] as const;

  function sendTestNotification() {
    setTestNotice('');
    void testAction.execute(
      () => invoke<{ supported: boolean; shown: boolean }>('settings.testNotification', {}),
      (res) => {
        setTestNotice(
          res.shown
            ? t('desktop.settingsGeneral.testNotificationSentCheckMacos')
            : t('desktop.settingsGeneral.systemNotificationsAreUnavailableIn'),
        );
      },
    );
  }

  return (
    <>
      <header class="settings-section-head">
        <h2>{t('desktop.base.notifications')}</h2>
        <Action disabled={testAction.pending()} onClick={sendTestNotification}>
          {testAction.pending()
            ? t('desktop.settingsGeneral.sending')
            : t('desktop.settingsGeneral.sendTestNotification')}
        </Action>
      </header>
      <Loading active={settings.loading()} />
      <ErrorNotice error={settings.error()} onRetry={settings.refresh} />
      <ErrorNotice error={update.error() ?? testAction.error()} />
      <Show when={testNotice()}>
        {(msg) => (
          <p class="muted" role="status">
            {msg()}
          </p>
        )}
      </Show>
      <Show when={settings.data()}>
        {(current) => (
          <div class="settings-rows">
            <For each={options}>
              {(item) => {
                const checked = () => {
                  const val = current().notifications[item.key];
                  return val === undefined ? true : Boolean(val);
                };
                return (
                  <div class="setting-row">
                    <SwitchField
                      label={item.label()}
                      description={item.description()}
                      checked={checked()}
                      disabled={update.pending()}
                      onChange={(nextChecked) =>
                        void update.execute(
                          () =>
                            invoke('settings.updateNotifications', {
                              expectedVersion: current().version,
                              notifications: { ...current().notifications, [item.key]: nextChecked },
                            }),
                          () => settings.refresh(),
                        )
                      }
                    />
                  </div>
                );
              }}
            </For>
          </div>
        )}
      </Show>
    </>
  );
}
