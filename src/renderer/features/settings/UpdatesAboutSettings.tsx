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
import type { UpdateChannel } from '../../../shared/update-policy';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, ChoiceGroup, KeyValues } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField, timestamp } from '../../ui/live';
import type { RemoteClientsPublicState, RemoteHostPublicEntry } from '../remote/remote-clients-types';
import {
  formatUpdateBlockerSummary,
  formatUpdateBytes,
  formatUpdateEta,
  formatUpdateSpeed,
  resolveTargetUpdateVersion,
} from '../updates/format';
import type { UpdateStateData } from '../updates/types';
import { resolveUpdateErrorText } from '../updates/UpdateDialog';
import { openUpdateDialog } from '../updates/update-dialog-store';

export type { UpdateStateData };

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
  const [moveRequired, setMoveRequired] = createSignal(false);
  const [notesExpanded, setNotesExpanded] = createSignal(false);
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
      installOnQuit: boolean;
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
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.check', {}),
      () => updates.refresh(),
    );
  }

  function downloadUpdate() {
    setInstallGuardNotice('');
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.download', {}),
      () => updates.refresh(),
    );
  }

  function pauseUpdateDownload() {
    void action.execute(
      () => invoke('updates.pauseDownload', {}),
      () => updates.refresh(),
    );
  }

  function resumeUpdateDownload() {
    setInstallGuardNotice('');
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.resumeDownload', {}),
      () => updates.refresh(),
    );
  }

  function installUpdate(force = false) {
    setInstallGuardNotice('');
    setCanForceInstall(false);
    setMoveRequired(false);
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
            setMoveRequired(true);
            setInstallGuardNotice(t('desktop.settingsGeneral.moveTidehandIntoTheApplications'));
          } else {
            setCanForceInstall(true);
            const cur = updates.data();
            const summary = cur
              ? formatUpdateBlockerSummary(t, cur, res.reasons)
              : t('desktop.settingsGeneral.activeBackgroundWork');
            setInstallGuardNotice(t('desktop.settingsGeneral.pausedRestartWaitForWork', { summary }));
          }
        }
        return res;
      },
      () => updates.refresh(),
    );
  }

  function scheduleUpdateWhenIdle() {
    const cur = updates.data();
    const version = cur ? resolveTargetUpdateVersion(cur) : undefined;
    if (!version) return;
    setInstallGuardNotice('');
    setCanForceInstall(false);
    void action.execute(
      () => invoke('updates.scheduleInstallWhenIdle', { expectedVersion: version }),
      () => updates.refresh(),
    );
  }

  function cancelScheduledUpdate() {
    void action.execute(
      () => invoke('updates.cancelScheduledInstall', {}),
      () => updates.refresh(),
    );
  }

  function moveToApplications() {
    void action.execute(
      () => invoke('updates.moveToApplications', {}),
      () => updates.refresh(),
    );
  }

  function updateErrorSummary(code?: string): string {
    return resolveUpdateErrorText(t, code);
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
      case 'paused': {
        const pct = state.downloadProgress ? Math.round(state.downloadProgress.percent) : 0;
        return pct > 0
          ? t('desktop.settingsGeneral.updateDownloadPausedPct', { pct })
          : t('desktop.settingsGeneral.updateDownloadPaused');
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
            const releaseNotes = () => upd().downloadedRelease?.notes ?? upd().availableRelease?.notes ?? '';
            const isDownloading = () => upd().status === 'downloading' || upd().status === 'superseding';
            const isPaused = () => upd().status === 'paused';
            const dlProgress = () => upd().downloadProgress;
            const dlPct = () => Math.max(0, Math.min(100, Math.round(dlProgress()?.percent ?? 0)));
            const isAppsRequired = () =>
              moveRequired() || upd().blockerReasons.includes('move_to_applications_required');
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
                      <Action neutral disabled={action.pending()} onClick={downloadUpdate}>
                        {t('desktop.settingsGeneral.download')}
                      </Action>
                    </Show>
                    <Show when={isDownloading() && upd().nativeSupported}>
                      <Action disabled={action.pending()} onClick={pauseUpdateDownload}>
                        {t('desktop.settingsGeneral.pauseDownload')}
                      </Action>
                    </Show>
                    <Show when={isPaused() && upd().nativeSupported}>
                      <Action neutral disabled={action.pending()} onClick={resumeUpdateDownload}>
                        {t('desktop.settingsGeneral.resumeDownload')}
                      </Action>
                    </Show>
                    <Show
                      when={
                        upd().status === 'downloaded' &&
                        upd().nativeSupported &&
                        !upd().pendingRestart &&
                        !isAppsRequired()
                      }
                    >
                      <Action neutral disabled={action.pending()} onClick={() => installUpdate(false)}>
                        {t('desktop.settingsGeneral.restartInstall')}
                      </Action>
                    </Show>
                    <Show when={releaseNotes()}>
                      <Action disabled={action.pending()} onClick={() => setNotesExpanded((v) => !v)}>
                        {notesExpanded()
                          ? t('desktop.settingsGeneral.hideReleaseNotes')
                          : t('desktop.settingsGeneral.viewReleaseNotes')}
                      </Action>
                    </Show>
                    <Show
                      when={upd().status === 'available' || upd().status === 'downloaded' || upd().status === 'paused'}
                    >
                      <Action disabled={action.pending()} onClick={() => openUpdateDialog('update')}>
                        {t('desktop.settingsGeneral.updateOpenDetails')}
                      </Action>
                    </Show>
                    <Show when={showViewRelease()}>
                      <Action
                        neutral
                        disabled={action.pending()}
                        onClick={() => void action.execute(() => invoke('updates.openReleasePage', {}))}
                      >
                        {t('desktop.settingsGeneral.viewRelease')}
                      </Action>
                    </Show>
                  </div>
                </div>
                <Show when={isDownloading() || isPaused()}>
                  <div class="setting-row">
                    <div class="update-progress-block update-settings-progress" data-testid="settings-update-progress">
                      <div class="update-progress-head">
                        <span class="update-progress-label">
                          <span>{dlPct()}%</span>
                          <Show when={dlProgress()?.incremental}>
                            <span class="update-incremental-chip">
                              {t('desktop.settingsGeneral.updateIncremental')}
                            </span>
                          </Show>
                          <Show when={(dlProgress()?.resumedFromBytes ?? 0) > 0 && !dlProgress()?.incremental}>
                            <span class="update-incremental-chip">
                              {t('desktop.settingsGeneral.updateResumableChip')}
                            </span>
                          </Show>
                        </span>
                        <span>
                          {dlProgress() && dlProgress()!.totalBytes > 0
                            ? `${formatUpdateBytes(dlProgress()!.transferredBytes)} / ${formatUpdateBytes(dlProgress()!.totalBytes)}`
                            : `${dlPct()}%`}
                        </span>
                      </div>
                      <div
                        class="update-progress-track"
                        role="progressbar"
                        aria-valuenow={dlPct()}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          class={`update-progress-fill${isPaused() ? ' is-paused' : ''}`}
                          style={{ width: `${dlPct()}%` }}
                        />
                      </div>
                      <Show
                        when={
                          !isPaused() && dlProgress() && dlProgress()!.bytesPerSecond > 0 ? dlProgress() : undefined
                        }
                      >
                        {(p) => {
                          const eta = () =>
                            p().totalBytes > 0
                              ? formatUpdateEta(Math.max(0, p().totalBytes - p().transferredBytes), p().bytesPerSecond)
                              : '';
                          return (
                            <div class="update-progress-meta">
                              <span>{formatUpdateSpeed(p().bytesPerSecond)}</span>
                              <Show when={eta()}>
                                <span>{t('desktop.settingsGeneral.updateEta', { eta: eta() })}</span>
                              </Show>
                            </div>
                          );
                        }}
                      </Show>
                    </div>
                  </div>
                </Show>
                <Show when={notesExpanded() && releaseNotes()}>
                  {(notes) => (
                    <div class="setting-row">
                      <div class="update-notes-box update-settings-notes" data-testid="settings-update-notes">
                        <MarkdownContent text={notes()} />
                      </div>
                    </div>
                  )}
                </Show>
                <Show when={upd().pendingRestart?.phase === 'draining'}>
                  <div class="setting-row" data-testid="settings-update-draining">
                    <div class="update-rail-notice is-warning">
                      <span>
                        {t('desktop.settingsGeneral.updateWaitingForIdle', {
                          summary: formatUpdateBlockerSummary(t, upd(), upd().pendingRestart?.waitingReasons),
                        })}
                      </span>
                      <div class="update-rail-actions">
                        <Action disabled={action.pending()} onClick={cancelScheduledUpdate}>
                          {t('desktop.settingsGeneral.cancelScheduledUpdate')}
                        </Action>
                        <Action disabled={action.pending()} onClick={() => installUpdate(true)}>
                          {t('desktop.settingsGeneral.restartAnyway')}
                        </Action>
                      </div>
                    </div>
                  </div>
                </Show>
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
                <Show when={isAppsRequired()}>
                  <div class="setting-row" data-testid="settings-update-move-apps">
                    <small class="danger-link">{t('desktop.settingsGeneral.moveTidehandIntoTheApplications')}</small>
                    <Action neutral disabled={action.pending()} onClick={moveToApplications}>
                      {t('desktop.settingsGeneral.moveToApplications')}
                    </Action>
                  </div>
                </Show>
                <Show when={installGuardNotice() && !isAppsRequired()}>
                  <div class="setting-row">
                    <small class="danger-link">{installGuardNotice()}</small>
                    <Show when={canForceInstall()}>
                      <div class="live-actions">
                        <Action neutral disabled={action.pending()} onClick={scheduleUpdateWhenIdle}>
                          {t('desktop.settingsGeneral.updateWhenIdle')}
                        </Action>
                        <Action disabled={action.pending()} onClick={() => installUpdate(true)}>
                          {t('desktop.settingsGeneral.restartAnyway')}
                        </Action>
                      </div>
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
                <div class="setting-row" data-setting-target="updates.installOnQuit">
                  <SwitchField
                    label={t('desktop.settingsGeneral.installAutomaticallyWhenQuitting')}
                    description={
                      upd().nativeSupported
                        ? t('desktop.settingsGeneral.installAutomaticallyWhenQuittingDesc')
                        : t('desktop.settingsGeneral.availableInPackagedUpdatesOnly')
                    }
                    checked={upd().nativeSupported ? upd().preferences.installOnQuit : false}
                    disabled={!upd().nativeSupported || action.pending()}
                    onChange={(installOnQuit) => updatePrefs({ installOnQuit })}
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
