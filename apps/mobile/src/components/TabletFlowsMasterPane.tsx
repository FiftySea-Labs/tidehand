import { useAvatarList } from './avatar/AvatarVisibility';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { deriveEntityAttentionMap, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileFlowSummary } from '../features/flows/flowStore';
import {
  indexActiveEntityRuns,
  resolveMobileFlowAvatarState,
  resolveMobileFlowSubtitle,
} from '../features/groups/mobileListPresentation';
import {
  buildFocusedMobileFlowItems,
  buildMobileFlowGroupFilterPills,
  buildMobilePinnedFlowDockItems,
  resolveEffectiveGroupFilter,
  type MobilePinnedDockItem,
} from '../features/groups/mobileListRedesignHelpers';
import { partitionMobileFlows } from '../features/groups/rosterLayout';
import { useRosterPrefsStore } from '../features/groups/rosterPrefsStore';
import {
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canRunFlow,
  isOwnerAcl,
} from '../features/security/aclPermissions';
import { tMobile, translateMobile } from '../i18n';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileFlowAvatar } from './EntityAvatar';
import { MobileGroupFilterBar } from './MobileGroupFilterBar';
import { MobilePinnedDock } from './MobilePinnedDock';
import { MobileAttentionSectionHeader, MobileCollapsibleChevron, MobileWaitChip } from './MobileRosterRows';
import { Reicon } from './Reicon';
import { TactilePressable } from './TactilePressable';

