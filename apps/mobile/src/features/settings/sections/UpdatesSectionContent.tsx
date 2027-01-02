import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { HOST_UPDATE_CAPABILITY } from '@tidehand/remote-protocol';
import { useMobileUpdates } from '../../../context/MobileUpdateContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { formatMobileClientBuild, formatRemoteHostBuild } from '../../diagnostics/buildInfo';
import { canManageHostUpdatesOnHost } from '../../security/aclPermissions';
import { isHostUpdateRestarting, useHostUpdateStore } from '../../updates/hostUpdateStore';
import {
  formatApkInstallStageLabel,
  formatMobileUpdateBytes,
  formatMobileUpdateSpeed,
  resolveUpdatesInlineMessage,
  showApplyUpdateFeedbackToast,
  showManualUpdateCheckToast,
} from '../../updates/updateToastFeedback';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSwitchRow,
} from '../components/SettingsPrimitives';

/**
 * Software version, OTA bundle status, resumable Android APK progress controls,
 * manual update check/apply, and auto-OTA preference.
 */
export function UpdatesSectionContent() {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostSummary = useHostSessionStore((s) => s.hostSummary);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostUpdateEntry = useHostUpdateStore((s) => (activeHost?.hostId ? s.byHost[activeHost.hostId] : undefined));
  const canManageHostUpdate =
    Boolean(activeHost?.hostId) &&
    canManageHostUpdatesOnHost(effectiveAcl) &&
    hostCapabilities.has(HOST_UPDATE_CAPABILITY);
  const {
    snapshot: updateSnapshot,
    checkNow: checkMobileUpdates,
    applyUpdate: applyMobileUpdate,
    pauseApkDownload,
    resumeApkDownload,
    restartApkDownload,
    openExternalApkFallback,
    setPreferences: setMobileUpdatePrefs,
  } = useMobileUpdates();

  const clientBuildLabel = formatMobileClientBuild({
    appVersion: updateSnapshot.appVersion,
    buildNumber: updateSnapshot.buildNumber,
    gitCommit: updateSnapshot.gitCommit,
  });
  const otaTagLabel =
    updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch
      ? `${translateMobile(language, 'updateOtaPatch')} ${updateSnapshot.currentUpdateId.slice(0, 8)}`
      : translateMobile(language, 'updateOtaEmbedded');
  const remoteHostBuildLabel = formatRemoteHostBuild(hostSummary);
  const hostAvailableVersion =
    hostUpdateEntry?.state?.downloadedRelease?.version ?? hostUpdateEntry?.state?.availableRelease?.version;
  const hostUpdateBadge = isHostUpdateRestarting(hostUpdateEntry)
    ? tMobile(language, 'mobile.settings.hostUpdateStatusRestartingBadge')
    : hostAvailableVersion
      ? tMobile(language, 'mobile.settings.hostUpdateManageHint', { version: hostAvailableVersion })
      : undefined;
  const inlineStatusMessage = resolveUpdatesInlineMessage(language, updateSnapshot);

  const pendingStore = updateSnapshot.pendingUpdate?.kind === 'store_available' ? updateSnapshot.pendingUpdate : null;
  const isApkDownloading = updateSnapshot.installingApk && updateSnapshot.apkInstallStage === 'downloading';
  const isApkPaused = !updateSnapshot.installingApk && updateSnapshot.apkInstallStage === 'paused';
  const isApkReady = !updateSnapshot.installingApk && updateSnapshot.apkInstallStage === 'ready_to_install';
  const pct = updateSnapshot.apkDownloadProgress ?? 0;
  const totalBytes = updateSnapshot.apkTotalBytes ?? pendingStore?.apkSize ?? null;
  const remainingBytes = totalBytes !== null ? Math.max(0, totalBytes - updateSnapshot.apkDownloadedBytes) : null;
  const speedText = formatMobileUpdateSpeed(updateSnapshot.apkBytesPerSecond);
  const bytesLabel =
    totalBytes !== null && totalBytes > 0
      ? `${formatMobileUpdateBytes(updateSnapshot.apkDownloadedBytes)} / ${formatMobileUpdateBytes(totalBytes)}`
      : updateSnapshot.apkDownloadedBytes > 0
        ? formatMobileUpdateBytes(updateSnapshot.apkDownloadedBytes)
        : '';

  return (
    <View style={styles.stack}>
      <SettingsSection title={tMobile(language, 'mobile.settings.sectionAppInfo')}>
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.clientVersionLabel')}
          value={clientBuildLabel}
          valueTone="text"
        />
        <SettingsInfoRow label={tMobile(language, 'mobile.settings.otaChannelLabel')} value={otaTagLabel} />
        {remoteHostBuildLabel ? (
          canManageHostUpdate ? (
            <SettingsActionRow
              title={tMobile(language, 'mobile.settings.connectedHostVersionLabel')}
              value={hostUpdateBadge ? `${remoteHostBuildLabel} · ${hostUpdateBadge}` : remoteHostBuildLabel}
              tone={hostUpdateBadge ? 'accent' : 'default'}
              onPress={() => router.push('/settings/host')}
              testID="settings.updates.hostVersionAction"
            />
          ) : (
            <SettingsInfoRow
              label={tMobile(language, 'mobile.settings.connectedHostVersionLabel')}
              value={remoteHostBuildLabel}
            />
          )
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={translateMobile(language, 'updateSectionTitle')}
        footer={tMobile(language, 'mobile.settings.updatesFooter')}
        messages={[inlineStatusMessage]}
      >
        {pendingStore && isApkDownloading ? (
          <View style={styles.progressBlock} testID="settings.updates.apkDownloading">
            <View style={styles.progressHead}>
              <Text style={[styles.progressTitle, { color: theme.colors.text }]} numberOfLines={1}>
                {`v${pendingStore.version}`}
              </Text>
              <Text style={[styles.progressMetric, { color: theme.colors.accent }]}>
                {[updateSnapshot.apkDownloadProgress !== null ? `${pct}%` : '', speedText].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
              <View
                style={[
                  styles.progressFill,
                  { backgroundColor: theme.colors.accent, width: `${Math.max(2, Math.min(100, pct))}%` },
                ]}
              />
            </View>
            <View style={styles.progressMeta}>
              <Text style={[styles.progressBytes, { color: theme.colors.muted }]}>{bytesLabel}</Text>
              <Pressable
                onPress={() => void pauseApkDownload()}
                style={[styles.inlineChipBtn, { backgroundColor: theme.colors.quiet }]}
                hitSlop={6}
                testID="settings.updates.apkPause"
              >
                <Text style={[styles.inlineChipText, { color: theme.colors.text }]}>
                  {translateMobile(language, 'updateApkPauseAction')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : pendingStore && isApkPaused ? (
          <>
            <View style={styles.progressBlock} testID="settings.updates.apkPaused">
              <View style={styles.progressHead}>
                <View style={styles.dotLabel}>
                  <View style={[styles.statusDot, { backgroundColor: theme.colors.warningFg }]} />
                  <Text style={[styles.progressTitle, { color: theme.colors.text }]} numberOfLines={1}>
                    {updateSnapshot.apkPauseReason === 'network' && updateSnapshot.apkDownloadProgress !== null
                      ? translateMobile(language, 'updateApkPausedInterrupted', { progress: pct })
                      : translateMobile(language, 'updateApkPaused')}
                  </Text>
                </View>
                {updateSnapshot.apkDownloadProgress !== null ? (
                  <Text style={[styles.progressMetric, { color: theme.colors.warningFg }]}>{`${pct}%`}</Text>
                ) : null}
              </View>
              <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
                <View
                  style={[
                    styles.progressFill,
                    { backgroundColor: theme.colors.warningFg, width: `${Math.max(2, Math.min(100, pct))}%` },
                  ]}
                />
              </View>
              {bytesLabel ? (
                <Text style={[styles.progressBytes, { color: theme.colors.muted }]}>{bytesLabel}</Text>
              ) : null}
            </View>
            <SettingsActionRow
              icon="download"
              title={
                remainingBytes !== null && remainingBytes > 0
                  ? translateMobile(language, 'updateApkResumeRemaining', {
                      remaining: formatMobileUpdateBytes(remainingBytes),
                    })
                  : translateMobile(language, 'updateApkResumeAction')
              }
              tone="accent"
              onPress={() => {
                void resumeApkDownload()
                  .then((result) => showApplyUpdateFeedbackToast(language, result))
                  .catch(() => {});
              }}
              testID="settings.updates.apkResume"
            />
            <SettingsActionRow
              icon="refresh"
              title={translateMobile(language, 'updateApkRestartAction')}
              onPress={() => {
                void restartApkDownload()
                  .then((result) => showApplyUpdateFeedbackToast(language, result))
                  .catch(() => {});
              }}
              testID="settings.updates.apkRestart"
            />
            {updateSnapshot.apkPauseReason === 'network' ? (
              <SettingsActionRow
                icon="globe"
                title={translateMobile(language, 'updateApkBrowserFallback')}
                onPress={() => {
                  void openExternalApkFallback()
                    .then((result) => showApplyUpdateFeedbackToast(language, result))
                    .catch(() => {});
                }}
                testID="settings.updates.apkBrowserFallback"
              />
            ) : null}
          </>
        ) : pendingStore && isApkReady ? (
          <View style={styles.readyRow} testID="settings.updates.apkReady">
            <View style={styles.dotLabel}>
              <View style={[styles.statusDot, { backgroundColor: theme.colors.success }]} />
              <Text style={[styles.progressTitle, { color: theme.colors.text }]} numberOfLines={1}>
                {translateMobile(language, 'updateApkReadyToInstall', { version: pendingStore.version })}
              </Text>
            </View>
            <Pressable
              onPress={() => {
                void applyMobileUpdate()
                  .then((result) => showApplyUpdateFeedbackToast(language, result))
                  .catch(() => {});
              }}
              style={[styles.ctaPillBtn, { backgroundColor: theme.colors.ctaNeutral }]}
              hitSlop={6}
              testID="settings.updates.apkInstallNow"
            >
              <Text style={[styles.ctaPillText, { color: theme.colors.onCtaNeutral }]}>
                {translateMobile(language, 'updateApkInstallNow')}
              </Text>
            </Pressable>
          </View>
        ) : updateSnapshot.pendingUpdate ? (
          <SettingsActionRow
            icon="download"
            title={
              (updateSnapshot.installingApk ? formatApkInstallStageLabel(language, updateSnapshot) : null) ??
              (updateSnapshot.pendingUpdate.kind === 'ota_ready'
                ? translateMobile(language, 'updateRestartNow')
                : `${translateMobile(language, 'updateNowAction')} (v${updateSnapshot.pendingUpdate.version})`)
            }
            tone="accent"
            disabled={updateSnapshot.installingApk}
            onPress={() => {
              void applyMobileUpdate()
                .then((result) => {
                  showApplyUpdateFeedbackToast(language, result);
                })
                .catch(() => {});
            }}
          />
        ) : (
          <SettingsActionRow
            icon="refresh"
            title={
              updateSnapshot.checking
                ? translateMobile(language, 'updateChecking')
                : translateMobile(language, 'updateCheckNow')
            }
            tone="accent"
            disabled={updateSnapshot.checking}
            onPress={() => {
              void checkMobileUpdates()
                .then((next) => {
                  showManualUpdateCheckToast(language, next);
                })
                .catch(() => {});
            }}
          />
        )}

        <SettingsSwitchRow
          title={translateMobile(language, 'updateAutoOtaLabel')}
          value={updateSnapshot.preferences.autoOtaEnabled}
          onValueChange={(next) => {
            void setMobileUpdatePrefs({ autoOtaEnabled: next });
          }}
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  progressBlock: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 8,
  },
  progressHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dotLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  progressTitle: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  progressMetric: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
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
  progressMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  progressBytes: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  inlineChipBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  inlineChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  readyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
  },
  ctaPillBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  ctaPillText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
