import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import {
  HOST_UPDATE_CAPABILITY,
  RemoteProtocolError,
  type HostUpdateBlockerReason,
  type HostUpdateUnsupportedReason,
  type RemoteHostUpdateReadiness,
  type RemoteHostUpdateState,
} from '@tidehand/remote-protocol';
import { mobileToast } from '../../../components/toast/toastStore';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { isOwnerAcl } from '../../security/aclPermissions';
import { isHostUpdateRestarting, useHostUpdateStore } from '../../updates/hostUpdateStore';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  type SettingsSectionMessage,
} from '../components/SettingsPrimitives';

function formatBlockerReasons(
  language: MobileLanguage,
  reasons: readonly HostUpdateBlockerReason[],
  readiness: RemoteHostUpdateReadiness,
): string {
  const parts: string[] = [];
  for (const reason of reasons) {
    switch (reason) {
      case 'active_runs':
        parts.push(
          tMobile(language, 'mobile.settings.hostUpdateBlockerRuns', {
            count: Math.max(1, readiness.activeRunCount),
          }),
        );
        break;
      case 'active_file_transfers':
        parts.push(
          tMobile(language, 'mobile.settings.hostUpdateBlockerTransfers', {
            count: Math.max(1, readiness.activeFileTransferCount),
          }),
        );
        break;
      case 'runtime_download':
        parts.push(
          tMobile(language, 'mobile.settings.hostUpdateBlockerRuntimeDownloads', {
            count: Math.max(1, readiness.activeRuntimeDownloadCount),
          }),
        );
        break;
      case 'active_terminals':
        parts.push(
          tMobile(language, 'mobile.settings.hostUpdateBlockerTerminals', {
            count: Math.max(1, readiness.activeTerminalCount),
          }),
        );
        break;
      case 'browser_takeover':
        parts.push(tMobile(language, 'mobile.settings.hostUpdateBlockerBrowserTakeover'));
        break;
      case 'updater_busy':
        parts.push(tMobile(language, 'mobile.settings.hostUpdateBlockerUpdaterBusy'));
        break;
      case 'move_to_applications_required':
        parts.push(tMobile(language, 'mobile.settings.hostUpdateBlockerMoveToApps'));
        break;
      default:
        break;
    }
  }
  return parts.join(tMobile(language, 'mobile.settings.hostUpdateListSeparator'));
}

function formatUnsupportedMessage(language: MobileLanguage, reason: HostUpdateUnsupportedReason): string {
  switch (reason) {
    case 'dev_build':
      return tMobile(language, 'mobile.settings.hostUpdateUnsupportedDev');
    case 'unsigned_build':
      return tMobile(language, 'mobile.settings.hostUpdateUnsupportedUnsigned');
    case 'move_to_applications_required':
      return tMobile(language, 'mobile.settings.hostUpdateUnsupportedMoveToApps');
    case 'package_manager_managed':
      return tMobile(language, 'mobile.settings.hostUpdateUnsupportedPackageManager');
    default:
      return tMobile(language, 'mobile.settings.hostUpdateUnsupportedPlatform');
  }
}

function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  if (bytesPerSecond < 1024 * 1024) return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

export interface HostUpdateSectionProps {
  /** Monotonic trigger bumped by parent (e.g. HostOverviewCard tap) to open the install flow or refresh. */
  focusTrigger?: number;
}

/**
 * Owner-only remote host app update controls for `/settings/host` (`host-update-v1`).
 * Supports check, live download progress, graceful drain with cancel, two-step install
 * confirmation, and calm post-restart reconnect tracking without nested card boxes.
 */
