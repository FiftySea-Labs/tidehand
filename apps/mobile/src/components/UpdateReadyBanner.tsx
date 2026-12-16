import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useMobileUpdates } from '../context/MobileUpdateContext';
import { formatApkInstallStageLabel, showApplyUpdateFeedbackToast } from '../features/updates/updateToastFeedback';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Unobtrusive single-line pill shown only after an OTA update is already downloaded
 * and verified, or when a newer store binary is available.
 * Suppressed during offline Demo Mode (App Store 2.5.2 compliance).
 */
export function UpdateReadyBanner(props: { language: MobileLanguage }) {
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const { snapshot, applyUpdate, dismissUpdate } = useMobileUpdates();
  const { theme } = useMobileTheme();
  const pending = snapshot.pendingUpdate;
  if (demoMode || !pending) return null;

  const isOta = pending.kind === 'ota_ready';
  const label = isOta
    ? translateMobile(props.language, 'updateOtaReadyPill')
    : translateMobile(props.language, 'updateStoreAvailablePill', { version: pending.version });
  const cta =
    (snapshot.installingApk ? formatApkInstallStageLabel(props.language, snapshot) : null) ??
    (isOta ? translateMobile(props.language, 'updateRestartNow') : translateMobile(props.language, 'updateNowAction'));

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
      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500', flex: 1 }} numberOfLines={1}>
        {label}
      </Text>
      <Pressable
        disabled={snapshot.installingApk}
        onPress={() =>
          void applyUpdate()
            .then((result) => {
              showApplyUpdateFeedbackToast(props.language, result);
            })
            .catch(() => {})
        }
        hitSlop={8}
      >
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.accent,
            fontSize: 13,
            fontWeight: '600',
            opacity: snapshot.installingApk ? 0.6 : 1,
          }}
        >
          {cta}
        </Text>
      </Pressable>
      {!snapshot.installingApk ? (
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
});
