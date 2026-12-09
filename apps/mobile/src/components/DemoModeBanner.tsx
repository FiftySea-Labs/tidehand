import React from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRemoteActions } from '../context/RemoteAppContext';
import { tMobile } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/**
 * Persistent calm top banner displayed across all workspace screens while Demo Mode
 * is active, giving instant one-tap access to pair a real Mac or exit Demo Mode.
 */
export const DemoModeBanner = React.memo(function DemoModeBanner() {
  const router = useRouter();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const language = useHostSessionStore((s) => s.language);
  const { exitDemoMode } = useRemoteActions();

  if (!demoMode || pathname.startsWith('/pair')) {
    return null;
  }

  function handleConfirmExit() {
    Alert.alert(
      tMobile(language, 'mobile.demo.exitConfirmTitle'),
      tMobile(language, 'mobile.demo.exitConfirmMessage'),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.demo.exitAction'),
          onPress: () => {
            exitDemoMode();
            router.replace('/pair');
          },
        },
      ],
    );
  }

  return (
    <View
      testID="demo.banner"
      style={[
        styles.wrapper,
        {
          paddingTop: insets.top + 4,
          backgroundColor: theme.colors.surfaceL2,
          borderBottomColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.inner}>
        <View style={styles.leftRow}>
          <View style={[styles.dot, { backgroundColor: theme.colors.info }]} />
          <Text
            numberOfLines={1}
            style={{
              color: theme.colors.textSecondary,
              fontFamily: theme.typography.fontMedium,
              fontSize: 12.5,
              flexShrink: 1,
            }}
          >
            {tMobile(language, 'mobile.demo.bannerLabel')}
          </Text>
        </View>
        <View style={styles.rightRow}>
          <Pressable
            testID="demo.connectMacButton"
            onPress={() => router.push('/pair?from=demo')}
            hitSlop={6}
            style={({ pressed }) => [
              styles.connectPill,
              {
                backgroundColor: theme.colors.ctaNeutral,
                opacity: pressed ? 0.82 : 1,
              },
            ]}
          >
            <Text
              style={{
                color: theme.colors.onCtaNeutral,
                fontFamily: theme.typography.fontSemiBold,
                fontSize: 12,
              }}
            >
              {tMobile(language, 'mobile.demo.connectMacShort')}
            </Text>
          </Pressable>
          <Pressable
            testID="demo.exitButton"
            onPress={handleConfirmExit}
            hitSlop={8}
            accessibilityLabel={tMobile(language, 'mobile.demo.exitAction')}
            style={({ pressed }) => [styles.exitBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
          </Pressable>
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingBottom: 7,
  },
  inner: {
    minHeight: 28,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  leftRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  rightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  connectPill: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 9999,
  },
  exitBtn: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
