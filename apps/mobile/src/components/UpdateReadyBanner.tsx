import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useMobileUpdates } from '../context/MobileUpdateContext';
import { formatApkInstallStageLabel, showApplyUpdateFeedbackToast } from '../features/updates/updateToastFeedback';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Unobtrusive single-line pill shown only after an OTA update is already downloaded
 * and verified, or when a newer store binary is available / downloading / paused / ready.
 * Suppressed during offline Demo Mode (App Store 2.5.2 compliance).
 */
export function UpdateReadyBanner(props: { language: MobileLanguage }) {
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const { snapshot, applyUpdate, pauseApkDownload, resumeApkDownload, dismissUpdate } = useMobileUpdates();
  const { theme } = useMobileTheme();
  const pending = snapshot.pendingUpdate;
  if (demoMode || !pending) return null;

  const isOta = pending.kind === 'ota_ready';
  const isDownloading = !isOta && snapshot.installingApk && snapshot.apkInstallStage === 'downloading';
  const isPaused = !isOta && !snapshot.installingApk && snapshot.apkInstallStage === 'paused';
  const isReady = !isOta && !snapshot.installingApk && snapshot.apkInstallStage === 'ready_to_install';
  const pct = snapshot.apkDownloadProgress;

  const label = isOta
    ? translateMobile(props.language, 'updateOtaReadyPill')
    : isDownloading && pct !== null
      ? translateMobile(props.language, 'updateDownloadingApk', { progress: pct })
      : isPaused
        ? pct !== null
          ? translateMobile(props.language, 'updateApkPausedInterrupted', { progress: pct })
          : translateMobile(props.language, 'updateApkPaused')
        : isReady
          ? translateMobile(props.language, 'updateApkReadyToInstall', { version: pending.version })
          : translateMobile(props.language, 'updateStoreAvailablePill', { version: pending.version });

  const cta = isDownloading
    ? translateMobile(props.language, 'updateApkPauseAction')
    : isPaused
      ? translateMobile(props.language, 'updateApkResumeAction')
      : isReady
        ? translateMobile(props.language, 'updateApkInstallNow')
        : ((snapshot.installingApk ? formatApkInstallStageLabel(props.language, snapshot) : null) ??
          (isOta
            ? translateMobile(props.language, 'updateRestartNow')
            : translateMobile(props.language, 'updateNowAction')));

  const handlePrimaryPress = () => {
    if (isDownloading) {
      void pauseApkDownload();
      return;
    }
    const op = isPaused ? resumeApkDownload : applyUpdate;
    void op()
      .then((result) => {
        showApplyUpdateFeedbackToast(props.language, result);
      })
      .catch(() => {});
  };

  return (
    <View
      style={[
        styles.pill,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.pill,
        },
      ]}
    >
      <Text style={[styles.label, { color: theme.colors.text }]} numberOfLines={1}>
        {label}
      </Text>
      <Pressable disabled={snapshot.installingApk && !isDownloading} onPress={handlePrimaryPress} hitSlop={8}>
        <Text
          numberOfLines={1}
          style={[
            isReady ? styles.readyCta : styles.cta,
            isReady
              ? { backgroundColor: theme.colors.ctaNeutral, color: theme.colors.onCtaNeutral }
              : { color: theme.colors.accent, opacity: snapshot.installingApk && !isDownloading ? 0.6 : 1 },
          ]}
        >
          {cta}
        </Text>
      </Pressable>
      {!snapshot.installingApk && !isPaused ? (
        <Pressable onPress={() => void dismissUpdate().catch(() => {})} hitSlop={8}>
          <Text style={{ color: theme.colors.muted, fontSize: 13, fontWeight: '500' }}>×</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
    flex: 1,
    fontVariant: ['tabular-nums'],
  },
  cta: {
    fontSize: 13,
    fontWeight: '600',
  },
  readyCta: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    overflow: 'hidden',
  },
});
