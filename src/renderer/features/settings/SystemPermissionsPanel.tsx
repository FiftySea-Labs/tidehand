import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import type {
  SystemPermissionGroup,
  SystemPermissionId,
  SystemPermissionItem,
  SystemPermissionsSnapshot,
  SystemPermissionStatus,
} from '../../../shared/system-permissions';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';

const GROUP_ORDER: readonly SystemPermissionGroup[] = ['essentials', 'apple_apps', 'files_disk', 'desktop_voice'];

const GROUP_TITLE_KEYS: Record<SystemPermissionGroup, DesktopStaticKey> = {
  essentials: 'desktop.settingsGeneral.sysPerm.groupEssentials',
  apple_apps: 'desktop.settingsGeneral.sysPerm.groupAppleApps',
  files_disk: 'desktop.settingsGeneral.sysPerm.groupFilesDisk',
  desktop_voice: 'desktop.settingsGeneral.sysPerm.groupDesktopVoice',
};

const ITEM_TITLE_KEYS: Record<SystemPermissionId, DesktopStaticKey> = {
  notifications: 'desktop.settingsGeneral.sysPerm.item.notifications',
  localNetwork: 'desktop.settingsGeneral.sysPerm.item.localNetwork',
  loginItems: 'desktop.settingsGeneral.sysPerm.item.loginItems',
  calendar: 'desktop.settingsGeneral.sysPerm.item.calendar',
  reminders: 'desktop.settingsGeneral.sysPerm.item.reminders',
  contacts: 'desktop.settingsGeneral.sysPerm.item.contacts',
  automationNotes: 'desktop.settingsGeneral.sysPerm.item.automationNotes',
  automationMail: 'desktop.settingsGeneral.sysPerm.item.automationMail',
  automationMessages: 'desktop.settingsGeneral.sysPerm.item.automationMessages',
  automationSafari: 'desktop.settingsGeneral.sysPerm.item.automationSafari',
  fullDiskAccess: 'desktop.settingsGeneral.sysPerm.item.fullDiskAccess',
  folderDesktop: 'desktop.settingsGeneral.sysPerm.item.folderDesktop',
  folderDocuments: 'desktop.settingsGeneral.sysPerm.item.folderDocuments',
  folderDownloads: 'desktop.settingsGeneral.sysPerm.item.folderDownloads',
  screenRecording: 'desktop.settingsGeneral.sysPerm.item.screenRecording',
  accessibility: 'desktop.settingsGeneral.sysPerm.item.accessibility',
  microphone: 'desktop.settingsGeneral.sysPerm.item.microphone',
};

const ITEM_ICONS: Record<SystemPermissionId, IconName> = {
  notifications: 'bell',
  localNetwork: 'globe',
  loginItems: 'play',
  calendar: 'calendar',
  reminders: 'checklist',
  contacts: 'users',
  automationNotes: 'file',
  automationMail: 'inbox',
  automationMessages: 'chat',
  automationSafari: 'compass',
  fullDiskAccess: 'database',
  folderDesktop: 'folder',
  folderDocuments: 'folder',
  folderDownloads: 'download',
  screenRecording: 'monitor',
  accessibility: 'shield',
  microphone: 'mic',
};

function statusLabelKey(item: SystemPermissionItem): DesktopStaticKey {
  if (item.restartRequired) return 'desktop.settingsGeneral.sysPerm.status.restartRequired';
  switch (item.status) {
    case 'granted':
      return 'desktop.settingsGeneral.sysPerm.status.granted';
    case 'denied':
      return 'desktop.settingsGeneral.sysPerm.status.denied';
    case 'not-determined':
      return 'desktop.settingsGeneral.sysPerm.status.notDetermined';
    case 'not-checked':
      return 'desktop.settingsGeneral.sysPerm.status.notChecked';
    case 'target-not-running':
      return 'desktop.settingsGeneral.sysPerm.status.targetNotRunning';
    case 'provisional':
      return 'desktop.settingsGeneral.sysPerm.status.provisional';
    case 'write-only':
      return 'desktop.settingsGeneral.sysPerm.status.writeOnly';
    case 'restricted':
      return 'desktop.settingsGeneral.sysPerm.status.restricted';
    case 'unsupported':
      return 'desktop.settingsGeneral.sysPerm.status.unsupported';
  }
}

function statusDotTone(item: SystemPermissionItem): 'ok' | 'warn' | 'danger' | 'neutral' {
  if (item.restartRequired) return 'warn';
  if (item.status === 'granted' || item.status === 'provisional' || item.status === 'write-only') return 'ok';
  if (item.status === 'denied' || item.status === 'restricted') return item.attentionNeeded ? 'danger' : 'warn';
  return 'neutral';
}

function canPromptDirectly(status: SystemPermissionStatus, mode: SystemPermissionItem['actionMode']): boolean {
  if (mode === 'settings_only') return false;
  return status === 'not-determined' || status === 'not-checked' || status === 'target-not-running';
}