export function HostUpdateSection({ focusTrigger = 0 }: HostUpdateSectionProps) {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { getHostUpdateState, checkHostUpdates, downloadHostUpdate, installHostUpdate, cancelPendingHostRestart } =
    useRemoteActions();

  const hostId = activeHost?.hostId ?? '';
  const entry = useHostUpdateStore((s) => (hostId ? s.byHost[hostId] : undefined));
  const [submitting, setSubmitting] = useState(false);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const supportsHostUpdate = hostCapabilities.has(HOST_UPDATE_CAPABILITY);
  const restartTracker = entry?.restartTracker ?? null;
  const isRestarting = isHostUpdateRestarting(entry);

  // Sync initial snapshot when online and eligible.
  useEffect(() => {
    if (!hostId || !isOnline || !ownerAccess || !supportsHostUpdate) return;
    void getHostUpdateState();
  }, [focusTrigger, getHostUpdateState, hostId, isOnline, ownerAccess, supportsHostUpdate]);

  // Periodically check the 180s restart timeout while waiting for the host to return.
  useEffect(() => {
    if (!hostId || restartTracker?.status !== 'restarting') return;
    const timer = setInterval(() => {
      useHostUpdateStore.getState().checkTimeouts();
    }, 5_000);
    return () => clearInterval(timer);
  }, [hostId, restartTracker?.status]);

  const executeInstall = useCallback(
    async (expectedVersion: string, mode: 'when_idle' | 'now', confirmForce = false) => {
      setSubmitting(true);
      try {
        const res = await installHostUpdate({ expectedVersion, mode, confirmForce });
        if (res.phase === 'draining') {
          mobileToast.info(
            tMobile(language, 'mobile.settings.hostUpdateDrainingToast', { version: res.targetVersion }),
            { id: 'host-update-action' },
          );
        }
      } catch (error) {
        const code = error instanceof RemoteProtocolError ? error.code : 'UPDATE_INSTALL_FAILED';
        if (code === 'UPDATE_VERSION_CHANGED') {
          mobileToast.warning(tMobile(language, 'mobile.settings.hostUpdateVersionChangedToast'), {
            id: 'host-update-action',
          });
          void getHostUpdateState();
        } else {
          mobileToast.error(tMobile(language, 'mobile.settings.hostUpdateErrorToast', { code }), {
            id: 'host-update-action',
          });
        }
      } finally {
        setSubmitting(false);
      }
    },
    [getHostUpdateState, installHostUpdate, language],
  );

  const promptInstall = useCallback(
    (state: RemoteHostUpdateState) => {
      const targetVersion = state.downloadedRelease?.version ?? state.availableRelease?.version;
      if (!targetVersion) return;
      if (state.readiness.safeToRestart) {
        Alert.alert(
          tMobile(language, 'mobile.settings.hostUpdateConfirmTitle', { version: targetVersion }),
          tMobile(language, 'mobile.settings.hostUpdateConfirmBody', {
            fromVersion: state.currentVersion,
            version: targetVersion,
          }),
          [
            { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.settings.hostUpdateConfirmAction'),
              onPress: () => void executeInstall(targetVersion, 'when_idle', false),
            },
          ],
        );
        return;
      }

      const reasonsLabel = formatBlockerReasons(language, state.readiness.reasons, state.readiness);
      Alert.alert(
        tMobile(language, 'mobile.settings.hostUpdateBusyTitle'),
        tMobile(language, 'mobile.settings.hostUpdateBusyBody', { reasons: reasonsLabel }),
        [
          { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
          {
            text: tMobile(language, 'mobile.settings.hostUpdateBusyWaitAction'),
            onPress: () => void executeInstall(targetVersion, 'when_idle', false),
          },
          {
            text: tMobile(language, 'mobile.settings.hostUpdateBusyForceAction'),
            style: 'destructive',
            onPress: () => {
              Alert.alert(
                tMobile(language, 'mobile.settings.hostUpdateForceConfirmTitle'),
                tMobile(language, 'mobile.settings.hostUpdateForceConfirmBody', { reasons: reasonsLabel }),
                [
                  { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
                  {
                    text: tMobile(language, 'mobile.settings.hostUpdateForceConfirmAction'),
                    style: 'destructive',
                    onPress: () => void executeInstall(targetVersion, 'now', true),
                  },
                ],
              );
            },
          },
        ],
      );
    },
    [executeInstall, language],
  );

  // Strictly hidden for non-owners and legacy hosts (unless showing an active restart transition).
  if (!hostId || !ownerAccess || (!supportsHostUpdate && !restartTracker)) {
    return null;
  }

  const state = entry?.state ?? null;
  const checking = entry?.checking === true || state?.status === 'checking';
  const downloading = state?.status === 'downloading' || state?.status === 'superseding';
  const pendingRestart = state?.pendingRestart ?? null;
  const targetVersion = state?.downloadedRelease?.version ?? state?.availableRelease?.version ?? null;
  const canRemoteInstall =
    Boolean(state) &&
    state!.nativeSupported &&
    state!.unsupportedReason !== 'move_to_applications_required' &&
    Boolean(targetVersion);

  const versionDisplay = state
    ? `v${state.currentVersion}${state.channel === 'beta' ? ' · Beta' : ''}`
    : restartTracker
      ? `v${restartTracker.fromVersion}`
      : '—';

  const messages: SettingsSectionMessage[] = [];
  if (restartTracker?.status === 'timed_out') {
    messages.push({
      text: tMobile(language, 'mobile.settings.hostUpdateStatusTimedOut'),
      tone: 'warning',
      testID: 'settings.hostUpdate.timeoutNotice',
    });
  } else if (state?.unsupportedReason) {
    messages.push({
      text: formatUnsupportedMessage(language, state.unsupportedReason),
      tone: 'warning',
      testID: 'settings.hostUpdate.unsupportedNotice',
    });
  } else if (state?.previousFailedVersion && state.status !== 'installing' && !pendingRestart) {
    messages.push({
      text: tMobile(language, 'mobile.settings.hostUpdatePreviousFailed', {
        version: state.previousFailedVersion,
      }),
      tone: 'danger',
      testID: 'settings.hostUpdate.previousFailedNotice',
    });
  } else if (state?.status === 'up_to_date' && state.lastCheckedAt && !isRestarting) {
    messages.push({
      text: tMobile(language, 'mobile.settings.hostUpdateStatusUpToDate'),
      tone: 'success',
      testID: 'settings.hostUpdate.upToDateNotice',
    });
  } else if (state?.errorCode && !isRestarting) {
    messages.push({
      text: tMobile(language, 'mobile.settings.hostUpdateErrorToast', { code: state.errorCode }),
      tone: 'danger',
      testID: 'settings.hostUpdate.errorNotice',
    });
  }

  const handleCheck = () => {
    void checkHostUpdates().catch((error) => {
      const code = error instanceof RemoteProtocolError ? error.code : 'UPDATE_CHECK_FAILED';
      mobileToast.error(tMobile(language, 'mobile.settings.hostUpdateErrorToast', { code }), {
        id: 'host-update-check',
      });
    });
  };

  const handleDownload = () => {
    setSubmitting(true);
    void downloadHostUpdate()
      .catch((error) => {
        const code = error instanceof RemoteProtocolError ? error.code : 'UPDATE_DOWNLOAD_FAILED';
        mobileToast.error(tMobile(language, 'mobile.settings.hostUpdateErrorToast', { code }), {
          id: 'host-update-download',
        });
      })
      .finally(() => setSubmitting(false));
  };

  const handleCancelPending = () => {
    setSubmitting(true);
    void cancelPendingHostRestart()
      .then((res) => {
        if (res?.cancelled) {
          mobileToast.info(tMobile(language, 'mobile.settings.hostUpdateCancelledToast'), {
            id: 'host-update-cancel',
          });
        }
      })
      .catch((error) => {
        const code = error instanceof RemoteProtocolError ? error.code : 'UPDATE_ALREADY_RESTARTING';
        mobileToast.error(tMobile(language, 'mobile.settings.hostUpdateErrorToast', { code }), {
          id: 'host-update-cancel',
        });
      })
      .finally(() => setSubmitting(false));
  };

  return (
    <SettingsSection
      title={tMobile(language, 'mobile.settings.hostUpdateSectionTitle')}
      messages={messages}
      testID="settings.hostUpdate.section"
    >
      <SettingsInfoRow
        icon="download"
        label={tMobile(language, 'mobile.settings.hostUpdateCurrentVersion')}
        value={versionDisplay}
        valueTone="text"
      />

      {isRestarting && restartTracker ? (
        <View style={styles.statusBlock} testID="settings.hostUpdate.restartingRow">
          <Text style={[styles.statusTitle, { color: theme.colors.accent }]}>
            {tMobile(language, 'mobile.settings.hostUpdateStatusRestarting', {
              version: restartTracker.targetVersion,
            })}
          </Text>
          <Text style={[styles.statusMeta, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.settings.hostUpdateStatusRestartingHint')}
          </Text>
        </View>
      ) : null}

      {!isRestarting && downloading ? (
        <View style={styles.statusBlock} testID="settings.hostUpdate.downloadingRow">
          <View style={styles.progressHeader}>
            <Text style={[styles.statusTitle, { color: theme.colors.text }]} numberOfLines={1}>
              {targetVersion
                ? tMobile(language, 'mobile.settings.hostUpdateStatusDownloading', {
                    version: targetVersion,
                    percent: Math.round(state?.downloadProgress?.percent ?? 0),
                  })
                : tMobile(language, 'mobile.settings.hostUpdateStatusDownloadingSimple', {
                    percent: Math.round(state?.downloadProgress?.percent ?? 0),
                  })}
            </Text>
            {state?.downloadProgress?.bytesPerSecond ? (
              <Text style={[styles.speedText, { color: theme.colors.muted }]}>
                {formatSpeed(state.downloadProgress.bytesPerSecond)}
              </Text>
            ) : null}
          </View>
          <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
            <View
              style={[
                styles.progressFill,
                {
                  backgroundColor: theme.colors.accent,
                  width: `${Math.max(2, Math.min(100, state?.downloadProgress?.percent ?? 0))}%`,
                },
              ]}
            />
          </View>
        </View>
      ) : null}

      {!isRestarting && pendingRestart?.phase === 'draining' && state ? (
        <>
          <View style={styles.statusBlock} testID="settings.hostUpdate.drainingRow">
            <Text style={[styles.statusTitle, { color: theme.colors.warningFg }]}>
              {tMobile(language, 'mobile.settings.hostUpdateStatusDraining', {
                version: pendingRestart.targetVersion,
              })}
            </Text>
            {pendingRestart.waitingReasons.length > 0 ? (
              <Text style={[styles.statusMeta, { color: theme.colors.muted }]}>
                {formatBlockerReasons(language, pendingRestart.waitingReasons, state.readiness)}
              </Text>
            ) : null}
          </View>
          <SettingsActionRow
            icon="x"
            title={tMobile(language, 'mobile.settings.hostUpdateCancelPending')}
            tone="danger"
            disabled={!isOnline || submitting}
            onPress={handleCancelPending}
            testID="settings.hostUpdate.cancelPending"
          />
        </>
      ) : null}

      {!isRestarting && pendingRestart?.phase === 'downloading' ? (
        <SettingsActionRow
          icon="x"
          title={tMobile(language, 'mobile.settings.hostUpdateCancelPending')}
          tone="danger"
          disabled={!isOnline || submitting}
          onPress={handleCancelPending}
          testID="settings.hostUpdate.cancelPendingDownload"
        />
      ) : null}

      {!isRestarting && !pendingRestart && !downloading && targetVersion && canRemoteInstall && state ? (
        <>
          {state.status === 'available' ? (
            <SettingsActionRow
              icon="download"
              title={tMobile(language, 'mobile.settings.hostUpdateDownloadNow', { version: targetVersion })}
              disabled={!isOnline || submitting}
              onPress={handleDownload}
              testID="settings.hostUpdate.download"
            />
          ) : null}
          <SettingsActionRow
            icon="refresh"
            title={tMobile(language, 'mobile.settings.hostUpdateInstallNow', { version: targetVersion })}
            tone="accent"
            disabled={!isOnline || submitting}
            onPress={() => promptInstall(state)}
            testID="settings.hostUpdate.install"
          />
        </>
      ) : null}

      {!isRestarting && !pendingRestart && !downloading && (!targetVersion || !canRemoteInstall) ? (
        <SettingsActionRow
          icon="refresh"
          title={
            checking
              ? tMobile(language, 'mobile.settings.hostUpdateStatusChecking')
              : tMobile(language, 'mobile.settings.hostUpdateCheckNow')
          }
          tone="accent"
          disabled={!isOnline || checking || submitting}
          onPress={handleCheck}
          testID="settings.hostUpdate.check"
        />
      ) : null}

      {restartTracker?.status === 'timed_out' ? (
        <SettingsActionRow
          icon="x"
          title={tMobile(language, 'mobile.settings.hostUpdateDismissNotice')}
          onPress={() => useHostUpdateStore.getState().clearRestartTracker(hostId)}
          testID="settings.hostUpdate.dismissTimeout"
        />
      ) : null}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  statusBlock: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 6,
  },
  progressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  statusTitle: {
    fontSize: 13.5,
    fontWeight: '600',
    flex: 1,
  },
  speedText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  statusMeta: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
});
