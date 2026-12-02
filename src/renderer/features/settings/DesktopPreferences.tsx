import { createSignal, For, onCleanup, Show } from 'solid-js';
import type { UpdateChannel, UpdateSourceMode } from '../../../shared/update-policy';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import {
  APP_SHORTCUT_DEFINITIONS,
  eventToShortcutChord,
  formatShortcutDisplay,
  resolveShortcutChord,
  syncShortcutOverrides,
  type AppShortcutId,
  type ShortcutOverrides,
} from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, KeyValues } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';

export interface DesktopSettingsData {
  version: number;
  dataPath: string;
  botWorkspacesRoot?: string;
  notifications: { approval: boolean; completion: boolean; failure: boolean; sound?: boolean; summarize?: boolean };
  behavior?: { keepRunningInBackground: boolean; preventSleepDuringRuns: boolean; remoteChatContentEnabled?: boolean };
  sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
  shortcuts?: ShortcutOverrides;
  loginItem?: { supported: boolean; enabled: boolean };
  scheduleRunning: boolean;
  recoveryPending?: boolean;
}

interface UpdateStateData {
  currentVersion: string;
  status:
    | 'idle'
    | 'checking'
    | 'up_to_date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'superseding'
    | 'installing'
    | 'error'
    | 'unsupported';
  nativeSupported: boolean;
  preferences: {
    sourceMode: UpdateSourceMode;
    customFeedUrl?: string;
    autoCheck: boolean;
    autoDownload: boolean;
    autoInstallOnIdle: boolean;
    channel: UpdateChannel;
  };
  availableRelease?: { version: string; releaseUrl?: string; publishedAt?: string; notes?: string };
  downloadedRelease?: { version: string; releaseUrl?: string; publishedAt?: string; notes?: string };
  downloadProgress?: { percent: number; transferredBytes: number; totalBytes: number; bytesPerSecond: number };
  lastCheckedAt?: number;
  errorMessage?: string;
  errorCode?: string;
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  blockerReasons: string[];
  previousFailedVersion?: string | null;
  autoInstallSuppressed?: boolean;
  requiredUpdate?: { required: boolean; minimumVersion?: string; latestVersion?: string; installUrl?: string };
}

