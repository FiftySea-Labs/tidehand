import type React from 'react';
import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useMobileUpdates } from '../context/MobileUpdateContext';
import { setKeyCommandBlocker } from '../features/keyboard/keyCommands';
import { useForcedUpdateTarget } from '../features/updates/forcedUpdateStore';
import {
  formatApkInstallStageLabel,
  resolveApplyErrorFeedback,
  showApplyUpdateFeedbackToast,
  showManualUpdateCheckToast,
} from '../features/updates/updateToastFeedback';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Root-level memory-only forced-update gate screen.
 * Only renders when `forcedUpdateStore` holds a verified, navigable target.
 * Automatically re-checks on foreground (via MobileUpdateProvider) so clearing
 * `minimumVersion` immediately restores access without clearing app data.
 */
export function ForcedUpdateGate(props: { language: MobileLanguage; children: React.ReactNode }) {
  const target = useForcedUpdateTarget();
  const { checkNow, applyForcedUpdate, snapshot } = useMobileUpdates();
  const { theme } = useMobileTheme();

  useEffect(() => {
    setKeyCommandBlocker('forcedUpdate', Boolean(target));
    return () => {
      setKeyCommandBlocker('forcedUpdate', false);
    };
  }, [target]);

  if (!target) return <>{props.children}</>;

  const applyFeedback = resolveApplyErrorFeedback(props.language, snapshot.lastApplyErrorCode);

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
          disabled={snapshot.installingApk || snapshot.checking}
          onPress={() => {
            void applyForcedUpdate()
              .then((result) => {
                showApplyUpdateFeedbackToast(props.language, result);
              })
              .catch(() => {});
          }}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: theme.colors.action,
              borderRadius: theme.radius.pill,
              opacity: snapshot.installingApk || snapshot.checking ? 0.7 : 1,
            },
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
            {(snapshot.installingApk ? formatApkInstallStageLabel(props.language, snapshot) : null) ??
              translateMobile(props.language, 'updateNowAction')}
          </Text>
        </Pressable>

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
  primaryBtn: {
    marginTop: 8,
    paddingHorizontal: 28,
    paddingVertical: 14,
    minWidth: 200,
    alignItems: 'center',
  },
  primaryBtnText: { fontSize: 15, fontWeight: '600' },
  secondaryBtn: { paddingHorizontal: 18, paddingVertical: 10 },
});
