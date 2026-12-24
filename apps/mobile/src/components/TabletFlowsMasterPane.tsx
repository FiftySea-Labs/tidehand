import { useAvatarList } from './avatar/AvatarVisibility';
import React, { useCallback } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View, type ListRenderItemInfo } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobileFlowSummary } from '../features/flows/flowStore';
import type { MobilePinnedDockItem } from '../features/groups/mobileListRedesignHelpers';
import {
  FlowArchiveFilterBar,
  RosterSectionChromeRow,
  TabletFlowRosterRow,
  TabletMasterHeaderActions,
} from '../features/roster/RosterSharedComponents';
import type { FlowsRosterFlatRow } from '../features/roster/rosterHelpers';
import { useFlowsRosterModel } from '../features/roster/useFlowsRosterModel';
import { tMobile, translateMobile } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileGroupFilterBar } from './MobileGroupFilterBar';

const rowKeyExtractor = (row: FlowsRosterFlatRow) => row.key;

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

  const {
    actions,
    language,
    allowCreateFlow,
    allowGlobalSearch,
    activeFlows,
    archivedFlows,
    pinnedActiveFlowCount,
    flowFilter,
    setFlowFilter,
    filterPillGroups,
    effectiveGroupFilter,
    setActiveGroupFilter,
    flatRows,
    refreshing,
    handleRefresh,
    toggleFlowGroupCollapsed,
  } = useFlowsRosterModel({
    activeFlowId,
    allowArchivedRunnable: true,
  });

  const handleQuickRun = useCallback(
    async (flow: MobileFlowSummary, needsInput: boolean) => {
      if (needsInput) {
        onOpenRunInputSheet(flow);
        return;
      }
      try {
        const runId = await actions.startFlow(flow.id, {});
        if (runId) {
          onOpenFlowRun(flow.id, runId);
        }
      } catch {
        // Fallback to flow detail view when quick-run fails
        onSelectFlow(flow.id);
      }
    },
    [actions, onOpenFlowRun, onOpenRunInputSheet, onSelectFlow],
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

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<FlowsRosterFlatRow>) => {
      if (
        item.kind === 'attentionHeader' ||
        item.kind === 'sectionLabel' ||
        item.kind === 'pinnedDock' ||
        item.kind === 'groupHeader'
      ) {
        return (
          <RosterSectionChromeRow
            item={item}
            variant="tablet-flows"
            language={language}
            theme={theme}
            pinnedDockTestIDPrefix="tabletMaster.flowsPinnedDock"
            onPressPinnedItem={handlePressPinnedFlow}
            onLongPressPinnedItem={onOpenFlowActions ? handleLongPressPinnedFlow : undefined}
            onToggleGroupCollapsed={toggleFlowGroupCollapsed}
          />
        );
      }

      return (
        <TabletFlowRosterRow
          flow={item.flow}
          selected={activeFlowId === item.flow.id}
          needsInput={item.needsInput}
          runnable={item.runnable}
          avatarState={item.avatarState}
          attention={item.attention}
          pinnedMark={item.pinnedMark}
          subtitle={item.subtitle}
          language={language}
          theme={theme}
          onSelectFlow={onSelectFlow}
          onOpenFlowRun={onOpenFlowRun}
          onQuickRun={(flow, needsInput) => void handleQuickRun(flow, needsInput)}
          onLongPress={onOpenFlowActions}
        />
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
      theme,
      toggleFlowGroupCollapsed,
    ],
  );

  const avatarList = useAvatarList<FlowsRosterFlatRow>(renderRow);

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

        <TabletMasterHeaderActions
          language={language}
          theme={theme}
          allowGlobalSearch={allowGlobalSearch}
          onOpenSearch={onOpenSearch}
          buttonSize={30}
          primaryAction={
            allowCreateFlow || pinnedActiveFlowCount > 1
              ? {
                  icon: allowCreateFlow ? 'plus' : 'sliders',
                  accessibilityLabel: tMobile(
                    language,
                    allowCreateFlow ? 'mobile.flows.newFlow' : 'mobile.bots.pinnedOrder',
                  ),
                  onPress: allowCreateFlow ? onOpenCreateFlow : onOpenManageFlowGroups,
                }
              : undefined
          }
          onCloseDrawer={onCloseDrawer}
        />
      </View>

      <FlowArchiveFilterBar
        variant="tablet"
        flowFilter={flowFilter}
        activeCount={activeFlows.length}
        archivedCount={archivedFlows.length}
        language={language}
        theme={theme}
        onSelectFilter={setFlowFilter}
      />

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
        data={flatRows}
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
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    gap: 2,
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
