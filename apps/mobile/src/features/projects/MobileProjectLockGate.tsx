import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { useProjectSecondaryLock } from './useProjectSecondaryLock';

/**
 * Self-contained secondary lock gate wrapper so `ProjectDetailScreen` stays focused and <= 1200 lines.
 */
export function MobileProjectSecondaryLockScreen(props: {
  projectId: string | undefined;
  projectName: string;
  enabled: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  onBack: () => void;
  children: ReactNode;
}) {
  const lock = useProjectSecondaryLock({
    projectId: props.projectId,
    enabled: props.enabled,
    promptMessage: tMobile(props.language, 'mobile.projects.secondaryLockPrompt', { name: props.projectName }),
    cancelLabel: tMobile(props.language, 'common.action.cancel'),
  });
  if (lock.locked) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: props.theme.colors.background }} edges={['top']}>
        <MobileProjectLockGate
          theme={props.theme}
          language={props.language}
          projectName={props.projectName}
          authenticating={lock.authenticating}
          errorMessage={lock.errorMessage}
          onUnlock={() => void lock.unlock()}
          onBack={props.onBack}
        />
      </SafeAreaView>
    );
  }
  return <>{props.children}</>;
}

/**
 * Calm inline Editorial secondary-lock gate for Mobile Projects.
 */
export function MobileProjectLockGate(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectName: string;
  authenticating: boolean;
  errorMessage?: string | null;
  onUnlock: () => void;
  onBack: () => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  return (
    <View style={[styles.root, { backgroundColor: c.background }]}>
      <View style={styles.inner}>
        <View style={[styles.iconWrap, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
          <Reicon name="lock" color={c.text} size={22} boxSize={24} />
        </View>
        <Text style={[styles.title, { color: c.text }]} numberOfLines={2}>
          {props.projectName}
        </Text>
        <Text style={[styles.desc, { color: c.muted }]}>
          {tMobile(language, 'mobile.projects.secondaryLockGateDesc')}
        </Text>
        <Pressable
          disabled={props.authenticating}
          onPress={props.onUnlock}
          style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: props.authenticating ? 0.6 : 1 }]}
          testID="projectSecondaryLock.unlock"
        >
          <Reicon name="lock" color={c.onCtaNeutral} size={15} boxSize={18} />
          <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
            {tMobile(language, 'mobile.projects.secondaryLockUnlockBtn')}
          </Text>
        </Pressable>
        <Pressable onPress={props.onBack} style={styles.backBtn}>
          <Text style={[styles.backText, { color: c.muted }]}>{tMobile(language, 'common.action.back')}</Text>
        </Pressable>
        {props.errorMessage ? <Text style={[styles.errorText, { color: c.danger }]}>{props.errorMessage}</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  inner: {
    width: '100%',
    maxWidth: 320,
    alignItems: 'center',
    gap: 12,
  },
  iconWrap: {
    width: 48,
    height: 48,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    textAlign: 'center',
  },
  desc: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  ctaBtn: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 999,
    minWidth: 180,
  },
  ctaText: {
    fontSize: 14,
    fontWeight: '600',
  },
  backBtn: {
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  backText: {
    fontSize: 13,
    fontWeight: '500',
  },
  errorText: {
    fontSize: 12.5,
    textAlign: 'center',
  },
});
