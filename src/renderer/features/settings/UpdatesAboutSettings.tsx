import { createSignal, Show } from 'solid-js';
import {
  formatAppVersion,
  formatVersionWithCommit,
  getInjectedAppVersion,
  getInjectedGitCommit,
  normalizeGitCommit,
  UNKNOWN_GIT_COMMIT,
} from '../../../shared/build-info';
import type { DiagnosticsState } from '../../../shared/diagnostics';
import type { UpdateChannel, UpdateSourceMode } from '../../../shared/update-policy';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, KeyValues } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField, timestamp } from '../../ui/live';
import type { RemoteClientsPublicState, RemoteHostPublicEntry } from '../remote/remote-clients-types';

export interface UpdateStateData {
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

export function UpdatesAboutSettings(props: { desktop?: boolean }) {
  const { t, language } = usePreferences();
  const updates = createHostQuery<UpdateStateData>('updates.getState', () => (props.desktop ? {} : undefined), true);
  const diag = createHostQuery<DiagnosticsState>('diagnostics.getState', () => (props.desktop ? {} : undefined), false);
  const remoteClientsQuery = createHostQuery<RemoteClientsPublicState>(
    'remoteClients.getState',
    () => (props.desktop ? {} : undefined),
    true,
  );
  const action = createHostAction();
  const [installGuardNotice, setInstallGuardNotice] = createSignal('');
  const [canForceInstall, setCanForceInstall] = createSignal(false);
  const [copiedNotice, setCopiedNotice] = createSignal('');

  const activeRemoteHost = (): RemoteHostPublicEntry | undefined => {
    const clients = remoteClientsQuery.data();
    if (!clients || clients.activeHostId === 'local') return undefined;
    return clients.hosts.find((host) => host.hostId === clients.activeHostId);
  };

  function copyBuildIdentifier(text: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedNotice(t('desktop.usage.buildVersionCopied'));
    setTimeout(() => setCopiedNotice(''), 2_000);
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
      case 'UPDATE_MANIFEST_MISSING':
        return t('desktop.settingsGeneral.updateManifestMissing');
      case 'UPDATE_NETWORK_UNREACHABLE':
        return t('desktop.settingsGeneral.unableToReachTheUpdate');
      case 'UPDATE_CHECK_TIMEOUT':
      case 'UPDATE_DOWNLOAD_TIMEOUT':
        return t('desktop.settingsGeneral.updateRequestTimedOutTry');
      case 'UPDATE_SIGNATURE_INVALID':
        return t('desktop.settingsGeneral.updatePackageSignatureVerificationFailed');
      case 'UPDATE_AUTH_REQUIRED':
        return t('desktop.settingsGeneral.updateAuthRequired');
      case 'UPDATE_RATE_LIMITED':
        return t('desktop.settingsGeneral.updateServerRateLimitReached');
      case 'UPDATE_SERVER_ERROR':
        return t('desktop.settingsGeneral.updateServerIsTemporarilyUnavailable');
      case 'UPDATE_DOWNLOAD_FAILED':
        return t('desktop.settingsGeneral.failedToDownloadTheUpdate');
      case 'UPDATE_INSTALL_FAILED':
        return t('desktop.settingsGeneral.updateInstallFailed');
      case 'UPDATE_INVALID_CUSTOM_URL':
        return t('desktop.settingsGeneral.updateInvalidCustomUrl');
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

  const resolvedVersion = () =>
    updates.data()?.currentVersion ?? diag.data()?.appVersion ?? getInjectedAppVersion() ?? '0.1.0';
  const resolvedCommit = () =>
    normalizeGitCommit(diag.data()?.gitCommit) ?? normalizeGitCommit(getInjectedGitCommit()) ?? UNKNOWN_GIT_COMMIT;

  return (
    <>
      <h2>{t('desktop.base.updates')}</h2>
      <div class="settings-rows">
        <div class="settings-section-head">
          <h3>{t('desktop.settingsGeneral.aboutThisApp')}</h3>
          <Show when={copiedNotice()}>
            <span class="muted">{copiedNotice()}</span>
          </Show>
        </div>
        <KeyValues
          items={(() => {
            const cur = diag.data();
            const versionText = formatAppVersion(resolvedVersion());
            const commit = resolvedCommit();
            const copyText = formatVersionWithCommit({ appVersion: resolvedVersion(), gitCommit: commit });
            const platformSuffix = cur ? ` · ${cur.platform}/${cur.arch}` : '';
            const remote = activeRemoteHost();
            const rows: [string, unknown][] = [
              [
                remote ? t('desktop.usage.localClient') : t('desktop.usage.version'),
                <span class="diag-build-value">
                  <span>
                    {versionText}
                    {platformSuffix}
                  </span>
                  <button
                    type="button"
                    class="diag-ref-pill"
                    title={t('desktop.usage.copy', { localBuildCopy: copyText })}
                    onClick={() => copyBuildIdentifier(copyText)}
                  >
                    {commit}
                  </button>
                </span>,
              ],
            ];
            if (remote?.hostVersion) {
              const remoteCommit = normalizeGitCommit(remote.hostCommit) ?? UNKNOWN_GIT_COMMIT;
              const remoteCopy = formatVersionWithCommit({
                appVersion: remote.hostVersion,
                gitCommit: remoteCommit,
              });
              rows.push([
                t('desktop.usage.remoteHost'),
                <span class="diag-build-value">
                  <span>
                    {remote.alias} · {formatAppVersion(remote.hostVersion)}
                  </span>
                  <button
                    type="button"
                    class="diag-ref-pill"
                    title={t('desktop.usage.copy2', { p0: remoteCopy })}
                    onClick={() => copyBuildIdentifier(remoteCopy)}
                  >
                    {remoteCommit}
                  </button>
                </span>,
              ]);
            }
            return rows as [string, string][];
          })()}
        />
      </div>

      <Show when={props.desktop} fallback={<p class="muted">{t('desktop.base.unavailable')}</p>}>
        <Loading active={updates.loading()} />
        <ErrorNotice error={updates.error() ?? action.error()} onRetry={updates.refresh} />
        <Show when={updates.data()}>
          {(upd) => {
            const showViewRelease = () =>
              (upd().status === 'available' && !upd().nativeSupported) ||
              upd().requiredUpdate?.required ||
              (upd().status === 'error' && upd().errorCode === 'UPDATE_MANIFEST_MISSING');
            return (
              <div class="settings-rows">
                <h3 data-setting-target="updates.status">{t('desktop.settingsGeneral.softwareUpdates')}</h3>
                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsGeneral.version', { currentVersion: upd().currentVersion })}</span>
                    <small class="muted">
                      {updateStatusLabel(upd())}
                      <Show when={upd().lastCheckedAt}>
                        {(checkedAt) => (
                          <>
                            {' · '}
                            {t('desktop.settingsGeneral.lastCheckedAt', {
                              time: timestamp(checkedAt(), language()),
                            })}
                          </>
                        )}
                      </Show>
                    </small>
                  </div>
                  <div class="live-actions">
                    <Action
                      disabled={
                        action.pending() ||
                        upd().status === 'checking' ||
                        upd().status === 'downloading' ||
                        upd().status === 'superseding' ||
                        upd().status === 'installing'
                      }
                      onClick={checkUpdates}
                    >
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
                    <Show when={showViewRelease()}>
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
                <div class="setting-row" data-setting-target="updates.autoCheck">
                  <SwitchField
                    label={t('desktop.settingsGeneral.checkForUpdatesAutomatically')}
                    checked={upd().preferences.autoCheck}
                    disabled={action.pending()}
                    onChange={(autoCheck) => updatePrefs({ autoCheck })}
                  />
                </div>
                <div class="setting-row" data-setting-target="updates.autoDownload">
                  <SwitchField
                    label={t('desktop.settingsGeneral.downloadUpdatesInBackground')}
                    description={
                      upd().nativeSupported ? undefined : t('desktop.settingsGeneral.availableInPackagedUpdatesOnly')
                    }
                    checked={upd().nativeSupported ? upd().preferences.autoDownload : false}
                    disabled={!upd().nativeSupported || action.pending()}
                    onChange={(autoDownload) => updatePrefs({ autoDownload })}
                  />
                </div>
                <div class="setting-row" data-setting-target="updates.autoInstall">
                  <SwitchField
                    label={t('desktop.settingsGeneral.installAutomaticallyWhenIdle')}
                    description={
                      upd().nativeSupported
                        ? t('desktop.settingsGeneral.onlyRestartsAfter10Minutes')
                        : t('desktop.settingsGeneral.availableInPackagedUpdatesOnly')
                    }
                    checked={upd().nativeSupported ? upd().preferences.autoInstallOnIdle : false}
                    disabled={!upd().nativeSupported || action.pending()}
                    onChange={(autoInstallOnIdle) => updatePrefs({ autoInstallOnIdle })}
                  />
                </div>
                <div class="setting-row" data-setting-target="updates.channel">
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
                <div class="setting-row">
                  <span>{t('desktop.settingsModels.runtimesUpdatesCrossLink')}</span>
                  <a class="action" href={href('settings/models/runtimes')}>
                    {t('desktop.settingsModels.runtimesOpenCenter')}
                  </a>
                </div>
              </div>
            );
          }}
        </Show>
      </Show>
    </>
  );
}