export function DataSettings() {
  const { t, setRemoteChatContentEnabled } = usePreferences();
  const data = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const updates = createHostQuery<UpdateStateData>('updates.getState', () => ({}), true);
  const action = createHostAction();
  const [installGuardNotice, setInstallGuardNotice] = createSignal('');
  const [canForceInstall, setCanForceInstall] = createSignal(false);
  const [recordingId, setRecordingId] = createSignal<AppShortcutId | null>(null);
  const [portabilityNotice, setPortabilityNotice] = createSignal('');
  const [exportTarget, setExportTarget] = createSignal('');
  const botsList = createHostQuery<Array<{ id: string; name: string }>>('bots.list', () => ({}), false);
  const flowsList = createHostQuery<Array<{ id: string; name: string }>>('flows.list', () => ({}), false);

  function stopRecording() {
    setRecordingId(null);
    delete document.body.dataset.shortcutRecording;
  }

  function saveShortcuts(next: ShortcutOverrides) {
    void action.execute(
      () => invoke<DesktopSettingsData>('settings.updateShortcuts', { shortcuts: next }),
      (saved) => {
        syncShortcutOverrides(saved?.shortcuts ?? next);
        data.refresh();
      },
    );
  }

  function startRecording(id: AppShortcutId) {
    setRecordingId(id);
    document.body.dataset.shortcutRecording = 'true';
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        cleanup();
        return;
      }
      const chord = eventToShortcutChord(event);
      if (!chord) return;
      cleanup();
      const current = { ...(data.data()?.shortcuts ?? {}) };
      current[id] = chord;
      saveShortcuts(current);
    };
    const cleanup = () => {
      window.removeEventListener('keydown', onKey, true);
      stopRecording();
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => cleanup());
  }

  async function handleExportZip() {
    const val = exportTarget();
    if (!val) return;
    const [kind, id] = val.split(':') as ['bot' | 'flow', string];
    setPortabilityNotice('');
    void action.execute(async () => {
      const res = await invoke<{ fileName: string; zipBase64: string; name: string }>('portability.exportEntity', {
        kind,
        id,
      });
      const raw = atob(res.zipBase64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = res.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setPortabilityNotice(t('desktop.bots.exported', { fileName: res.fileName }));
    });
  }

  function handleImportZip(file: File | undefined) {
    if (!file) return;
    setPortabilityNotice('');
    void action.execute(async () => {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, Math.min(buf.length, i + 0x8000)));
      }
      const res = await invoke<{ kind: 'bot' | 'flow'; entity: { name: string } }>('portability.importEntity', {
        zipBase64: btoa(bin),
      });
      refreshHostViews();
      botsList.refresh();
      flowsList.refresh();
      setPortabilityNotice(
        t('desktop.settingsGeneral.importedEntity', {
          kind: res.kind === 'bot' ? t('domain.nav.bot') : t('domain.nav.flows'),
          name: res.entity.name,
        }),
      );
    });
  }

  function updateBehavior(
    patch: Partial<{
      keepRunningInBackground: boolean;
      preventSleepDuringRuns: boolean;
      remoteChatContentEnabled: boolean;
    }>,
  ) {
    const current = data.data();
    if (!current) return;
    if (typeof patch.remoteChatContentEnabled === 'boolean') {
      setRemoteChatContentEnabled(patch.remoteChatContentEnabled);
    }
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

  function updatePrefs(
    patch: Partial<{
      autoCheck: boolean;
      autoDownload: boolean;
      autoInstallOnIdle: boolean;
      channel: UpdateChannel;
    }>,
  ) {
    void action.execute(
      () => invoke('updates.setPreferences', patch),
      () => updates.refresh(),
    );
  }

  function checkUpdates() {
    setInstallGuardNotice('');
    setCanForceInstall(false);
    void action.execute(
      () => invoke('updates.check', {}),
      () => updates.refresh(),
    );
  }

  function downloadUpdate() {
    setInstallGuardNotice('');
    void action.execute(
      () => invoke('updates.download', {}),
      () => updates.refresh(),
    );
  }

  function installUpdate(force = false) {
    setInstallGuardNotice('');
    setCanForceInstall(false);
    void action.execute(
      async () => {
        const res = await invoke<{
          started: boolean;
          blocked?: boolean;
          activeRunCount?: number;
          reasons?: string[];
          reason?: string;
        }>('updates.installAndRestart', { force });
        if (res.blocked) {
          if (res.reason === 'UPDATE_MOVE_TO_APPLICATIONS_REQUIRED') {
            setCanForceInstall(false);
            setInstallGuardNotice(t('desktop.settingsGeneral.moveTidehandIntoTheApplications'));
          } else {
            setCanForceInstall(true);
            const parts: string[] = [];
            if ((res.activeRunCount ?? 0) > 0) {
              parts.push(t('desktop.settingsGeneral.activeRunS', { activeRunCount: res.activeRunCount ?? 0 }));
            }
            if (res.reasons?.includes('active_file_transfers')) {
              parts.push(t('desktop.settingsGeneral.activeMobileFileTransfer'));
            }
            if (res.reasons?.includes('runtime_download')) {
              parts.push(t('desktop.settingsGeneral.modelRuntimeDownload'));
            }
            const summary = parts.length > 0 ? parts.join(' · ') : t('desktop.settingsGeneral.activeBackgroundWork');
            setInstallGuardNotice(t('desktop.settingsGeneral.pausedRestartWaitForWork', { summary }));
          }
        }
        return res;
      },
      () => updates.refresh(),
    );
  }

  function updateErrorSummary(code?: string): string {
    switch (code) {
      case 'UPDATE_NOT_PUBLISHED':
        return t('desktop.settingsGeneral.noPublicUpdateHasBeen');
      case 'UPDATE_NETWORK_UNREACHABLE':
        return t('desktop.settingsGeneral.unableToReachTheUpdate');
      case 'UPDATE_CHECK_TIMEOUT':
      case 'UPDATE_DOWNLOAD_TIMEOUT':
        return t('desktop.settingsGeneral.updateRequestTimedOutTry');
      case 'UPDATE_SIGNATURE_INVALID':
        return t('desktop.settingsGeneral.updatePackageSignatureVerificationFailed');
      case 'UPDATE_RATE_LIMITED':
        return t('desktop.settingsGeneral.updateServerRateLimitReached');
      case 'UPDATE_SERVER_ERROR':
        return t('desktop.settingsGeneral.updateServerIsTemporarilyUnavailable');
      case 'UPDATE_DOWNLOAD_FAILED':
        return t('desktop.settingsGeneral.failedToDownloadTheUpdate');
      default:
        return t('desktop.settingsGeneral.couldNotCheckForUpdates');
    }
  }

  function updateStatusLabel(state: UpdateStateData): string {
    switch (state.status) {
      case 'checking':
        return t('desktop.settingsGeneral.checkingForUpdates');
      case 'up_to_date':
        return t('desktop.settingsGeneral.upToDate');
      case 'available':
        return t('desktop.settingsGeneral.versionAvailable', { version: state.availableRelease?.version ?? '' });
      case 'downloading': {
        const pct = state.downloadProgress ? ` ${Math.round(state.downloadProgress.percent)}%` : '';
        return t('desktop.settingsGeneral.downloadingUpdate', { pct });
      }
      case 'superseding': {
        const pct = state.downloadProgress ? ` ${Math.round(state.downloadProgress.percent)}%` : '';
        return t('desktop.settingsGeneral.downloadingNewerVersion', {
          version: state.availableRelease?.version ?? '',
          pct,
        });
      }
      case 'downloaded':
        return t('desktop.settingsGeneral.versionReadyToInstall', {
          version: state.downloadedRelease?.version ?? state.availableRelease?.version ?? '',
        });
      case 'installing':
        return t('desktop.settingsGeneral.restartingToInstall');
      case 'error':
        return t('desktop.settingsGeneral.updateCheckFailed');
      case 'unsupported':
        return t('desktop.settingsGeneral.developmentBuildReadOnlyRelease');
      default:
        return t('desktop.settingsGeneral.ready');
    }
  }

  return (
    <>
      <Loading active={data.loading()} />
      <ErrorNotice error={data.error() ?? updates.error() ?? action.error()} onRetry={data.refresh} />
      <Show when={data.data()}>
        {(settings) => (
          <div class="settings-rows">
            <h3>{t('desktop.settingsGeneral.desktopLifecycle')}</h3>
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsGeneral.keepRunningInBackground')}
                description={t('desktop.settingsGeneral.keepsSchedulesImChannelsAnd')}
                checked={settings().behavior?.keepRunningInBackground ?? true}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ keepRunningInBackground: checked })}
              />
            </div>
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsGeneral.loadRemoteContentInChats')}
                description={t('desktop.settingsGeneral.offByDefaultToPrevent')}
                checked={settings().behavior?.remoteChatContentEnabled ?? false}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ remoteChatContentEnabled: checked })}
              />
            </div>
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsGeneral.preventSystemSleepDuringActive')}
                description={t('desktop.settingsGeneral.allowsTheDisplayToDim')}
                checked={settings().behavior?.preventSleepDuringRuns ?? true}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ preventSleepDuringRuns: checked })}
              />
            </div>
            <div class="setting-row">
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

            <Show when={updates.data()}>
              {(upd) => (
                <>
                  <h3>{t('desktop.settingsGeneral.softwareUpdates')}</h3>
                  <div class="setting-row">
                    <div class="setting-label">
                      <span>{t('desktop.settingsGeneral.version', { currentVersion: upd().currentVersion })}</span>
                      <small class="muted">{updateStatusLabel(upd())}</small>
                    </div>
                    <div class="live-actions">
                      <Action disabled={action.pending() || upd().status === 'checking'} onClick={checkUpdates}>
                        {t('desktop.settingsGeneral.checkNow')}
                      </Action>
                      <Show when={upd().status === 'available' && upd().nativeSupported}>
                        <Action primary disabled={action.pending()} onClick={downloadUpdate}>
                          {t('desktop.settingsGeneral.download')}
                        </Action>
                      </Show>
                      <Show when={upd().status === 'downloaded' && upd().nativeSupported}>
                        <Action primary disabled={action.pending()} onClick={() => installUpdate(false)}>
                          {t('desktop.settingsGeneral.restartInstall')}
                        </Action>
                      </Show>
                      <Show
                        when={
                          (upd().status === 'available' && !upd().nativeSupported) || upd().requiredUpdate?.required
                        }
                      >
                        <Action
                          primary
                          disabled={action.pending()}
                          onClick={() => void action.execute(() => invoke('updates.openReleasePage', {}))}
                        >
                          {t('desktop.settingsGeneral.viewRelease')}
                        </Action>
                      </Show>
                    </div>
                  </div>
                  <Show when={upd().status === 'error'}>
                    <div class="setting-row">
                      <small class="danger-link">{updateErrorSummary(upd().errorCode ?? upd().errorMessage)}</small>
                    </div>
                  </Show>
                  <Show when={upd().previousFailedVersion}>
                    <div class="setting-row">
                      <small class="danger-link">
                        {t('desktop.settingsGeneral.previousRestartToDidNot', {
                          previousFailedVersion: upd().previousFailedVersion ?? '',
                        })}
                      </small>
                    </div>
                  </Show>
                  <Show when={upd().requiredUpdate?.required}>
                    <div class="setting-row">
                      <small class="danger-link">
                        {t('desktop.settingsGeneral.versionOrNewerIsRecommended', {
                          minimumVersion: upd().requiredUpdate?.minimumVersion ?? '',
                        })}
                      </small>
                    </div>
                  </Show>
                  <Show when={installGuardNotice()}>
                    <div class="setting-row">
                      <small class="danger-link">{installGuardNotice()}</small>
                      <Show when={canForceInstall()}>
                        <Action disabled={action.pending()} onClick={() => installUpdate(true)}>
                          {t('desktop.settingsGeneral.restartAnyway')}
                        </Action>
                      </Show>
                    </div>
                  </Show>
                  <div class="setting-row">
                    <SwitchField
                      label={t('desktop.settingsGeneral.checkForUpdatesAutomatically')}
                      checked={upd().preferences.autoCheck}
                      disabled={action.pending()}
                      onChange={(autoCheck) => updatePrefs({ autoCheck })}
                    />
                  </div>
                  <div class="setting-row">
                    <SwitchField
                      label={t('desktop.settingsGeneral.downloadUpdatesInBackground')}
                      checked={upd().preferences.autoDownload}
                      disabled={action.pending()}
                      onChange={(autoDownload) => updatePrefs({ autoDownload })}
                    />
                  </div>
                  <div class="setting-row">
                    <SwitchField
                      label={t('desktop.settingsGeneral.installAutomaticallyWhenIdle')}
                      description={t('desktop.settingsGeneral.onlyRestartsAfter10Minutes')}
                      checked={upd().preferences.autoInstallOnIdle}
                      disabled={action.pending()}
                      onChange={(autoInstallOnIdle) => updatePrefs({ autoInstallOnIdle })}
                    />
                  </div>
                  <div class="setting-row">
                    <span>{t('desktop.settingsGeneral.updateChannel')}</span>
                    <ChoiceGroup
                      label={t('desktop.settingsGeneral.updateChannel')}
                      value={upd().preferences.channel}
                      items={[
                        { value: 'stable', label: t('desktop.settingsGeneral.stable') },
                        { value: 'beta', label: t('desktop.settingsGeneral.beta') },
                      ]}
                      onChange={(channel) => updatePrefs({ channel })}
                    />
                  </div>
                </>
              )}
            </Show>

            <h3>{t('desktop.settingsGeneral.keyboardShortcuts')}</h3>
            <For each={APP_SHORTCUT_DEFINITIONS}>
              {(def) => {
                const currentChord = () => resolveShortcutChord(def.id, settings().shortcuts ?? {});
                const isCustomized = () => Object.hasOwn(settings().shortcuts ?? {}, def.id);
                return (
                  <div class="setting-row">
                    <span>{t(def.labelKey)}</span>
                    <div class="live-actions setting-inline-control">
                      <span class="shortcut-key-pill">
                        {recordingId() === def.id
                          ? t('desktop.settingsGeneral.pressShortcut')
                          : formatShortcutDisplay(currentChord(), t)}
                      </span>
                      <Action disabled={action.pending()} onClick={() => startRecording(def.id)}>
                        {recordingId() === def.id ? t('common.action.cancel') : t('desktop.settingsGeneral.record')}
                      </Action>
                      <Show when={isCustomized()}>
                        <Action
                          disabled={action.pending()}
                          onClick={() => {
                            const next = { ...(settings().shortcuts ?? {}) };
                            delete next[def.id];
                            saveShortcuts(next);
                          }}
                        >
                          {t('desktop.settingsGeneral.reset')}
                        </Action>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </For>
            <Show when={Object.keys(settings().shortcuts ?? {}).length > 0}>
              <div class="setting-row">
                <span class="muted">{t('desktop.settingsGeneral.restoreAllDefaultShortcuts')}</span>
                <Action disabled={action.pending()} onClick={() => saveShortcuts({})}>
                  {t('desktop.settingsGeneral.resetAll')}
                </Action>
              </div>
            </Show>

            <h3>{t('desktop.settingsGeneral.portablePackagesZip')}</h3>
            <RemoteLockBox>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsGeneral.exportBotOrFlow')}</span>
                  <small class="muted">{t('desktop.settingsGeneral.stripsLocalPathsModelIds')}</small>
                </div>
                <div class="live-actions setting-inline-control">
                  <SelectMenu
                    variant="compact"
                    align="end"
                    class="setting-select portable-export-select"
                    ariaLabel={t('desktop.settingsGeneral.selectBotOrFlowTo')}
                    value={exportTarget()}
                    options={[
                      { value: '', label: t('desktop.settingsGeneral.chooseItem') },
                      ...(botsList.data() ?? []).map((b) => ({ value: `bot:${b.id}`, label: `BOT · ${b.name}` })),
                      ...(flowsList.data() ?? []).map((item) => ({
                        value: `flow:${item.id}`,
                        label: `Flow · ${item.name}`,
                      })),
                    ]}
                    onChange={(next) => setExportTarget(next)}
                  />
                  <Action disabled={!exportTarget() || action.pending()} onClick={() => void handleExportZip()}>
                    {t('desktop.settingsGeneral.exportZip')}
                  </Action>
                </div>
              </div>
              <div class="setting-row">
                <span>{t('desktop.settingsGeneral.importZipPackage')}</span>
                <div class="live-actions setting-inline-control">
                  <label class="action">
                    {t('desktop.settingsGeneral.chooseZip')}
                    <input
                      type="file"
                      accept=".zip,application/zip"
                      class="sr-only"
                      onChange={(e) => {
                        handleImportZip(e.currentTarget.files?.[0]);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                </div>
              </div>
            </RemoteLockBox>
            <Show when={portabilityNotice()}>{(msg) => <p class="muted">{msg()}</p>}</Show>

            <h3>{t('desktop.base.localData')}</h3>
            <KeyValues
              items={[
                [t('desktop.base.dataLocation'), settings().dataPath],
                ...(settings().botWorkspacesRoot
                  ? [
                      [t('desktop.settingsGeneral.defaultBotWorkspaces'), settings().botWorkspacesRoot!] as [
                        string,
                        string,
                      ],
                    ]
                  : []),
                [
                  t('desktop.base.schedules'),
                  settings().recoveryPending
                    ? t('desktop.settingsGeneral.waitingForAPreviousLocal')
                    : settings().scheduleRunning
                      ? t('domain.status.running')
                      : t('desktop.base.paused'),
                ],
              ]}
            />
          </div>
        )}
      </Show>
    </>
  );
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
