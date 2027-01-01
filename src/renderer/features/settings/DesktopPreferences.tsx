import type { QuietHoursConfig } from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import type { SleepPreventionMode } from '../../../shared/settings-places';
import type { SystemPermissionsSnapshot } from '../../../shared/system-permissions';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import type { ShortcutOverrides } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';

export interface DesktopSettingsData {
  version: number;
  dataPath: string;
  botWorkspacesRoot?: string;
  notifications: { approval: boolean; completion: boolean; failure: boolean; sound?: boolean; summarize?: boolean };
  quietHours?: QuietHoursConfig;
  behavior?: {
    keepRunningInBackground: boolean;
    preventSleepDuringRuns: boolean;
    sleepPreventionMode?: SleepPreventionMode;
    remoteChatContentEnabled?: boolean;
    sshEnabled?: boolean;
    aiAutoReviewEnabled?: boolean;
    statusIslandEnabled?: boolean;
    statusIslandQuietOnFocusedRoute?: boolean;
    backgroundPreCompaction?: boolean;
    idleSessionAutoArchive?: boolean;
  };
  sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
  shortcuts?: ShortcutOverrides;
  loginItem?: { supported: boolean; enabled: boolean; requiresApproval?: boolean };
  scheduleRunning: boolean;
  recoveryPending?: boolean;
}

export function DesktopNotifications() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const settings = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const sysPerms = createHostQuery<SystemPermissionsSnapshot>('systemPermissions.getSnapshot', () => ({}), true);
  const notificationsDenied = () =>
    sysPerms.data()?.items.some((item) => item.id === 'notifications' && item.status === 'denied') ?? false;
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
        <div class="actions">
          <Show when={!remote.isRemote()}>
            <a class="button" href={href('settings/permissions/system')}>
              {t('desktop.settingsGeneral.sysPerm.action.manageSystemPermissions')}
            </a>
          </Show>
          <Action disabled={testAction.pending()} onClick={sendTestNotification}>
            {testAction.pending()
              ? t('desktop.settingsGeneral.sending')
              : t('desktop.settingsGeneral.sendTestNotification')}
          </Action>
        </div>
      </header>
      <Show when={notificationsDenied()}>
        <div class="sysperm-inline-notice" role="status">
          <span>{t('desktop.settingsGeneral.sysPerm.notificationsBlockedNotice')}</span>
          <Action onClick={() => void invoke('systemPermissions.openSettings', { area: 'notifications' })}>
            {t('desktop.settingsGeneral.sysPerm.action.openSettings')}
          </Action>
        </div>
      </Show>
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
                  <div class="setting-row" data-setting-target={`notifications.${item.key}`}>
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

/**
 * Host-scoped Quiet Hours control (controls proactive check-in & schedule delivery on the active host).
 * Separated from local DesktopNotifications so "This App → Notifications" never mixes local and remote state.
 */
export function HostQuietHoursSection(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const quietHoursQuery = createHostQuery<{ quietHours: QuietHoursConfig; version: number }>(
    'settings.getQuietHours',
    () => (props.desktop ? {} : undefined),
    true,
  );
  const update = createHostAction();

  return (
    <Show when={quietHoursQuery.data()?.quietHours ? quietHoursQuery.data() : undefined}>
      {(qhState) => {
        const saveQuietHours = (patch: Partial<QuietHoursConfig>) => {
          void update.execute(
            () =>
              invoke('settings.setQuietHours', {
                expectedVersion: qhState().version,
                quietHours: { ...qhState().quietHours, ...patch },
              }),
            () => quietHoursQuery.refresh(),
          );
        };
        return (
          <div class="settings-rows" data-setting-target="notifications.quietHours">
            <h3>{t('desktop.operations.quietHours')}</h3>
            <ErrorNotice error={update.error()} />
            <div class="setting-row">
              <SwitchField
                label={t('desktop.operations.quietHours')}
                description={t('desktop.operations.quietHoursEnable')}
                checked={qhState().quietHours.enabled}
                disabled={update.pending()}
                onChange={(enabled) => saveQuietHours({ enabled })}
              />
            </div>
            <Show when={qhState().quietHours.enabled}>
              <div class="setting-row quiet-hours-window-row">
                <label class="quiet-hours-time-field">
                  <span>{t('desktop.operations.quietHoursStart')}</span>
                  <input
                    type="time"
                    value={qhState().quietHours.start}
                    disabled={update.pending()}
                    onChange={(e) => saveQuietHours({ start: e.currentTarget.value })}
                  />
                </label>
                <label class="quiet-hours-time-field">
                  <span>{t('desktop.operations.quietHoursEnd')}</span>
                  <input
                    type="time"
                    value={qhState().quietHours.end}
                    disabled={update.pending()}
                    onChange={(e) => saveQuietHours({ end: e.currentTarget.value })}
                  />
                </label>
              </div>
              <div class="setting-row">
                <SwitchField
                  label={t('desktop.operations.quietHoursAllowUrgent')}
                  checked={qhState().quietHours.allowUrgent}
                  disabled={update.pending()}
                  onChange={(allowUrgent) => saveQuietHours({ allowUrgent })}
                />
              </div>
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