type FlowMasterRow =
  | { kind: 'attentionHeader'; key: string; label: string; count: number; hasDecide: boolean }
  | { kind: 'sectionLabel'; key: string; label: string }
  | { kind: 'pinnedDock'; key: string; items: readonly MobilePinnedDockItem[] }
  | { kind: 'groupHeader'; key: string; groupId: string; title: string; count: number; collapsed: boolean }
  | {
      kind: 'flow';
      key: string;
      flow: MobileFlowSummary;
      needsInput: boolean;
      runnable: boolean;
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      pinnedMark: boolean;
      subtitle: string;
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
  onOpenManageFlowGroups: () => void;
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
    onOpenManageFlowGroups,
    onOpenFlowActions,
    onCloseDrawer,
  } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, connectionState, activeHostId, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      activeHostId: s.activeHost?.hostId,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const { flows, flowGroups, schedules } = useFlowStore(
    useShallow((s) => ({
      flows: s.flows,
      flowGroups: s.flowGroups,
      schedules: s.schedules,
    })),
  );
  const sidebarPrefs = useRosterStore((s) => s.sidebarPrefs);
  const unifiedInbox = useAttentionStore((s) => s.unifiedInbox);
  const attentions = useAttentionStore((s) => s.attentions);
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const activeRunByFlow = useRunStreamStore((s) => s.activeRunByFlow);
  const { refreshWorkspace, startFlow } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const [flowFilter, setFlowFilter] = useState<'active' | 'archived'>('active');
  const [activeGroupFilter, setActiveGroupFilter] = useState<string | null>(null);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedFlowGroupIds);
  const toggleFlowGroupCollapsed = useRosterPrefsStore((s) => s.toggleFlowGroupCollapsed);

  useEffect(() => {
    setActiveGroupFilter(null);
  }, [activeHostId]);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const hostOnline = connectionState.kind === 'online';

  const activeFlows = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const archivedFlows = useMemo(() => flows.filter((f) => f.archived), [flows]);

  useEffect(() => {
    if (flowFilter === 'archived' && archivedFlows.length === 0) {
      setFlowFilter('active');
    }
  }, [archivedFlows.length, flowFilter]);
  const pinnedFlowIds = useMemo(() => {
    const set = new Set<string>();
    for (const pin of sidebarPrefs?.pins ?? []) {
      if (pin.kind === 'flow') set.add(pin.id);
    }
    return set;
  }, [sidebarPrefs]);
  const pinnedActiveFlowCount = useMemo(
    () => activeFlows.filter((f) => pinnedFlowIds.has(f.id)).length,
    [activeFlows, pinnedFlowIds],
  );
  const scheduleCountByFlow = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of Array.isArray(schedules) ? schedules : []) {
      if (rule.mode === 'flow' && rule.targetId) {
        map.set(rule.targetId, (map.get(rule.targetId) ?? 0) + 1);
      }
    }
    return map;
  }, [schedules]);

  const attentionMap = useMemo(
    () =>
      deriveEntityAttentionMap({
        inbox: unifiedInbox,
        attentions,
        includeFixTier: true,
      }),
    [attentions, unifiedInbox],
  );
  const activeRunsByKey = useMemo(() => indexActiveEntityRuns(activeEntityRuns), [activeEntityRuns]);
  const safeFlowGroups = useMemo(() => (Array.isArray(flowGroups) ? flowGroups : []), [flowGroups]);

  const filterPillGroups = useMemo(
    () =>
      flowFilter === 'active'
        ? buildMobileFlowGroupFilterPills({
            flows: activeFlows,
            flowGroups: safeFlowGroups,
            attentionMap,
            ownerAccess,
          })
        : [],
    [activeFlows, attentionMap, flowFilter, ownerAccess, safeFlowGroups],
  );
  const validFilterGroupIds = useMemo(() => new Set(filterPillGroups.map((g) => g.id)), [filterPillGroups]);
  const effectiveGroupFilter =
    flowFilter === 'active' ? resolveEffectiveGroupFilter(activeGroupFilter, validFilterGroupIds) : null;

  const partition = useMemo(
    () =>
      partitionMobileFlows({
        flows: activeFlows,
        flowGroups: safeFlowGroups,
        sidebarPrefs,
        attentionMap,
        ownerAccess,
      }),
    [activeFlows, attentionMap, ownerAccess, safeFlowGroups, sidebarPrefs],
  );

  const pinnedDockItems = useMemo(
    () =>
      buildMobilePinnedFlowDockItems({
        pinnedFlows: partition.pinnedFlows,
        activeRunsByKey,
        activeRunByFlow,
        hostOnline,
        activeFlowId,
      }),
    [activeFlowId, activeRunByFlow, activeRunsByKey, hostOnline, partition.pinnedFlows],
  );

  const rows = useMemo<FlowMasterRow[]>(() => {
    const toFlowRow = (flow: MobileFlowSummary, keyPrefix: string, showPinMarkIfPinned: boolean): FlowMasterRow => {
      const attention = attentionMap.get(`flow:${flow.id}`);
      const activeRun = activeRunsByKey.get(`flow:${flow.id}`);
      const liveFlowStream = activeRunByFlow[flow.id];
      const avatarState = resolveMobileFlowAvatarState({
        flow,
        attention,
        activeRun,
        liveFlowStream,
        hostOnline,
      });
      const subtitle = resolveMobileFlowSubtitle({
        flow,
        attention,
        avatarState,
        activeRun,
        scheduleCount: scheduleCountByFlow.get(flow.id) ?? 0,
        language,
      });
      return {
        kind: 'flow',
        key: `${keyPrefix}:flow:${flow.id}`,
        flow,
        needsInput: Boolean(
          (flow.inputFields?.length ?? 0) > 0 || (flow.inputPresets?.length ?? 0) > 0 || flow.cachedHasInputs,
        ),
        runnable: canRunFlow(effectiveAcl, flow.id),
        avatarState,
        attention,
        pinnedMark: showPinMarkIfPinned && pinnedFlowIds.has(flow.id),
        subtitle,
      };
    };

    const list: FlowMasterRow[] = [];
    if (flowFilter === 'archived') {
      for (const flow of archivedFlows) list.push(toFlowRow(flow, 'archived', false));
      return list;
    }

    if (effectiveGroupFilter) {
      const focusedFlows = buildFocusedMobileFlowItems({
        flows: activeFlows,
        groupId: effectiveGroupFilter,
        attentionMap,
      });
      for (const flow of focusedFlows) list.push(toFlowRow(flow, `focus:${effectiveGroupFilter}`, true));
      return list;
    }

    if (partition.pendingFlows.length > 0) {
      const hasDecide = partition.pendingFlows.some((f) => attentionMap.get(`flow:${f.id}`)?.tier === 'decide');
      list.push({
        kind: 'attentionHeader',
        key: 'sec:attention',
        label: tMobile(language, 'common.list.needsAttention'),
        count: partition.pendingFlows.length,
        hasDecide,
      });
      for (const flow of partition.pendingFlows) list.push(toFlowRow(flow, 'attention', true));
    }

    if (pinnedDockItems.length > 0) {
      list.push({
        kind: 'sectionLabel',
        key: 'sec:pinned',
        label: tMobile(language, 'mobile.bots.pinned'),
      });
      list.push({
        kind: 'pinnedDock',
        key: 'sec:pinnedDock',
        items: pinnedDockItems,
      });
    }

    if (!partition.hasGroups) {
      for (const flow of partition.regularFlows) list.push(toFlowRow(flow, 'regular', false));
    } else {
      for (const { group, items } of partition.groupedSections) {
        const collapsed = Boolean(collapsedGroups[group.id]);
        list.push({
          kind: 'groupHeader',
          key: `fgh:${group.id}`,
          groupId: group.id,
          title: group.name,
          count: items.length,
          collapsed,
        });
        if (!collapsed) {
          for (const flow of items) list.push(toFlowRow(flow, `grp:${group.id}`, false));
        }
      }
      if (partition.ungroupedFlows.length > 0) {
        const collapsed = Boolean(collapsedGroups.__ungrouped__);
        list.push({
          kind: 'groupHeader',
          key: 'fgh:__ungrouped__',
          groupId: '__ungrouped__',
          title: tMobile(language, 'mobile.bots.ungrouped'),
          count: partition.ungroupedFlows.length,
          collapsed,
        });
        if (!collapsed) {
          for (const flow of partition.ungroupedFlows) list.push(toFlowRow(flow, 'ungrouped', false));
        }
      }
    }
    return list;
  }, [
    activeFlows,
    archivedFlows,
    activeRunByFlow,
    activeRunsByKey,
    attentionMap,
    collapsedGroups,
    effectiveAcl,
    effectiveGroupFilter,
    flowFilter,
    hostOnline,
    language,
    partition,
    pinnedDockItems,
    pinnedFlowIds,
    scheduleCountByFlow,
  ]);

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

  const handlePressPinnedFlow = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'flow') {
        onSelectFlow(item.id);
      }
    },
    [onSelectFlow],
  );

  const handleLongPressPinnedFlow = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'flow' && onOpenFlowActions) {
        onOpenFlowActions(item.flow);
      }
    },
    [onOpenFlowActions],
  );

  const selectedRowBg = theme.scheme === 'dark' ? theme.colors.selected : theme.colors.surfaceL3;
  const pressedRowBg = theme.scheme === 'dark' ? theme.colors.raised : theme.colors.quiet;

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<FlowMasterRow>) => {
      if (item.kind === 'attentionHeader') {
        return (
          <MobileAttentionSectionHeader
            label={item.label}
            count={item.count}
            hasDecide={item.hasDecide}
            theme={theme}
            compact
          />
        );
      }
      if (item.kind === 'sectionLabel') {
        return (
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {item.label}
          </Text>
        );
      }
      if (item.kind === 'pinnedDock') {
        return (
          <MobilePinnedDock
            items={item.items}
            variant="tablet"
            language={language}
            theme={theme}
            onPressItem={handlePressPinnedFlow}
            onLongPressItem={onOpenFlowActions ? handleLongPressPinnedFlow : undefined}
            testIDPrefix="tabletMaster.flowsPinnedDock"
          />
        );
      }
      if (item.kind === 'groupHeader') {
        return (
          <Pressable onPress={() => toggleFlowGroupCollapsed(item.groupId)} style={styles.groupHeader}>
            <MobileCollapsibleChevron
              collapsed={item.collapsed}
              color={theme.colors.muted}
              size={13}
              reduceMotion={theme.reduceMotion}
            />
            <Text style={[styles.groupHeaderTitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={[styles.groupHeaderCount, { color: theme.colors.muted }]}>{item.count}</Text>
          </Pressable>
        );
      }

      const { flow, needsInput, runnable, avatarState, attention, pinnedMark, subtitle } = item;
      const selected = activeFlowId === flow.id;
      const isLiveRunning = avatarState === 'working' || avatarState === 'thinking';

      return (
        <Pressable
          testID={`tabletMaster.flow.${flow.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            }
            if (attention?.runId) {
              onOpenFlowRun(flow.id, attention.runId);
              return;
            }
            onSelectFlow(flow.id);
          }}
          onLongPress={onOpenFlowActions ? () => onOpenFlowActions(flow) : undefined}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: selected ? selectedRowBg : pressed ? pressedRowBg : 'transparent',
              borderColor: selected ? theme.colors.fieldBorder : 'transparent',
            },
          ]}
        >
          {selected ? <View style={[styles.selectedBar, { backgroundColor: theme.colors.accent }]} /> : null}
          <MobileFlowAvatar
            flow={flow}
            size={40}
            state={avatarState}
            hero={selected}
            cutoutColor={selected ? selectedRowBg : theme.colors.background}
          />
          <View style={styles.rowBody}>
            <View style={styles.rowTitleLine}>
              <Text
                style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
                numberOfLines={1}
              >
                {flow.name}
              </Text>
              {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={11} boxSize={13} /> : null}
              {attention ? (
                <View style={styles.rowTrailing}>
                  <MobileWaitChip attention={attention} language={language} theme={theme} />
                </View>
              ) : null}
            </View>
            {subtitle ? (
              <Text
                style={[styles.rowSub, { color: attention ? theme.colors.textSecondary : theme.colors.muted }]}
                numberOfLines={1}
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          {attention ? (
            <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
          ) : runnable ? (
            <TactilePressable
              scaleTo={0.94}
              onPress={() => {
                if (isLiveRunning && flow.latestRunId) {
                  onOpenFlowRun(flow.id, flow.latestRunId);
                  return;
                }
                void handleQuickRun(flow, needsInput);
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.flows.run')}
              style={[
                styles.runMiniBtn,
                {
                  backgroundColor: isLiveRunning
                    ? theme.colors.action
                    : theme.scheme === 'dark'
                      ? theme.colors.quiet
                      : theme.colors.surface,
                  borderWidth: isLiveRunning ? 0 : StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon
                name="play"
                color={isLiveRunning ? theme.colors.onAction : theme.colors.accent}
                size={13}
                boxSize={16}
              />
            </TactilePressable>
          ) : null}
        </Pressable>
      );
    },
    [
      activeFlowId,
      handleLongPressPinnedFlow,
      handlePressPinnedFlow,
      handleQuickRun,
      language,
      onOpenFlowActions,
      onOpenFlowRun,
      onSelectFlow,
      pressedRowBg,
      selectedRowBg,
      theme,
      toggleFlowGroupCollapsed,
    ],
  );

  const avatarList = useAvatarList<FlowMasterRow>(renderRow);

  return (
    <View
      testID="tablet.flowsMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.background,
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
          {allowCreateFlow || pinnedActiveFlowCount > 1 ? (
            <Pressable
              onPress={allowCreateFlow ? onOpenCreateFlow : onOpenManageFlowGroups}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(
                language,
                allowCreateFlow ? 'mobile.flows.newFlow' : 'mobile.bots.pinnedOrder',
              )}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon
                name={allowCreateFlow ? 'plus' : 'sliders'}
                color={theme.colors.textSecondary}
                size={allowCreateFlow ? 18 : 16}
              />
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

      {archivedFlows.length > 0 ? (
        <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 14, paddingBottom: 8 }}>
          {(
            [
              ['active', `${tMobile(language, 'mobile.flows.filterActive')} (${activeFlows.length})`],
              ['archived', `${tMobile(language, 'mobile.flows.filterArchived')} (${archivedFlows.length})`],
            ] as const
          ).map(([key, label]) => {
            const selected = flowFilter === key;
            return (
              <Pressable
                key={key}
                testID={`tabletFlows.filter.${key}`}
                onPress={() => setFlowFilter(key)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: selected ? theme.colors.ctaNeutral : theme.colors.border,
                  backgroundColor: selected
                    ? theme.colors.ctaNeutral
                    : theme.scheme === 'dark'
                      ? theme.colors.quiet
                      : theme.colors.surface,
                }}
              >
                <Text
                  style={{
                    color: selected ? theme.colors.onCtaNeutral : theme.colors.textSecondary,
                    fontSize: 12,
                    fontWeight: '600',
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <MobileGroupFilterBar
        groups={filterPillGroups}
        activeGroupId={effectiveGroupFilter}
        onSelectGroup={setActiveGroupFilter}
        language={language}
        theme={theme}
        compact
        horizontalInset={10}
        testIDPrefix="tabletMaster.flowsGroupFilter"
      />

      <FlatList
        data={rows}
        keyExtractor={rowKeyExtractor}
        {...avatarList}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {effectiveGroupFilter
                ? tMobile(language, 'common.list.emptyGroup')
                : translateMobile(language, 'emptyFlows')}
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
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 62,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  selectedBar: {
    position: 'absolute',
    left: 0,
    top: 12,
    bottom: 12,
    width: 3,
    borderRadius: 2,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    gap: 2,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 14,
    flexShrink: 1,
  },
  rowTrailing: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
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