/**
 * Unified OS System Permissions panel (macOS TCC, Notifications, Disk Access,
 * Apple Apps Automation, Desktop Control, and Voice). Auto-refreshes when the
 * desktop window regains focus after toggling switches in System Settings.
 */
export function SystemPermissionsPanel(props: {
  refreshTrigger?: number;
  onLoadingChange?: (loading: boolean) => void;
}) {
  const { t } = usePreferences();
  const [snapshotData, setSnapshotData] = createSignal<SystemPermissionsSnapshot>();
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<unknown>();
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<unknown>();
  let loadSeq = 0;

  async function loadSnapshot(fresh: boolean): Promise<void> {
    const seq = ++loadSeq;
    setLoading(true);
    setLoadError(undefined);
    try {
      const next = await invoke<SystemPermissionsSnapshot>('systemPermissions.getSnapshot', { fresh });
      if (seq === loadSeq) {
        setSnapshotData(next);
      }
    } catch (err) {
      if (seq === loadSeq) {
        setLoadError(err);
      }
    } finally {
      if (seq === loadSeq) {
        setLoading(false);
      }
    }
  }

  createEffect(
    () => props.refreshTrigger ?? 0,
    (tick) => {
      void loadSnapshot(tick > 0);
    },
  );

  createEffect(
    () => loading(),
    (isLoading) => {
      props.onLoadingChange?.(isLoading);
    },
  );

  createEffect(
    () => true,
    () => {
      const onFocus = () => {
        void loadSnapshot(true);
      };
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    },
  );

  const grouped = createMemo(() => {
    const items = snapshotData()?.items ?? [];
    return GROUP_ORDER.map((group) => ({
      group,
      title: t(GROUP_TITLE_KEYS[group]),
      items: items.filter((item) => item.group === group),
    })).filter((section) => section.items.length > 0);
  });

  async function handleAuthorize(item: SystemPermissionItem) {
    if (busyId()) return;
    setBusyId(item.id);
    setActionError(undefined);
    try {
      await invoke('systemPermissions.request', { id: item.id });
      await loadSnapshot(true);
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function handleOpenSettings(item: SystemPermissionItem) {
    if (busyId()) return;
    setBusyId(`open:${item.id}`);
    setActionError(undefined);
    try {
      await invoke('systemPermissions.openSettings', { area: item.settingsArea });
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function handleRevealApp(item: SystemPermissionItem) {
    if (busyId()) return;
    setBusyId(`reveal:${item.id}`);
    setActionError(undefined);
    try {
      await invoke('systemPermissions.revealApp', {});
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div class="sysperm-panel" data-setting-target="permissions.systemPermissions">
      <Loading active={loading() && !snapshotData()} />
      <ErrorNotice error={loadError() ?? actionError()} onRetry={() => void loadSnapshot(true)} />

      <Show when={snapshotData()}>
        <div class="sysperm-groups">
          <For each={grouped()}>
            {(section) => (
              <section class="sysperm-group">
                <h3 class="sysperm-group-title">{section.title}</h3>
                <div class="sysperm-rows">
                  <For each={section.items}>
                    {(item) => {
                      const promptable = () => canPromptDirectly(item.status, item.actionMode);
                      const isGranted = () => item.status === 'granted' && !item.restartRequired;
                      return (
                        <div class="sysperm-row" data-permission-id={item.id}>
                          <div class="sysperm-row-main">
                            <span class="sysperm-row-icon" aria-hidden="true">
                              <Icon name={ITEM_ICONS[item.id]} size="sm" />
                            </span>
                            <span class="sysperm-row-label">{t(ITEM_TITLE_KEYS[item.id])}</span>
                          </div>

                          <span class="sysperm-status">
                            <span class={`sysperm-dot is-${statusDotTone(item)}`} aria-hidden="true" />
                            <span class="sysperm-status-text">{t(statusLabelKey(item))}</span>
                          </span>

                          <div class="sysperm-row-actions">
                            <Show when={item.supportsRevealApp && !isGranted()}>
                              <button
                                type="button"
                                class="sysperm-subtle-btn"
                                disabled={busyId() !== null}
                                onClick={() => void handleRevealApp(item)}
                              >
                                {t('desktop.settingsGeneral.sysPerm.action.revealApp')}
                              </button>
                            </Show>
                            <Show
                              when={promptable()}
                              fallback={
                                <button
                                  type="button"
                                  class={`sysperm-btn ${!isGranted() && item.attentionNeeded ? 'is-primary' : ''}`}
                                  disabled={busyId() !== null || item.status === 'unsupported'}
                                  onClick={() => void handleOpenSettings(item)}
                                >
                                  <span>{t('desktop.settingsGeneral.sysPerm.action.openSettings')}</span>
                                  <Icon name="arrowUpRight" size="xs" />
                                </button>
                              }
                            >
                              <button
                                type="button"
                                class="sysperm-btn is-primary"
                                disabled={busyId() !== null}
                                onClick={() => void handleAuthorize(item)}
                              >
                                {t('desktop.settingsGeneral.sysPerm.action.authorize')}
                              </button>
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </section>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
