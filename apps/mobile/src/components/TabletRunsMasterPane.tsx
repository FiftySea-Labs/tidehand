import React, { useCallback } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { MobileRunSummary } from '../features/runs/runHistoryStore';
import { canGlobalSearchOnHost } from '../features/security/aclPermissions';
import { tMobile } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { RunsListContent } from './RunsListContent';

/**
 * Dedicated Runs Master sidebar for the tablet Master column and `medium`
 * slide-over drawer. Mirrors `TabletSchedulesMasterPane`.
 */
export const TabletRunsMasterPane = React.memo(function TabletRunsMasterPane(props: {
  activeRunId: string | null;
  onSelectRun: (runId: string) => void;
  onOpenSearch: () => void;
  onCloseDrawer?: () => void;
}) {
  const { activeRunId, onSelectRun, onOpenSearch, onCloseDrawer } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);

  const handleSelect = useCallback(
    (run: MobileRunSummary) => {
      onSelectRun(run.id);
    },
    [onSelectRun],
  );

  return (
    <View
      testID="tablet.runsMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface,
          paddingTop: Math.max(insets.top, 12) + 4,
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.headerTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {tMobile(language, 'mobile.runs.title')}
        </Text>
        <View style={styles.headerActions}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={() => {
                if (Platform.OS === 'ios') {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                    // Best-effort haptic feedback
                  });
                }
                onOpenSearch();
              }}
              hitSlop={6}
              accessibilityRole="button"
              style={[styles.iconBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              <Reicon name="search" color={theme.colors.text} size={15} boxSize={18} />
            </Pressable>
          ) : null}
          {onCloseDrawer ? (
            <Pressable
              onPress={onCloseDrawer}
              hitSlop={6}
              accessibilityRole="button"
              style={[styles.iconBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <RunsListContent variant="sidebar" activeRunId={activeRunId} onSelectRun={handleSelect} />
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '700',
    flex: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
