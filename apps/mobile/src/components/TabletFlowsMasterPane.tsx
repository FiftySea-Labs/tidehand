import React, { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import { resolveFlowEntityStatus } from '../features/flows/flow-detail-helpers';
import type { MobileFlowSummary } from '../features/flows/flowStore';
import { useRosterPrefsStore } from '../features/groups/rosterPrefsStore';
import {
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canRunFlow,
  isOwnerAcl,
} from '../features/security/aclPermissions';
import { tMobile, translateMobile } from '../i18n';
import { useFlowStore, useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileFlowAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';

type FlowMasterRow =
  | { kind: 'sectionLabel'; key: string; label: string }
  | { kind: 'groupHeader'; key: string; groupId: string; title: string; count: number; collapsed: boolean }
  | {
      kind: 'flow';
      key: string;
      flow: MobileFlowSummary;
      needsInput: boolean;
      runnable: boolean;
      avatarState: AvatarLiveState;
    };

const rowKeyExtractor = (row: FlowMasterRow) => row.key;

/**
 * Unfrozen live Flows sidebar list for the tablet Master column and `medium`
 * slide-over drawer. All modals live persistently in `TabletShellModals` so
 * closing the drawer or collapsing the sidebar never unmounts an animating `<SafeModal>`.
 */
export const TabletFlowsMasterPane = React.memo(function TabletFlowsMasterPane(props: {
  activeFlowId: string | null;
  onSelectFlow: (flowId: string) => void;
  onOpenFlowRun: (flowId: string, runId: string) => void;
  onOpenRunInputSheet: (flow: MobileFlowSummary) => void;
  onOpenSearch: () => void;
  onOpenCreateFlow: () => void;
  onOpenFlowActions?: (flow: MobileFlowSummary) => void;
  onCloseDrawer?: () => void;
}) {
  const {
    activeFlowId,
    onSelectFlow,
    onOpenFlowRun,
    onOpenRunInputSheet,
    onOpenSearch,
    onOpenCreateFlow,
    onOpenFlowActions,
    onCloseDrawer,
  } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const { flows, flowGroups } = useFlowStore(
    useShallow((s) => ({
      flows: s.flows,
      flowGroups: s.flowGroups,
    })),
  );
  const sidebarPrefs = useRosterStore((s) => s.sidebarPrefs);
  const { refreshWorkspace, startFlow } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedFlowGroupIds);
  const toggleFlowGroupCollapsed = useRosterPrefsStore((s) => s.toggleFlowGroupCollapsed);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);

  const activeFlows = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const pinnedFlowIds = useMemo(() => {
    const set = new Set<string>();
    for (const pin of sidebarPrefs?.pins ?? []) {
      if (pin.kind === 'flow') set.add(pin.id);
    }
    return set;
  }, [sidebarPrefs]);

  const rows = useMemo<FlowMasterRow[]>(() => {
    const toFlowRow = (flow: MobileFlowSummary, keyPrefix: string): FlowMasterRow => {
      return {
        kind: 'flow',
        key: `${keyPrefix}:flow:${flow.id}`,
        flow,
        needsInput: Boolean(
          (flow.inputFields?.length ?? 0) > 0 || (flow.inputPresets?.length ?? 0) > 0 || flow.cachedHasInputs,
        ),
        runnable: canRunFlow(effectiveAcl, flow.id),
        avatarState: resolveFlowEntityStatus(flow),
      };
    };

    const safeGroups = Array.isArray(flowGroups) ? flowGroups : [];
    if (safeGroups.length === 0 && pinnedFlowIds.size === 0) {
      return activeFlows.map((flow) => toFlowRow(flow, 'flat'));
    }

    const list: FlowMasterRow[] = [];
    const pinned = activeFlows.filter((f) => pinnedFlowIds.has(f.id));
    const regular = activeFlows.filter((f) => !pinnedFlowIds.has(f.id));

    if (pinned.length > 0) {
      list.push({
        kind: 'sectionLabel',
        key: 'sec:pinned',
        label: tMobile(language, 'mobile.bots.pinned'),
      });
      for (const flow of pinned) list.push(toFlowRow(flow, 'pinned'));
    }

    if (safeGroups.length === 0) {
      for (const flow of regular) list.push(toFlowRow(flow, 'regular'));
    } else {
      const knownIds = new Set(safeGroups.map((g) => g.id));
      const groupedMap = new Map<string, MobileFlowSummary[]>();
      const ungrouped: MobileFlowSummary[] = [];
      for (const flow of regular) {
        if (flow.groupId && knownIds.has(flow.groupId)) {
          const items = groupedMap.get(flow.groupId) ?? [];
          items.push(flow);
          groupedMap.set(flow.groupId, items);
        } else {
          ungrouped.push(flow);
        }
      }
      for (const group of safeGroups) {
        const members = groupedMap.get(group.id) ?? [];
        if (members.length === 0 && !ownerAccess) continue;
        const collapsed = Boolean(collapsedGroups[group.id]);
        list.push({
          kind: 'groupHeader',
          key: `fgh:${group.id}`,
          groupId: group.id,
          title: group.name,
          count: members.length,
          collapsed,
        });
        if (!collapsed) {
          for (const flow of members) list.push(toFlowRow(flow, `grp:${group.id}`));
        }
      }
      if (ungrouped.length > 0) {
        const collapsed = Boolean(collapsedGroups.__ungrouped__);
        list.push({
          kind: 'groupHeader',
          key: 'fgh:__ungrouped__',
          groupId: '__ungrouped__',
          title: tMobile(language, 'mobile.bots.ungrouped'),
          count: ungrouped.length,
          collapsed,
        });
        if (!collapsed) {
          for (const flow of ungrouped) list.push(toFlowRow(flow, 'ungrouped'));
        }
      }
    }
    return list;
  }, [activeFlows, collapsedGroups, effectiveAcl, flowGroups, language, ownerAccess, pinnedFlowIds]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const handleQuickRun = useCallback(
    async (flow: MobileFlowSummary, needsInput: boolean) => {
      if (needsInput) {
        onOpenRunInputSheet(flow);
        return;
      }
      try {
        const runId = await startFlow(flow.id, {});
        if (runId) {
          onOpenFlowRun(flow.id, runId);
        }
      } catch {
        onSelectFlow(flow.id);
      }
    },
    [onOpenFlowRun, onOpenRunInputSheet, onSelectFlow, startFlow],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<FlowMasterRow>) => {
      if (item.kind === 'sectionLabel') {
        return (
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {item.label}
          </Text>
        );
      }
      if (item.kind === 'groupHeader') {
        return (
          <Pressable onPress={() => toggleFlowGroupCollapsed(item.groupId)} style={styles.groupHeader}>
            <Reicon
              name={item.collapsed ? 'chevronRight' : 'chevronDown'}
              color={theme.colors.muted}
              size={13}
              boxSize={16}
            />
            <Text style={[styles.groupHeaderTitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={[styles.groupHeaderCount, { color: theme.colors.muted }]}>{item.count}</Text>
          </Pressable>
        );
      }

      const { flow, needsInput, runnable, avatarState } = item;
      const selected = activeFlowId === flow.id;
      const stepCount = flow.steps && flow.steps.length > 0 ? flow.steps.length : (flow.cachedStepCount ?? 0);

      return (
        <Pressable
          testID={`tabletMaster.flow.${flow.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            }
            onSelectFlow(flow.id);
          }}
          onLongPress={onOpenFlowActions ? () => onOpenFlowActions(flow) : undefined}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
          <MobileFlowAvatar flow={flow} size={32} state={avatarState} />
          <View style={styles.rowBody}>
            <Text
              style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
              numberOfLines={1}
            >
              {flow.name}
            </Text>
            <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
              {`v${flow.version} · ${tMobile(language, 'mobile.flows.stepsShort', { count: stepCount })}`}
            </Text>
          </View>
          {runnable ? (
            <Pressable
              onPress={() => void handleQuickRun(flow, needsInput)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.flows.run')}
              style={({ pressed }) => [
                styles.runMiniBtn,
                { backgroundColor: pressed ? theme.colors.border : theme.colors.quiet },
              ]}
            >
              <Reicon name="play" color={theme.colors.accent} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </Pressable>
      );
    },
    [
      activeFlowId,
      handleQuickRun,
      language,
      onOpenFlowActions,
      onSelectFlow,
      theme.colors.accent,
      theme.colors.border,
      theme.colors.muted,
      theme.colors.quiet,
      theme.colors.selected,
      theme.colors.text,
      toggleFlowGroupCollapsed,
    ],
  );

  return (
    <View
      testID="tablet.flowsMasterPane"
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
          {translateMobile(language, 'tabFlows')}
        </Text>

        <View style={styles.headerActions}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={onOpenSearch}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="search" color={theme.colors.textSecondary} size={17} />
            </Pressable>
          ) : null}
          {allowCreateFlow ? (
            <Pressable
              onPress={onOpenCreateFlow}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.flows.newFlow')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="plus" color={theme.colors.textSecondary} size={18} />
            </Pressable>
          ) : null}
          {onCloseDrawer ? (
            <Pressable
              onPress={onCloseDrawer}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.close')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="x" color={theme.colors.muted} size={16} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <FlatList
        data={rows}
        keyExtractor={rowKeyExtractor}
        renderItem={renderRow}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {translateMobile(language, 'emptyFlows')}
            </Text>
          </View>
        }
      />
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
    gap: 6,
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '700',
    flex: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    gap: 2,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 4,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingTop: 10,
    paddingBottom: 4,
  },
  groupHeaderTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  groupHeaderCount: {
    fontSize: 11.5,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    paddingHorizontal: 8,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitle: {
    fontSize: 14,
  },
  rowSub: {
    fontSize: 12,
  },
  runMiniBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  emptyWrap: {
    paddingVertical: 40,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
  },
});
