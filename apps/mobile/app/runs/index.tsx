import { useCallback, useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTabletAutoCollapse, useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { RunsListContent } from '../../src/components/RunsListContent';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import type { MobileRunFilterView, MobileRunSummary } from '../../src/features/runs/runHistoryStore';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function RunsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ botId?: string; flowId?: string; runId?: string; filter?: string }>();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  useTabletAutoCollapse('runs-scoped', Boolean(params.botId || params.flowId));

  const language = useHostSessionStore((s) => s.language);
  const activeHostName = useHostSessionStore((s) => s.activeHost?.hostName);
  const connectionState = useHostSessionStore((s) => s.connectionState);

  useEffect(() => {
    if (params.runId) {
      router.replace(`/runs/${encodeURIComponent(params.runId)}` as Href);
    }
  }, [params.runId, router]);

  const initialFilter: MobileRunFilterView | undefined =
    params.filter === 'background' ||
    params.filter === 'live' ||
    params.filter === 'attention' ||
    params.filter === 'all'
      ? params.filter
      : params.botId || params.flowId
        ? 'all'
        : undefined;

  const handleSelectRun = useCallback(
    (run: MobileRunSummary) => {
      router.push(`/runs/${encodeURIComponent(run.id)}` as Href);
    },
    [router],
  );

  const handleClearScope = useCallback(() => {
    router.replace('/runs' as Href);
  }, [router]);

  // On expanded tablet without a scoped entity filter, the docked `TabletRunsMasterPane` renders
  // the list on the left so the right stage presents the calm empty selection canvas.
  if (shell.showSplitEmptyStage && !params.botId && !params.flowId) {
    return (
      <TabletEmptyDetailStage
        domain="runs"
        language={language}
        hostLabel={activeHostName}
        isOnline={connectionState.kind === 'online'}
        connectionState={connectionState}
        showSidebarToggle={!shell.geometry.showDockedMaster}
        onToggleSidebar={shell.toggleSidebar}
      />
    );
  }

  const showSidebarToggle =
    shell.geometry.canUseOverlayDrawer || (shell.geometry.canDockMaster && !shell.geometry.showDockedMaster);
  const showBackButton = !shell.geometry.showRail;

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="runs.screen"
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
            <Pressable onPress={shell.toggleSidebar} hitSlop={8} accessibilityRole="button" style={styles.navBtn}>
              <Reicon name="sidebar" color={theme.colors.text} size={18} />
            </Pressable>
          ) : showBackButton ? (
            <Pressable
              onPress={() => {
                if (router.canGoBack()) {
                  router.back();
                } else {
                  router.replace('/(tabs)/bots' as Href);
                }
              }}
              hitSlop={8}
              accessibilityRole="button"
              style={styles.navBtn}
            >
              <Reicon name="back" color={theme.colors.text} size={18} />
            </Pressable>
          ) : null}
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {tMobile(language, 'mobile.runs.title')}
          </Text>
        </View>
      </View>

      <RunsListContent
        variant="screen"
        initialFilter={initialFilter}
        scopedBotId={params.botId}
        scopedFlowId={params.flowId}
        onClearScope={params.botId || params.flowId ? handleClearScope : undefined}
        onSelectRun={handleSelectRun}
      />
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
    fontSize: 18,
    fontWeight: '700',
    flexShrink: 1,
  },
});
