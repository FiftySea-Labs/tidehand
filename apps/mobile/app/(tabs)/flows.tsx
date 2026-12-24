import { useAvatarList } from '../../src/components/avatar/AvatarVisibility';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Platform, RefreshControl, StyleSheet, Text, View, type ListRenderItemInfo } from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { FlowEditorModal } from '../../src/components/FlowEditorModal';
import { FlowRunInputSheet } from '../../src/components/FlowRunInputSheet';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { MobileGroupFilterBar } from '../../src/components/MobileGroupFilterBar';
import { MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { PhoneFlowListRow } from '../../src/components/MobileRosterRows';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import {
  FlowRowActionSheet,
  FlowsCreateActionSheet,
  ManageGroupsAndSortModal,
} from '../../src/components/RosterManagementModals';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import {
  FlowImportResultModal,
  pickAndParseFlowImportJson,
  type MobileFlowImportResultState,
} from '../../src/components/flow-detail/FlowImportResultModal';
import type { MobileFlowSummary } from '../../src/features/flows/flowStore';
import type { MobilePinnedDockItem } from '../../src/features/groups/mobileListRedesignHelpers';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { MobileGuidedCreateSheet } from '../../src/features/onboarding/MobileGuidedCreateSheet';
import {
  FlowArchiveFilterBar,
  PhoneRosterEmptyState,
  RosterModelReadinessStrip,
  RosterSectionChromeRow,
} from '../../src/features/roster/RosterSharedComponents';
import { resolveGlobalSearchNavigationHref, type FlowsRosterFlatRow } from '../../src/features/roster/rosterHelpers';
import { useFlowsRosterModel } from '../../src/features/roster/useFlowsRosterModel';
import { canSelectFlowModel, formatRemoteErrorMessage } from '../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import { tMobile, translateMobile } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const flowRowKeyExtractor = (item: FlowsRosterFlatRow) => item.key;

export default function FlowsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { runId: runIdParam, segment: segmentParam } = useLocalSearchParams<{
    runId?: string;
    segment?: string;
  }>();
  const { theme } = useMobileTheme();

  const [runningId, setRunningId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [runSheetFlow, setRunSheetFlow] = useState<MobileFlowSummary | null>(null);
  const [showCreateFlow, setShowCreateFlow] = useState(false);
  const [showCreateMenu, setShowCreateMenu] = useState(false);
  const [showManageFlowGroups, setShowManageFlowGroups] = useState(false);
  const [importResult, setImportResult] = useState<MobileFlowImportResultState | null>(null);
  const createMenuTransitionRef = useRef(createModalTransitionController());
  const [showGuidedCreate, setShowGuidedCreate] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const [actionFlow, setActionFlow] = useState<MobileFlowSummary | null>(null);

  const model = useFlowsRosterModel({
    runningFlowId: runningId,
    isFocused,
    pollModelReadiness: true,
  });

  const {
    actions,
    language,
    connectionState: hostConnectionState,
    activeHostName,
    effectiveAcl,
    hostCapabilities,
    sidebarPrefs,
    ownerAccess,
    allowCreateFlow,
    allowGlobalSearch,
    allowLibrary,
    hostOnline,
    activeFlows,
    archivedFlows,
    safeFlowGroups,
    pinnedFlowIds,
    pinnedFlowItems,
    flowFilter,
    setFlowFilter,
    filterPillGroups,
    effectiveGroupFilter,
    setActiveGroupFilter,
    flatRows,
    refreshing,
    handleRefresh,
    toggleFlowGroupCollapsed,
    modelReadiness,
    setModelReadiness,
  } = model;

  // Redirect legacy deep links (`/(tabs)/flows?segment=schedules` and `/(tabs)/flows?runId=<id>`)
  // to dedicated routes without replacing `(tabs)` on the root stack.
  useEffect(() => {
    if (runIdParam) {
      router.setParams({ runId: undefined });
      router.push(`/runs/${encodeURIComponent(runIdParam)}` as Href);
      return;
    }
    if (segmentParam === 'schedules') {
      router.setParams({ segment: undefined });
      router.push('/schedules' as Href);
    }
  }, [router, runIdParam, segmentParam]);

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      setShowGlobalSearch(true);
      return true;
    },
    isFocused && allowGlobalSearch && !showGlobalSearch,
  );

  const handleImportFlowFile = useCallback(async () => {
    setErrorBanner(null);
    try {
      const picked = await pickAndParseFlowImportJson(language);
      if (!picked) return;
      const res = await actions.importFlowFile(picked.payload);
      if (res?.flow) {
        setImportResult({
          flow: res.flow,
          pausedByDefault: res.pausedByDefault,
          warnings: res.warnings ?? [],
        });
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    }
  }, [actions, language]);

  const handleOpenFlow = useCallback(
    (flowId: string, runId?: string) => {
      if (runId) {
        router.push(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(runId)}`);
        return;
      }
      router.push(`/flows/${encodeURIComponent(flowId)}`);
    },
    [router],
  );

  const handleRunFlow = useCallback(
    async (flow: MobileFlowSummary, needsInput: boolean) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {
          // Best-effort haptics
        });
      }
      if (needsInput) {
        setRunSheetFlow(flow);
        return;
      }
      setRunningId(flow.id);
      try {
        const runId = await actions.startFlow(flow.id, {});
        if (runId) {
          router.push(`/flows/${encodeURIComponent(flow.id)}/runs/${encodeURIComponent(runId)}`);
        }
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [actions, language, router],
  );

  const handlePressPinnedFlow = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'flow') handleOpenFlow(item.id);
    },
    [handleOpenFlow],
  );

  const handleLongPressPinnedFlow = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'flow' && (!item.flow.archived || ownerAccess)) {
        setActionFlow(item.flow);
      }
    },
    [ownerAccess],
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
            variant="phone-flows"
            language={language}
            theme={theme}
            pinnedDockTestIDPrefix="flows.pinnedDock"
            onPressPinnedItem={handlePressPinnedFlow}
            onLongPressPinnedItem={handleLongPressPinnedFlow}
            onToggleGroupCollapsed={toggleFlowGroupCollapsed}
          />
        );
      }
      return (
        <PhoneFlowListRow
          flow={item.flow}
          needsInput={item.needsInput}
          runnable={item.runnable}
          isStarting={runningId === item.flow.id}
          avatarState={item.avatarState}
          attention={item.attention}
          pinnedMark={item.pinnedMark}
          subtitle={item.subtitle}
          isFirst={item.isFirst}
          isLast={item.isLast}
          language={language}
          theme={theme}
          onOpen={handleOpenFlow}
          onRun={(f, needs) => void handleRunFlow(f, needs)}
          onLongPress={!item.flow.archived || ownerAccess ? setActionFlow : undefined}
        />
      );
    },
    [
      handleLongPressPinnedFlow,
      handleOpenFlow,
      handlePressPinnedFlow,
      handleRunFlow,
      language,
      ownerAccess,
      runningId,
      theme,
      toggleFlowGroupCollapsed,
    ],
  );

  const listHeader = useMemo(() => {
    if (archivedFlows.length === 0 && !errorBanner) return null;
    return (
      <View style={{ gap: 12, marginBottom: 14 }}>
        <FlowArchiveFilterBar
          variant="phone"
          flowFilter={flowFilter}
          activeCount={activeFlows.length}
          archivedCount={archivedFlows.length}
          language={language}
          theme={theme}
          onSelectFilter={setFlowFilter}
        />

        {errorBanner ? (
          <View style={[styles.toast, { backgroundColor: theme.colors.dangerBg, borderRadius: 16, padding: 14 }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '500', flex: 1 }}>
              {errorBanner}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }, [activeFlows.length, archivedFlows.length, errorBanner, flowFilter, language, setFlowFilter, theme]);

  const listEmpty = useMemo(() => {
    if (effectiveGroupFilter) {
      return (
        <View style={styles.emptyWrap}>
          <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
            {tMobile(language, 'common.list.emptyGroup')}
          </Text>
        </View>
      );
    }
    return (
      <PhoneRosterEmptyState
        title={tMobile(language, 'mobile.onboarding.emptyFlowsTitle')}
        subtitle={translateMobile(language, 'emptyFlows')}
        canCreate={allowCreateFlow}
        language={language}
        theme={theme}
        onDescribeCreate={() => setShowGuidedCreate(true)}
        onManualCreate={() => setShowCreateFlow(true)}
        topSlot={
          <RosterModelReadinessStrip
            readiness={modelReadiness}
            language={language}
            ownerAccess={ownerAccess}
            hostName={activeHostName}
            connectHostFreeOpenCode={actions.connectHostFreeOpenCode}
            fetchModelReadiness={actions.fetchModelReadiness}
            openDesktopSettings={actions.openDesktopSettings}
            setModelReadiness={setModelReadiness}
          />
        }
      />
    );
  }, [
    actions,
    activeHostName,
    allowCreateFlow,
    effectiveGroupFilter,
    language,
    modelReadiness,
    ownerAccess,
    setModelReadiness,
    theme,
  ]);

  const avatarList = useAvatarList<FlowsRosterFlatRow>(renderRow);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="flows.screen"
    >
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="flows"
          language={language}
          hostLabel={activeHostName}
          isOnline={hostOnline}
          connectionState={hostConnectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
          canCreate={allowCreateFlow && activeFlows.length === 0}
          onDescribeCreate={() => setShowGuidedCreate(true)}
          onManualCreate={() => setShowCreateFlow(true)}
        />
      ) : (
        <>
          <MobileRootTabHeader
            title={translateMobile(language, 'tabFlows')}
            language={language}
            horizontalPadding={adaptive.horizontalPadding}
            maxContentWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            showRail={shell.geometry.showRail}
            testIDPrefix="flows"
            onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
            showSearch={allowGlobalSearch}
            onOpenSearch={() => setShowGlobalSearch(true)}
            primaryAction={
              allowCreateFlow || pinnedFlowItems.length > 1
                ? {
                    icon: allowCreateFlow ? 'plus' : 'sliders',
                    iconSize: allowCreateFlow ? 17 : 16,
                    accessibilityLabel: tMobile(
                      language,
                      allowCreateFlow ? 'mobile.flows.newFlow' : 'mobile.bots.pinnedOrder',
                    ),
                    testID: 'flows.headerCreateButton',
                    onPress: () => {
                      if (allowCreateFlow) {
                        setShowCreateMenu(true);
                      } else {
                        setShowManageFlowGroups(true);
                      }
                    },
                  }
                : undefined
            }
          />

          <MobileGroupFilterBar
            groups={filterPillGroups}
            activeGroupId={effectiveGroupFilter}
            onSelectGroup={setActiveGroupFilter}
            language={language}
            theme={theme}
            horizontalInset={adaptive.horizontalPadding}
            maxWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            testIDPrefix="flows.groupFilter"
          />

          <FlatList
            data={flatRows}
            keyExtractor={flowRowKeyExtractor}
            {...avatarList}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={listEmpty}
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{
              paddingHorizontal: adaptive.horizontalPadding,
              paddingTop: 4,
              paddingBottom: shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16,
              width: '100%',
              maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              alignSelf: 'center',
            }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
          />
        </>
      )}

      <FlowRowActionSheet
        flow={actionFlow}
        language={language}
        pinned={Boolean(actionFlow && pinnedFlowIds.has(actionFlow.id))}
        ownerAccess={ownerAccess}
        supportsFlowGroups={hostCapabilities.has('flow-groups-v1')}
        flowGroups={safeFlowGroups}
        onTogglePin={(flowId) => actions.toggleSidebarPin('flow', flowId)}
        onAssignGroup={actions.assignFlowGroup}
        onCreateGroupWithFlow={async (name, flowId) => {
          await actions.createFlowGroup(name, [flowId]);
        }}
        onRestoreFlow={async (flowId, expectedVersion) => {
          await actions.restoreFlow(flowId, expectedVersion);
        }}
        onDeleteFlow={async (flowId, expectedVersion) => {
          await actions.deleteFlow(flowId, expectedVersion);
        }}
        onClose={() => setActionFlow(null)}
      />

      <FlowsCreateActionSheet
        visible={showCreateMenu}
        language={language}
        ownerAccess={ownerAccess}
        canCreateFlow={allowCreateFlow}
        canSortPinned={pinnedFlowItems.length > 1}
        supportsFlowGroups={hostCapabilities.has('flow-groups-v1')}
        onCreateFlow={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowCreateFlow(true))}
        onGuidedCreate={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowGuidedCreate(true))}
        onImportFlow={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => void handleImportFlowFile())}
        onManageFlowGroups={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowManageFlowGroups(true))
        }
        onClose={() => setShowCreateMenu(false)}
        onDismiss={() => createMenuTransitionRef.current.notifyDismissed()}
      />

      <ManageGroupsAndSortModal
        visible={showManageFlowGroups}
        language={language}
        ownerAccess={ownerAccess && hostCapabilities.has('flow-groups-v1')}
        scope="flows"
        botGroups={safeFlowGroups}
        sidebarPrefs={sidebarPrefs}
        pinnedItems={pinnedFlowItems}
        onCreateGroup={async (name) => {
          await actions.createFlowGroup(name);
        }}
        onRenameGroup={actions.renameFlowGroup}
        onReorderGroups={actions.reorderFlowGroups}
        onDeleteGroup={actions.deleteFlowGroup}
        onReorderPins={actions.reorderSidebarPins}
        onClose={() => setShowManageFlowGroups(false)}
      />

      <FlowImportResultModal
        result={importResult}
        language={language}
        onOpenFlow={(fid) => router.push(`/flows/${encodeURIComponent(fid)}`)}
        onClose={() => setImportResult(null)}
      />

      <FlowRunInputSheet
        visible={Boolean(runSheetFlow)}
        language={language}
        flow={runSheetFlow}
        canSelectModel={Boolean(runSheetFlow && canSelectFlowModel(effectiveAcl, runSheetFlow.id))}
        onLoadModels={actions.listModels}
        onUploadAttachment={actions.uploadAttachment}
        onStartFlow={actions.startFlow}
        onStarted={(runId, fid) => {
          router.push(`/flows/${encodeURIComponent(fid)}/runs/${encodeURIComponent(runId)}`);
        }}
        onClose={() => setRunSheetFlow(null)}
      />

      <FlowEditorModal
        visible={showCreateFlow}
        language={language}
        mode="create"
        onLoadTemplates={actions.listFlowTemplates}
        onSaveFlow={actions.saveFlow}
        onSaved={(created) => router.push(`/flows/${encodeURIComponent(created.id)}`)}
        onClose={() => setShowCreateFlow(false)}
      />

      <MobileGuidedCreateSheet
        visible={showGuidedCreate}
        language={language}
        preferredKind="flow"
        onClose={() => setShowGuidedCreate(false)}
      />

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={actions.searchGlobal}
        onSelectHit={(hit) => {
          const href = resolveGlobalSearchNavigationHref(hit);
          if (href) router.push(href as Href);
        }}
        onClose={() => setShowGlobalSearch(false)}
      />

      {!shell.geometry.showRail ? (
        <MobileWorkspaceToolsMenu
          visible={showWorkspaceTools}
          language={language}
          allowLibrary={allowLibrary}
          rightOffset={adaptive.horizontalPadding}
          testID="flows.workspaceToolsMenu"
          onClose={() => setShowWorkspaceTools(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  emptyWrap: { alignItems: 'center', paddingVertical: 56 },
});
