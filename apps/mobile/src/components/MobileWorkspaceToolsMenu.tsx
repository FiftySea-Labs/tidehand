import React, { useMemo } from 'react';
import { PixelRatio, Platform, Pressable, StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { formatSchedulesEntrySummary } from '../features/schedules/schedulePresentation';
import { tMobile, type MobileLanguage } from '../i18n';
import { useFlowStore, useRunStreamStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AnchoredHeaderMenu, type AnchoredHeaderMenuItem } from './AnchoredHeaderMenu';
import { Reicon } from './Reicon';

/**
 * Shared top-bar Workspace Tools button (`layers`) used identically across
 * Phone `BOTs`, `Flows`, and `Projects` root headers so cross-entity tools
 * (`Schedules`, `Runs`, `Library`) live under a single symmetric entry matching
 * Desktop `workspaceMenu`.
 */
export const MobileWorkspaceToolsButton = React.memo(function MobileWorkspaceToolsButton(props: {
  language: MobileLanguage;
  testID: string;
  onPress: () => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <Pressable
      onPress={() => {
        if (Platform.OS === 'ios') {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        }
        props.onPress();
      }}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={tMobile(props.language, 'mobile.base.workspaceTools')}
      testID={props.testID}
      style={({ pressed }) => [
        styles.iconActionBtn,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Reicon name="layers" color={theme.colors.text} size={16} boxSize={20} />
    </Pressable>
  );
});

/**
 * Anchored popover menu for Phone cross-entity workspace tools (`Schedules`, `Runs`, `Library`).
 * Mount at the screen root (sibling to `FlatList`) so the overlay spans the full screen.
 */
export const MobileWorkspaceToolsMenu = React.memo(function MobileWorkspaceToolsMenu(props: {
  visible: boolean;
  language: MobileLanguage;
  allowLibrary: boolean;
  onSync?: () => void;
  topOffset?: number;
  rightOffset?: number;
  testID?: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const schedules = useFlowStore((s) => s.schedules);
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);

  const scheduleSummary = useMemo(
    () => formatSchedulesEntrySummary(Array.isArray(schedules) ? schedules : [], props.language),
    [props.language, schedules],
  );
  const activeRunCount = useMemo(() => Object.keys(activeEntityRuns).length, [activeEntityRuns]);

  const items = useMemo<AnchoredHeaderMenuItem[]>(() => {
    const list: AnchoredHeaderMenuItem[] = [
      {
        key: 'schedules',
        label: tMobile(props.language, 'mobile.flows.schedulesTitle'),
        subtitle: scheduleSummary,
        icon: 'clock',
        testID: 'workspaceTools.schedules',
        onPress: () => {
          router.push('/schedules' as Href);
        },
      },
      {
        key: 'runs',
        label: tMobile(props.language, 'mobile.runs.title'),
        subtitle:
          activeRunCount > 0
            ? tMobile(props.language, 'mobile.runs.activeSummary', { count: activeRunCount })
            : undefined,
        icon: 'activity',
        testID: 'workspaceTools.runs',
        onPress: () => {
          router.push('/runs' as Href);
        },
      },
    ];
    if (props.allowLibrary) {
      list.push({
        key: 'library',
        label: tMobile(props.language, 'mobile.library.title'),
        icon: 'library',
        testID: 'workspaceTools.library',
        onPress: () => {
          router.push('/library' as Href);
        },
      });
    }
    if (props.onSync)
      list.push({
        key: 'sync',
        label: tMobile(props.language, 'mobile.projects.syncManagement'),
        icon: 'clock',
        testID: 'workspaceTools.sync',
        onPress: props.onSync,
      });
    return list;
  }, [activeRunCount, props.onSync, props.allowLibrary, props.language, router, scheduleSummary]);

  const fontScale = Math.min(Math.max(PixelRatio.getFontScale(), 1), 1.35);
  const defaultTopOffset = Math.max(insets.top, 12) + Math.round(82 * fontScale);

  return (
    <AnchoredHeaderMenu
      visible={props.visible}
      topOffset={props.topOffset ?? defaultTopOffset}
      rightOffset={props.rightOffset ?? 16}
      items={items}
      onClose={props.onClose}
      testID={props.testID ?? 'workspaceTools.menu'}
    />
  );
});

const styles = StyleSheet.create({
  iconActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
