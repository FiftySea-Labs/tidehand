import type React from 'react';
import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useMobileUpdates } from '../context/MobileUpdateContext';
import { setKeyCommandBlocker } from '../features/keyboard/keyCommands';
import { useForcedUpdateTarget } from '../features/updates/forcedUpdateStore';
import {
  formatApkInstallStageLabel,
  formatMobileUpdateBytes,
  formatMobileUpdateSpeed,
  resolveApplyErrorFeedback,
  showApplyUpdateFeedbackToast,
  showManualUpdateCheckToast,
} from '../features/updates/updateToastFeedback';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Root-level memory-only forced-update gate screen.
 * Only renders when `forcedUpdateStore` holds a verified, navigable target.
 * Supports breakpoint resume, pause/resume controls, and cached APK reuse so
 * weak-network users are never trapped at 0%.
 */
export function ForcedUpdateGate(props: { language: MobileLanguage; children: React.ReactNode }) {
  const target = useForcedUpdateTarget();
  const {
    checkNow,
    applyForcedUpdate,
    pauseApkDownload,
    resumeApkDownload,
    restartApkDownload,
    openExternalApkFallback,
    snapshot,
  } = useMobileUpdates();
  const { theme } = useMobileTheme();

  useEffect(() => {
    setKeyCommandBlocker('forcedUpdate', Boolean(target));
    return () => {
      setKeyCommandBlocker('forcedUpdate', false);
    };
  }, [target]);

  if (!target) return <>{props.children}</>;

  const applyFeedback = resolveApplyErrorFeedback(props.language, snapshot.lastApplyErrorCode);
  const isDownloading = snapshot.installingApk && snapshot.apkInstallStage === 'downloading';
  const isPaused = !snapshot.installingApk && snapshot.apkInstallStage === 'paused';
  const isReady = !snapshot.installingApk && snapshot.apkInstallStage === 'ready_to_install';
  const pct = snapshot.apkDownloadProgress ?? 0;
  const totalBytes = snapshot.apkTotalBytes ?? target.apkSize ?? null;
  const remainingBytes = totalBytes !== null ? Math.max(0, totalBytes - snapshot.apkDownloadedBytes) : null;
  const speedText = formatMobileUpdateSpeed(snapshot.apkBytesPerSecond);
  const bytesLabel =
    totalBytes !== null && totalBytes > 0
      ? `${formatMobileUpdateBytes(snapshot.apkDownloadedBytes)} / ${formatMobileUpdateBytes(totalBytes)}`
      : snapshot.apkDownloadedBytes > 0
        ? formatMobileUpdateBytes(snapshot.apkDownloadedBytes)
        : '';

  const primaryLabel = isDownloading
    ? translateMobile(props.language, 'updateApkPauseAction')
    : isPaused
      ? remainingBytes !== null && remainingBytes > 0
        ? translateMobile(props.language, 'updateApkResumeRemaining', {
            remaining: formatMobileUpdateBytes(remainingBytes),
          })
        : translateMobile(props.language, 'updateApkResumeAction')
      : isReady
        ? translateMobile(props.language, 'updateApkInstallNow')
        : ((snapshot.installingApk ? formatApkInstallStageLabel(props.language, snapshot) : null) ??
          translateMobile(props.language, 'updateNowAction'));

  const handlePrimaryPress = () => {
    if (isDownloading) {
      void pauseApkDownload();
      return;
    }
    const op = isPaused ? resumeApkDownload : applyForcedUpdate;
    void op()
      .then((result) => {
        showApplyUpdateFeedbackToast(props.language, result);
      })
      .catch(() => {});
  };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <View style={styles.content}>
        <Text style={[styles.title, { color: theme.colors.text }]}>
          {translateMobile(props.language, 'updateRequiredTitle')}
        </Text>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
          {translateMobile(props.language, 'updateRequiredBody').replace('{version}', target.minimumVersion)}
        </Text>
        {target.notes ? <Text style={[styles.notes, { color: theme.colors.muted }]}>{target.notes}</Text> : null}

        {isDownloading || isPaused ? (
          <View style={styles.progressWrap}>
            <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
              <View
                style={[
                  styles.progressFill,
                  {
                    backgroundColor: isPaused ? theme.colors.warningFg : theme.colors.accent,
                    width: `${Math.max(2, Math.min(100, pct))}%`,
                  },
                ]}
              />
            </View>
            <View style={styles.progressMeta}>
              <Text style={[styles.progressText, { color: theme.colors.muted }]}>
                {[bytesLabel, speedText].filter(Boolean).join(' · ')}
              </Text>
              {snapshot.apkDownloadProgress !== null ? (
                <Text
                  style={[
                    styles.progressText,
                    { color: isPaused ? theme.colors.warningFg : theme.colors.accent, fontWeight: '600' },
                  ]}
                >
                  {`${pct}%`}
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}

        {applyFeedback ? (
          <Text
            style={[
              styles.notes,
              {
                color: applyFeedback.tone === 'warning' ? theme.colors.warningFg : theme.colors.dangerFg,
                fontWeight: '500',
              },
            ]}
          >
            {applyFeedback.message}
          </Text>
        ) : null}

        <Pressable
          disabled={(snapshot.installingApk && !isDownloading) || snapshot.checking}
          onPress={handlePrimaryPress}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: theme.colors.ctaNeutral,
              borderRadius: theme.radius.pill,
              opacity: (snapshot.installingApk && !isDownloading) || snapshot.checking ? 0.7 : 1,
            },
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.colors.onCtaNeutral }]}>{primaryLabel}</Text>
        </Pressable>

        {isPaused ? (
          <View style={styles.pausedSecondaryRow}>
            <Pressable
              onPress={() => {
                void restartApkDownload()
                  .then((result) => showApplyUpdateFeedbackToast(props.language, result))
                  .catch(() => {});
              }}
              style={[styles.secondaryBtn, { borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, fontWeight: '500' }}>
                {translateMobile(props.language, 'updateApkRestartAction')}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                void openExternalApkFallback()
                  .then((result) => showApplyUpdateFeedbackToast(props.language, result))
                  .catch(() => {});
              }}
              style={[styles.secondaryBtn, { borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, fontWeight: '500' }}>
                {translateMobile(props.language, 'updateApkBrowserFallback')}
              </Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            onPress={() => {
              void checkNow()
                .then((next) => {
                  showManualUpdateCheckToast(props.language, next);
                })
                .catch(() => {});
            }}
            disabled={snapshot.checking || snapshot.installingApk}
            style={[styles.secondaryBtn, { borderRadius: theme.radius.pill }]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 13.5, fontWeight: '500' }}>
              {snapshot.checking
                ? translateMobile(props.language, 'updateChecking')
                : translateMobile(props.language, 'retryNow')}
            </Text>
          </Pressable>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', paddingHorizontal: 28 },
  content: { gap: 16, alignItems: 'center' },
  title: { fontSize: 22, fontWeight: '700', textAlign: 'center' },
  body: { fontSize: 15, lineHeight: 22, textAlign: 'center' },
  notes: { fontSize: 13, lineHeight: 19, textAlign: 'center' },
  progressWrap: { width: '100%', gap: 6 },
  progressTrack: { height: 5, borderRadius: 999, overflow: 'hidden', width: '100%' },
  progressFill: { height: '100%', borderRadius: 999 },
  progressMeta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  progressText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  primaryBtn: {
    marginTop: 8,
    paddingHorizontal: 28,
    paddingVertical: 14,
    minWidth: 220,
    alignItems: 'center',
  },
  primaryBtnText: { fontSize: 15, fontWeight: '600' },
  pausedSecondaryRow: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  secondaryBtn: { paddingHorizontal: 14, paddingVertical: 10 },
});
