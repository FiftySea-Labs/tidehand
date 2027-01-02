import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal, Show } from 'solid-js';
import { createHostAction, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import {
  formatUpdateBlockerSummary,
  formatUpdateBytes,
  formatUpdateEta,
  formatUpdateSpeed,
  resolveTargetUpdateVersion,
} from './format';
import type { UpdateStateData, UpdateSucceededUpgradeData } from './types';
import type { UpdateDialogMode } from './update-dialog-store';

export function resolveUpdateErrorText(t: DesktopTranslate, code?: string): string {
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
    case 'UPDATE_DISK_FULL':
      return t('desktop.settingsGeneral.updateDiskFull');
    case 'UPDATE_INSTALL_FAILED':
      return t('desktop.settingsGeneral.updateInstallFailed');
    case 'UPDATE_INVALID_CUSTOM_URL':
      return t('desktop.settingsGeneral.updateInvalidCustomUrl');
    default:
      return t('desktop.settingsGeneral.couldNotCheckForUpdates');
  }
}

export function UpdateDialog(props: {
  state: UpdateStateData;
  mode: UpdateDialogMode;
  whatsNewSnapshot?: UpdateSucceededUpgradeData;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const action = createHostAction();
  const [blockedSummary, setBlockedSummary] = createSignal('');
  const [moveRequired, setMoveRequired] = createSignal(false);

  const isWhatsNew = () => props.mode === 'whats_new' && !resolveTargetUpdateVersion(props.state);
  const effectiveUpgrade = () => props.whatsNewSnapshot ?? props.state.succeededUpgrade;
  const targetVersion = () =>
    isWhatsNew()
      ? (effectiveUpgrade()?.targetVersion ?? props.state.currentVersion)
      : (resolveTargetUpdateVersion(props.state) ?? effectiveUpgrade()?.targetVersion ?? props.state.currentVersion);
  const fromVersion = () =>
    isWhatsNew() ? (effectiveUpgrade()?.fromVersion ?? props.state.currentVersion) : props.state.currentVersion;
  const releaseNotes = () =>
    isWhatsNew()
      ? (effectiveUpgrade()?.notes ?? '')
      : (props.state.downloadedRelease?.notes ?? props.state.availableRelease?.notes ?? '');

  const isDownloading = () => props.state.status === 'downloading' || props.state.status === 'superseding';
  const isPaused = () => props.state.status === 'paused';
  const isDownloaded = () => props.state.status === 'downloaded';
  const isAvailable = () => props.state.status === 'available';
  const isInstalling = () => props.state.status === 'installing' || props.state.pendingRestart?.phase === 'restarting';
  const isDraining = () => props.state.pendingRestart?.phase === 'draining';
  const hasApplicationsBlocker = () =>
    moveRequired() || props.state.blockerReasons.includes('move_to_applications_required');

  function handleCheck() {
    setBlockedSummary('');
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.check', {}),
      () => props.onRefresh(),
    );
  }

  function handleDownload() {
    setBlockedSummary('');
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.download', {}),
      () => props.onRefresh(),
    );
  }

  function handlePauseDownload() {
    void action.execute(
      () => invoke('updates.pauseDownload', {}),
      () => props.onRefresh(),
    );
  }

  function handleResumeDownload() {
    setBlockedSummary('');
    setMoveRequired(false);
    void action.execute(
      () => invoke('updates.resumeDownload', {}),
      () => props.onRefresh(),
    );
  }

  function handleRetry() {
    if (props.state.availableRelease) {
      handleDownload();
    } else {
      handleCheck();
    }
  }

  function handleRestart(force = false) {
    setBlockedSummary('');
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
            setMoveRequired(true);
          } else {
            setBlockedSummary(formatUpdateBlockerSummary(t, props.state, res.reasons));
          }
        }
        return res;
      },
      () => props.onRefresh(),
    );
  }

  function handleScheduleWhenIdle() {
    const version = targetVersion();
    if (!version) return;
    setBlockedSummary('');
    void action.execute(
      () => invoke('updates.scheduleInstallWhenIdle', { expectedVersion: version }),
      () => props.onRefresh(),
    );
  }

  function handleCancelScheduled() {
    void action.execute(
      () => invoke('updates.cancelScheduledInstall', {}),
      () => props.onRefresh(),
    );
  }

  function handleSkipVersion() {
    const version = resolveTargetUpdateVersion(props.state);
    if (!version) {
      props.onClose();
      return;
    }
    void action.execute(
      () => invoke('updates.skipVersion', { version }),
      () => {
        props.onRefresh();
        props.onClose();
      },
    );
  }

  function handleMoveToApplications() {
    void action.execute(
      () => invoke('updates.moveToApplications', {}),
      () => props.onRefresh(),
    );
  }

  function handleOpenReleasePage() {
    void action.execute(() => invoke('updates.openReleasePage', {}));
  }

  const progress = () => props.state.downloadProgress;
  const progressPercent = () => Math.max(0, Math.min(100, Math.round(progress()?.percent ?? 0)));
  const progressSizes = () => {
    const p = progress();
    if (!p || p.totalBytes <= 0) return `${progressPercent()}%`;
    return `${formatUpdateBytes(p.transferredBytes)} / ${formatUpdateBytes(p.totalBytes)}`;
  };
  const progressSpeed = () => {
    const p = progress();
    return p ? formatUpdateSpeed(p.bytesPerSecond) : '';
  };
  const progressEta = () => {
    const p = progress();
    if (!p || p.totalBytes <= 0 || p.bytesPerSecond <= 0) return '';
    const remaining = Math.max(0, p.totalBytes - p.transferredBytes);
    const eta = formatUpdateEta(remaining, p.bytesPerSecond);
    return eta ? t('desktop.settingsGeneral.updateEta', { eta }) : '';
  };
  const resumedChipVisible = () => Boolean((progress()?.resumedFromBytes ?? 0) > 0 && !progress()?.incremental);
  const pausedNoticeText = () => {
    const p = progress();
    const reason = p?.pausedReason ?? 'user';
    if (reason === 'disk_full') {
      return t('desktop.settingsGeneral.updatePausedDiskNotice', { pct: progressPercent() });
    }
    if (reason === 'network') {
      return t('desktop.settingsGeneral.updatePausedNetworkNotice', { pct: progressPercent() });
    }
    return t('desktop.settingsGeneral.updatePausedUserNotice', {
      bytes: formatUpdateBytes(p?.transferredBytes ?? 0),
    });
  };

  return (
    <Modal
      title={
        isWhatsNew() ? t('desktop.settingsGeneral.updateWhatsNewTitle') : t('desktop.settingsGeneral.softwareUpdates')
      }
      class="update-dialog"
      onClose={props.onClose}
    >
      <div class="update-dialog-stack" data-testid="desktop-update-dialog">
        <div class="update-version-row">
          <span>v{fromVersion()}</span>
          <Icon name="next" size="xs" />
          <span class="update-version-target">v{targetVersion()}</span>
        </div>

        <Show when={releaseNotes()}>
          {(notes) => (
            <div class="update-notes-box" data-testid="update-release-notes">
              <MarkdownContent text={notes()} />
            </div>
          )}
        </Show>

        <Show when={isDownloading()}>
          <div class="update-progress-block" data-testid="update-progress-block">
            <div class="update-progress-head">
              <span class="update-progress-label">
                <span>
                  {props.state.status === 'superseding'
                    ? t('desktop.settingsGeneral.downloadingNewerVersion', {
                        version: targetVersion(),
                        pct: '',
                      })
                    : t('desktop.settingsGeneral.downloadingUpdate', { pct: '' })}
                </span>
                <Show when={progress()?.incremental}>
                  <span class="update-incremental-chip" data-testid="update-incremental-chip">
                    {t('desktop.settingsGeneral.updateIncremental')}
                  </span>
                </Show>
                <Show when={resumedChipVisible()}>
                  <span class="update-incremental-chip" data-testid="update-resumed-chip">
                    {t('desktop.settingsGeneral.updateResumableChip')}
                  </span>
                </Show>
              </span>
              <span>{progressSizes()}</span>
            </div>
            <div
              class="update-progress-track"
              role="progressbar"
              aria-valuenow={progressPercent()}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div class="update-progress-fill" style={{ width: `${progressPercent()}%` }} />
            </div>
            <Show when={progressSpeed() || progressEta() || resumedChipVisible()}>
              <div class="update-progress-meta">
                <span>
                  {[
                    progressSpeed(),
                    resumedChipVisible()
                      ? t('desktop.settingsGeneral.updateResumedFrom', {
                          bytes: formatUpdateBytes(progress()?.resumedFromBytes ?? 0),
                        })
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span>{progressEta()}</span>
              </div>
            </Show>
            <Show
              when={
                progress()?.failedOver || (progress()?.source === 'github' && (progress()?.resumedFromBytes ?? 0) > 0)
              }
            >
              <div class="update-rail-notice" data-testid="update-failover-rail">
                <span>{t('desktop.settingsGeneral.updateFailoverGithubNotice')}</span>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={isPaused()}>
          <div class="update-progress-block" data-testid="update-paused-block">
            <div class="update-progress-head">
              <span class="update-progress-label">
                <span class="update-status-dot is-warning" aria-hidden="true" />
                <span>{t('desktop.settingsGeneral.updateDownloadPaused')}</span>
              </span>
              <span>{progressSizes()}</span>
            </div>
            <div
              class="update-progress-track"
              role="progressbar"
              aria-valuenow={progressPercent()}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div class="update-progress-fill is-paused" style={{ width: `${progressPercent()}%` }} />
            </div>
            <div class="update-rail-notice is-warning" data-testid="update-paused-rail">
              <span>{pausedNoticeText()}</span>
            </div>
          </div>
        </Show>

        <Show
          when={isDownloaded() && !isDraining() && !isInstalling() && !blockedSummary() && !hasApplicationsBlocker()}
        >
          <div class="update-status-inline">
            <span class="update-status-dot" aria-hidden="true" />
            <span>{t('desktop.settingsGeneral.versionReadyToInstall', { version: targetVersion() })}</span>
          </div>
        </Show>

        <Show when={isDraining()}>
          <div class="update-rail-notice is-warning" data-testid="update-draining-rail">
            <div class="update-status-inline">
              <span class="update-status-dot is-warning" aria-hidden="true" />
              <span>
                {t('desktop.settingsGeneral.updateWaitingForIdle', {
                  summary: formatUpdateBlockerSummary(t, props.state, props.state.pendingRestart?.waitingReasons),
                })}
              </span>
            </div>
            <div class="update-rail-actions">
              <Action disabled={action.pending()} onClick={handleCancelScheduled}>
                {t('desktop.settingsGeneral.cancelScheduledUpdate')}
              </Action>
              <Action disabled={action.pending()} onClick={() => handleRestart(true)}>
                {t('desktop.settingsGeneral.restartAnyway')}
              </Action>
            </div>
          </div>
        </Show>

        <Show when={blockedSummary() && !isDraining()}>
          <div class="update-rail-notice is-warning" data-testid="update-blocked-rail">
            <span>{t('desktop.settingsGeneral.pausedRestartWaitForWork', { summary: blockedSummary() })}</span>
            <div class="update-rail-actions">
              <Action neutral disabled={action.pending()} onClick={handleScheduleWhenIdle}>
                {t('desktop.settingsGeneral.updateWhenIdle')}
              </Action>
              <Action disabled={action.pending()} onClick={() => handleRestart(true)}>
                {t('desktop.settingsGeneral.restartAnyway')}
              </Action>
            </div>
          </div>
        </Show>

        <Show when={hasApplicationsBlocker()}>
          <div class="update-rail-notice is-warning" data-testid="update-move-apps-rail">
            <span>{t('desktop.settingsGeneral.moveTidehandIntoTheApplications')}</span>
            <div class="update-rail-actions">
              <Action neutral disabled={action.pending()} onClick={handleMoveToApplications}>
                {t('desktop.settingsGeneral.moveToApplications')}
              </Action>
            </div>
          </div>
        </Show>

        <Show when={props.state.status === 'error'}>
          <div class="update-error-card" data-testid="update-error-card">
            <span class="update-error-icon">
              <Icon name="alertCircle" size="sm" />
            </span>
            <span>{resolveUpdateErrorText(t, props.state.errorCode ?? props.state.errorMessage)}</span>
          </div>
        </Show>

        <Show when={action.error()}>
          <ErrorNotice error={action.error()} />
        </Show>

        <div class="update-dialog-footer">
          <Show
            when={
              !isWhatsNew() &&
              (isAvailable() || isDownloaded() || isPaused()) &&
              !isDownloading() &&
              !isInstalling() &&
              !isDraining()
            }
          >
            <Action disabled={action.pending()} onClick={handleSkipVersion} data-testid="update-skip-btn">
              {t('desktop.settingsGeneral.skipThisVersion')}
            </Action>
          </Show>
          <div class="update-dialog-footer-actions">
            <Show when={!isWhatsNew() && isDownloading()}>
              <Action disabled={action.pending()} onClick={handlePauseDownload} data-testid="update-pause-btn">
                {t('desktop.settingsGeneral.pauseDownload')}
              </Action>
            </Show>
            <Action disabled={action.pending()} onClick={props.onClose}>
              {!isWhatsNew() && isDownloading()
                ? t('desktop.settingsGeneral.downloadInBackground')
                : !isWhatsNew() && isDownloaded()
                  ? t('desktop.settingsGeneral.updateLater')
                  : t('desktop.base.close')}
            </Action>
            <Show when={!isWhatsNew() && isPaused() && props.state.nativeSupported}>
              <Action
                neutral
                disabled={action.pending()}
                onClick={handleResumeDownload}
                data-testid="update-resume-btn"
              >
                {t('desktop.settingsGeneral.resumeDownload')}
              </Action>
            </Show>
            <Show when={!isWhatsNew() && isAvailable() && props.state.nativeSupported}>
              <Action neutral disabled={action.pending()} onClick={handleDownload}>
                {t('desktop.settingsGeneral.download')}
              </Action>
            </Show>
            <Show when={!isWhatsNew() && isAvailable() && !props.state.nativeSupported}>
              <Action neutral disabled={action.pending()} onClick={handleOpenReleasePage}>
                {t('desktop.settingsGeneral.viewRelease')}
              </Action>
            </Show>
            <Show
              when={
                !isWhatsNew() &&
                isDownloaded() &&
                props.state.nativeSupported &&
                !isDraining() &&
                !blockedSummary() &&
                !hasApplicationsBlocker()
              }
            >
              <Action
                neutral
                disabled={action.pending() || isInstalling()}
                onClick={() => handleRestart(false)}
                data-testid="update-restart-btn"
              >
                {isInstalling()
                  ? t('desktop.settingsGeneral.restartingToInstall')
                  : t('desktop.settingsGeneral.restartInstall')}
              </Action>
            </Show>
            <Show when={isWhatsNew() && !releaseNotes()}>
              <Action neutral disabled={action.pending()} onClick={handleOpenReleasePage}>
                {t('desktop.settingsGeneral.viewRelease')}
              </Action>
            </Show>
            <Show when={!isWhatsNew() && props.state.status === 'error'}>
              <Action neutral disabled={action.pending()} onClick={handleRetry} data-testid="update-retry-btn">
                {t('desktop.settingsGeneral.retryUpdate')}
              </Action>
            </Show>
          </div>
        </div>
      </div>
    </Modal>
  );
}
