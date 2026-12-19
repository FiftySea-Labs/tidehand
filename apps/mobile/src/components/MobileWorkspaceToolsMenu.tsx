import React, { useMemo } from 'react';
import { Platform, Pressable, StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { hostSupportsProjects } from '../features/projects/projectClient';
import { formatSchedulesEntrySummary } from '../features/schedules/schedulePresentation';
import { tMobile, type MobileLanguage } from '../i18n';
import { useFlowStore, useHostSessionStore, useRunStreamStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AnchoredHeaderMenu, type AnchoredHeaderMenuItem } from './AnchoredHeaderMenu';
import { Reicon } from './Reicon';

/**
 * Shared top-bar Workspace Tools button (`layers`) used identically on both
 * Phone `BOTs` and `Flows` root headers so cross-entity tools (`Schedules`,
 * `Library`) live under a single symmetric entry matching Desktop `workspaceMenu`.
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
 * Anchored popover menu for Phone cross-entity workspace tools (`Schedules` + `Library`).
 * Mount at the screen root (sibling to `FlatList`) so the overlay spans the full screen.
 */
export const MobileWorkspaceToolsMenu = React.memo(function MobileWorkspaceToolsMenu(props: {
  visible: boolean;
  language: MobileLanguage;
  allowLibrary: boolean;
  rightOffset?: number;
  testID?: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const schedules = useFlowStore((s) => s.schedules);
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const supportsProjects = hostSupportsProjects(hostCapabilities);

  const scheduleSummary = useMemo(
    () => formatSchedulesEntrySummary(Array.isArray(schedules) ? schedules : [], props.language),
    [props.language, schedules],
  );
  const activeRunCount = useMemo(() => Object.keys(activeEntityRuns).length, [activeEntityRuns]);

  const items = useMemo<AnchoredHeaderMenuItem[]>(() => {
    const list: AnchoredHeaderMenuItem[] = [];
    if (supportsProjects) {
      list.push({
        key: 'projects',
        label: tMobile(props.language, 'mobile.projects.title'),
        subtitle: tMobile(props.language, 'mobile.projects.subtitle'),
        icon: 'folder',
        testID: 'workspaceTools.projects',
        onPress: () => {
          router.push('/projects' as Href);
        },
      });
    }
    list.push(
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
    );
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
    return list;
  }, [activeRunCount, props.allowLibrary, props.language, router, scheduleSummary, supportsProjects]);

  return (
    <AnchoredHeaderMenu
      visible={props.visible}
      topOffset={Math.max(insets.top, 12) + 56}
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
