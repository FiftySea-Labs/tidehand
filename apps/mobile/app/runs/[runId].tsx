import { useCallback } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSplitDetailRoot, useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { RunDetailScreenContent } from '../../src/components/RunDetailScreenContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function RunDetailScreen() {
  const { isCrossDomainPush } = useSplitDetailRoot();
  const router = useRouter();
  const { runId } = useLocalSearchParams<{ runId: string }>();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/runs' as Href);
    }
  }, [router]);

  const showSidebarToggle =
    !isCrossDomainPush &&
    (shell.geometry.canUseOverlayDrawer || (shell.geometry.canDockMaster && !shell.geometry.showDockedMaster));
  const showBackButton =
    !shell.geometry.showRail || isCrossDomainPush || (router.canGoBack() && !shell.geometry.showDockedMaster);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="runDetail.screen"
    >
      <View
        style={[
          styles.topBar,
          {
            paddingHorizontal: adaptive.horizontalPadding,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.topLeft}>
          {showSidebarToggle ? (
            <Pressable
              onPress={shell.toggleSidebar}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.base.tabletToggleSidebar')}
              style={styles.navBtn}
            >
              <Reicon name="sidebar" color={theme.colors.text} size={18} />
            </Pressable>
          ) : null}
          {showBackButton ? (
            <Pressable
              onPress={handleBack}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.back')}
              testID="runDetail.backButton"
              style={styles.navBtn}
            >
              <Reicon name="back" color={theme.colors.text} size={18} />
            </Pressable>
          ) : null}
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {tMobile(language, 'mobile.runs.detailTitle')}
          </Text>
        </View>
      </View>

      {runId ? (
        <RunDetailScreenContent
          runId={runId}
          horizontalPadding={adaptive.horizontalPadding}
          maxWidth={adaptive.isWide ? adaptive.detailMaxWidth : undefined}
          onBackToList={handleBack}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  navBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    flexShrink: 1,
  },
});
