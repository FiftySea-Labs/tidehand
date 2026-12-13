import { useAvatarList } from '../../src/components/avatar/AvatarVisibility';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { deriveEntityAttentionMap, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { FlowEditorModal } from '../../src/components/FlowEditorModal';
import { FlowRunInputSheet } from '../../src/components/FlowRunInputSheet';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { MobileGroupFilterBar } from '../../src/components/MobileGroupFilterBar';
import { MobilePinnedDock } from '../../src/components/MobilePinnedDock';
import {
  MobileAttentionSectionHeader,
  MobileCollapsibleChevron,
  PhoneFlowListRow,
} from '../../src/components/MobileRosterRows';
import { MobileWorkspaceToolsButton, MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import {
  FlowImportResultModal,
  pickAndParseFlowImportJson,
  type MobileFlowImportResultState,
} from '../../src/components/flow-detail/FlowImportResultModal';
import {
  FlowRowActionSheet,
  FlowsCreateActionSheet,
  ManageGroupsAndSortModal,
} from '../../src/components/RosterManagementModals';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileFlowSummary } from '../../src/features/flows/flowStore';
import {
  indexActiveEntityRuns,
  resolveMobileFlowAvatarState,
  resolveMobileFlowSubtitle,
} from '../../src/features/groups/mobileListPresentation';
import {
  buildFocusedMobileFlowItems,
  buildMobileFlowGroupFilterPills,
  buildMobilePinnedFlowDockItems,
  resolveEffectiveGroupFilter,
  type MobilePinnedDockItem,
} from '../../src/features/groups/mobileListRedesignHelpers';
import { listOrderedPinnedFlowItems, partitionMobileFlows } from '../../src/features/groups/rosterLayout';
import { useRosterPrefsStore } from '../../src/features/groups/rosterPrefsStore';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { HostModelReadinessStrip } from '../../src/features/onboarding/HostModelReadinessStrip';
import { MobileGuidedCreateSheet } from '../../src/features/onboarding/MobileGuidedCreateSheet';
import type { MobileModelReadinessSummary } from '../../src/features/onboarding/onboardingTypes';
import {
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canRunFlow,
  canSelectFlowModel,
  canViewLibraryOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import { tMobile, translateMobile } from '../../src/i18n';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

type FlowsTabRow =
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
      isFirst: boolean;
      isLast: boolean;
    };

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
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const sidebarPrefs = useRosterStore((s) => s.sidebarPrefs);
  const flows = useFlowStore((s) => s.flows);
  const flowGroups = useFlowStore((s) => s.flowGroups);
  const schedules = useFlowStore((s) => s.schedules);
  const unifiedInbox = useAttentionStore((s) => s.unifiedInbox);
  const attentions = useAttentionStore((s) => s.attentions);
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const activeRunByFlow = useRunStreamStore((s) => s.activeRunByFlow);
  const hostConnectionState = useHostSessionStore((s) => s.connectionState);
  const hostOnline = hostConnectionState.kind === 'online';
  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const activeHostName = useHostSessionStore((s) => s.activeHost?.hostName);
  const {
    startFlow,
    listFlowTemplates,
    listModels,
    saveFlow,
    restoreFlow,
    deleteFlow,
    importFlowFile,
    searchGlobal,
    uploadAttachment,
    refreshWorkspace,
    toggleSidebarPin,
    reorderSidebarPins,
    assignFlowGroup,
    createFlowGroup,
    renameFlowGroup,
    reorderFlowGroups,
    deleteFlowGroup,
    fetchModelReadiness,
    connectHostFreeOpenCode,
    openDesktopSettings,
  } = useRemoteActions();

  const [flowFilter, setFlowFilter] = useState<'active' | 'archived'>('active');
  const [activeGroupFilter, setActiveGroupFilter] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [runSheetFlow, setRunSheetFlow] = useState<MobileFlowSummary | null>(null);
  const [showCreateFlow, setShowCreateFlow] = useState(false);
  const [showCreateMenu, setShowCreateMenu] = useState(false);
  const [showManageFlowGroups, setShowManageFlowGroups] = useState(false);
  const [importResult, setImportResult] = useState<MobileFlowImportResultState | null>(null);
  const createMenuTransitionRef = useRef(createModalTransitionController());
  const [showGuidedCreate, setShowGuidedCreate] = useState(false);
  const [modelReadiness, setModelReadiness] = useState<MobileModelReadinessSummary | null>(null);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedFlowGroupIds);
  const toggleFlowGroupCollapsed = useRosterPrefsStore((s) => s.toggleFlowGroupCollapsed);
  const [actionFlow, setActionFlow] = useState<MobileFlowSummary | null>(null);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowLibrary = canViewLibraryOnHost(hostCapabilities);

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

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const safeFlows = useMemo(() => (Array.isArray(flows) ? flows : []), [flows]);
  const activeFlows = useMemo(() => safeFlows.filter((f) => !f.archived), [safeFlows]);
  const archivedFlows = useMemo(() => safeFlows.filter((f) => f.archived === true), [safeFlows]);
  const visibleFlows = flowFilter === 'archived' && archivedFlows.length > 0 ? archivedFlows : activeFlows;
  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : []), [schedules]);

  const scheduleCountByFlow = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of safeSchedules) {
      if (rule.mode === 'flow' && rule.targetId) {
        map.set(rule.targetId, (map.get(rule.targetId) ?? 0) + 1);
      }
    }
    return map;
  }, [safeSchedules]);

  const safeFlowGroups = useMemo(() => (Array.isArray(flowGroups) ? flowGroups : []), [flowGroups]);
  const pinnedFlowIds = useMemo(() => {
    const set = new Set<string>();
    for (const pin of sidebarPrefs?.pins ?? []) {
      if (pin.kind === 'flow') set.add(pin.id);
    }
    return set;
  }, [sidebarPrefs]);
  const pinnedFlowItems = useMemo(
    () => listOrderedPinnedFlowItems(activeFlows, sidebarPrefs),
    [activeFlows, sidebarPrefs],
  );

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

  useEffect(() => {
    setActiveGroupFilter(null);
  }, [activeHostId]);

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
        flows: visibleFlows,
        flowGroups: safeFlowGroups,
        sidebarPrefs,
        attentionMap,
        ownerAccess,
      }),
    [attentionMap, ownerAccess, safeFlowGroups, sidebarPrefs, visibleFlows],
  );

  const pinnedDockItems = useMemo(
    () =>
      buildMobilePinnedFlowDockItems({
        pinnedFlows: partition.pinnedFlows,
        activeRunsByKey,
        activeRunByFlow,
        hostOnline,
        runningFlowId: runningId,
      }),
    [activeRunByFlow, activeRunsByKey, hostOnline, partition.pinnedFlows, runningId],
  );

  const listRows = useMemo<FlowsTabRow[]>(() => {
    const toFlowRow = (
      flow: MobileFlowSummary,
      keyPrefix: string,
      idx: number,
      total: number,
      showPinMarkIfPinned: boolean,
    ): FlowsTabRow => {
      const attention = attentionMap.get(`flow:${flow.id}`);
      const activeRun = activeRunsByKey.get(`flow:${flow.id}`);
      const liveFlowStream = activeRunByFlow[flow.id];
      const avatarState = resolveMobileFlowAvatarState({
        flow,
        attention,
        activeRun,
        liveFlowStream,
        isStarting: runningId === flow.id,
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
        runnable: !flow.archived && canRunFlow(effectiveAcl, flow.id),
        avatarState,
        attention,
        pinnedMark: showPinMarkIfPinned && pinnedFlowIds.has(flow.id),
        subtitle,
        isFirst: idx === 0,
        isLast: idx === total - 1,
      };
    };

    if (flowFilter === 'archived') {
      return visibleFlows.map((flow, idx) => toFlowRow(flow, 'archived', idx, visibleFlows.length, false));
    }

    if (effectiveGroupFilter) {
      const focusedFlows = buildFocusedMobileFlowItems({
        flows: activeFlows,
        groupId: effectiveGroupFilter,
        attentionMap,
      });
      return focusedFlows.map((flow, idx) =>
        toFlowRow(flow, `focus:${effectiveGroupFilter}`, idx, focusedFlows.length, true),
      );
    }

    const rows: FlowsTabRow[] = [];
    if (partition.pendingFlows.length > 0) {
      const hasDecide = partition.pendingFlows.some((f) => attentionMap.get(`flow:${f.id}`)?.tier === 'decide');
      rows.push({
        kind: 'attentionHeader',
        key: 'sec:attention',
        label: tMobile(language, 'common.list.needsAttention'),
        count: partition.pendingFlows.length,
        hasDecide,
      });
      for (let idx = 0; idx < partition.pendingFlows.length; idx++) {
        rows.push(toFlowRow(partition.pendingFlows[idx]!, 'attention', idx, partition.pendingFlows.length, true));
      }
    }

    if (pinnedDockItems.length > 0) {
      rows.push({
        kind: 'sectionLabel',
        key: 'sec:pinned',
        label: tMobile(language, 'mobile.bots.pinned'),
      });
      rows.push({
        kind: 'pinnedDock',
        key: 'sec:pinnedDock',
        items: pinnedDockItems,
      });
    }

    if (!partition.hasGroups) {
      for (let idx = 0; idx < partition.regularFlows.length; idx++) {
        rows.push(toFlowRow(partition.regularFlows[idx]!, 'regular', idx, partition.regularFlows.length, false));
      }
    } else {
      for (const { group, items } of partition.groupedSections) {
        const collapsed = Boolean(collapsedGroups[group.id]);
        rows.push({
          kind: 'groupHeader',
          key: `fgh:${group.id}`,
          groupId: group.id,
          title: group.name,
          count: items.length,
          collapsed,
        });
        if (!collapsed) {
          for (let idx = 0; idx < items.length; idx++) {
            rows.push(toFlowRow(items[idx]!, `grp:${group.id}`, idx, items.length, false));
          }
        }
      }
      if (partition.ungroupedFlows.length > 0) {
        const collapsed = Boolean(collapsedGroups.__ungrouped__);
        rows.push({
          kind: 'groupHeader',
          key: 'fgh:__ungrouped__',
          groupId: '__ungrouped__',
          title: tMobile(language, 'mobile.bots.ungrouped'),
          count: partition.ungroupedFlows.length,
          collapsed,
        });
        if (!collapsed) {
          for (let idx = 0; idx < partition.ungroupedFlows.length; idx++) {
            rows.push(
              toFlowRow(partition.ungroupedFlows[idx]!, 'ungrouped', idx, partition.ungroupedFlows.length, false),
            );
          }
        }
      }
    }
    return rows;
  }, [
    activeFlows,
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
    runningId,
    scheduleCountByFlow,
    visibleFlows,
  ]);

  const handleImportFlowFile = useCallback(async () => {
    setErrorBanner(null);
    try {
      const picked = await pickAndParseFlowImportJson(language);
      if (!picked) return;
      const res = await importFlowFile(picked.payload);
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
  }, [importFlowFile, language]);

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
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      if (needsInput) {
        setRunSheetFlow(flow);
        return;
      }
      setRunningId(flow.id);
      try {
        const runId = await startFlow(flow.id, {});
        if (runId) {
          router.push(`/flows/${encodeURIComponent(flow.id)}/runs/${encodeURIComponent(runId)}`);
        }
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [language, router, startFlow],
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
    ({ item }: ListRenderItemInfo<FlowsTabRow>) => {
      if (item.kind === 'attentionHeader') {
        return (
          <MobileAttentionSectionHeader
            label={item.label}
            count={item.count}
            hasDecide={item.hasDecide}
            theme={theme}
          />
        );
      }
      if (item.kind === 'sectionLabel') {
        return (
          <View style={styles.sectionLabelRow}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', letterSpacing: 0.2 }}>
              {item.label}
            </Text>
          </View>
        );
      }
      if (item.kind === 'pinnedDock') {
        return (
          <MobilePinnedDock
            items={item.items}
            variant="phone"
            language={language}
            theme={theme}
            onPressItem={handlePressPinnedFlow}
            onLongPressItem={handleLongPressPinnedFlow}
            testIDPrefix="flows.pinnedDock"
          />
        );
      }
      if (item.kind === 'groupHeader') {
        return (
          <Pressable onPress={() => toggleFlowGroupCollapsed(item.groupId)} style={styles.groupHeaderRow}>
            <MobileCollapsibleChevron
              collapsed={item.collapsed}
              color={theme.colors.muted}
              size={13}
              reduceMotion={theme.reduceMotion}
            />
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
          </Pressable>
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

  const keyExtractor = useCallback((item: FlowsTabRow) => item.key, []);

  const listHeader = useMemo(() => {
    if (archivedFlows.length === 0 && !errorBanner) return null;
    return (
      <View style={{ gap: 12, marginBottom: 14 }}>
        {archivedFlows.length > 0 ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {(
              [
                ['active', tMobile(language, 'mobile.flows.filterActive'), activeFlows.length],
                ['archived', tMobile(language, 'mobile.flows.filterArchived'), archivedFlows.length],
              ] as const
            ).map(([key, label, count]) => {
              const active = flowFilter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setFlowFilter(key)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 5,
                    borderRadius: 999,
                    backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: active ? theme.colors.accent : 'transparent',
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {`${label} (${count})`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {errorBanner ? (
          <View style={[styles.toast, { backgroundColor: theme.colors.dangerBg, borderRadius: 16, padding: 14 }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '500', flex: 1 }}>
              {errorBanner}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }, [activeFlows.length, archivedFlows.length, errorBanner, flowFilter, language, theme]);

  useEffect(() => {
    setModelReadiness(null);
    if (!isFocused || !hostOnline) return;
    let active = true;
    void fetchModelReadiness().then((res) => {
      if (active) setModelReadiness(res);
    });
    return () => {
      active = false;
    };
  }, [isFocused, hostOnline, activeHostId, activeFlows.length, fetchModelReadiness]);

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
      <View style={styles.emptyWrap}>
        <HostModelReadinessStrip
          readiness={modelReadiness}
          language={language}
          ownerAccess={ownerAccess}
          hostName={activeHostName}
          onStartFree={async () => {
            await connectHostFreeOpenCode();
            const next = await fetchModelReadiness();
            setModelReadiness(next);
          }}
          onOpenMacSettings={() => openDesktopSettings('settings/models')}
          onModelConnected={() => {
            void fetchModelReadiness().then((next) => setModelReadiness(next));
          }}
          onNotice={(msg) => Alert.alert(msg)}
        />
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', textAlign: 'center' }}>
          {tMobile(language, 'mobile.onboarding.emptyFlowsTitle')}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
          {translateMobile(language, 'emptyFlows')}
        </Text>
        {allowCreateFlow ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 8 }}>
            <Pressable
              onPress={() => setShowGuidedCreate(true)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingHorizontal: 16,
                paddingVertical: 10,
                borderRadius: 999,
                backgroundColor: theme.colors.action,
              }}
            >
              <Reicon name="sparkles" color={theme.colors.onAction} size={14} boxSize={16} />
              <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.onboarding.describeCreateBtn')}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setShowCreateFlow(true)}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 10,
                borderRadius: 999,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface,
              }}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                {tMobile(language, 'mobile.onboarding.fromTemplateOrBlankBtn')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  }, [
    activeHostName,
    allowCreateFlow,
    connectHostFreeOpenCode,
    effectiveGroupFilter,
    fetchModelReadiness,
    language,
    modelReadiness,
    openDesktopSettings,
    ownerAccess,
    theme.colors.accent,
    theme.colors.action,
    theme.colors.border,
    theme.colors.muted,
    theme.colors.onAction,
    theme.colors.surface,
    theme.colors.text,
    theme.typography.base,
  ]);

  const avatarList = useAvatarList<FlowsTabRow>(renderRow);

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
          <View
            style={[
              styles.topRow,
              {
                paddingHorizontal: adaptive.horizontalPadding,
                paddingTop: 12,
                paddingBottom: 10,
                width: '100%',
                maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
                alignSelf: 'center',
              },
            ]}
          >
            <Text
              style={{
                color: theme.colors.text,
                fontSize: 32,
                fontWeight: '700',
                letterSpacing: -0.7,
                paddingVertical: 4,
              }}
            >
              {translateMobile(language, 'tabFlows')}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              {!shell.geometry.showRail ? (
                <MobileWorkspaceToolsButton
                  language={language}
                  testID="flows.headerWorkspaceButton"
                  onPress={() => setShowWorkspaceTools(true)}
                />
              ) : null}
              {allowGlobalSearch ? (
                <Pressable
                  onPress={() => setShowGlobalSearch(true)}
                  hitSlop={6}
                  accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
                  testID="flows.headerSearchButton"
                  style={({ pressed }) => [
                    styles.iconActionBtn,
                    {
                      backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon name="search" color={theme.colors.text} size={16} boxSize={20} />
                </Pressable>
              ) : null}
              {allowCreateFlow || pinnedFlowItems.length > 1 ? (
                <Pressable
                  onPress={() => {
                    if (Platform.OS === 'ios') {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                        // Best-effort haptic feedback
                      });
                    }
                    if (allowCreateFlow) {
                      setShowCreateMenu(true);
                    } else {
                      setShowManageFlowGroups(true);
                    }
                  }}
                  hitSlop={6}
                  accessibilityLabel={tMobile(
                    language,
                    allowCreateFlow ? 'mobile.flows.newFlow' : 'mobile.bots.pinnedOrder',
                  )}
                  testID="flows.headerCreateButton"
                  style={({ pressed }) => [
                    styles.iconActionBtn,
                    {
                      backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon
                    name={allowCreateFlow ? 'plus' : 'sliders'}
                    color={theme.colors.text}
                    size={allowCreateFlow ? 17 : 16}
                    boxSize={20}
                  />
                </Pressable>
              ) : null}
            </View>
          </View>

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
            data={listRows}
            keyExtractor={keyExtractor}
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
        onTogglePin={(flowId) => toggleSidebarPin('flow', flowId)}
        onAssignGroup={assignFlowGroup}
        onCreateGroupWithFlow={async (name, flowId) => {
          await createFlowGroup(name, [flowId]);
        }}
        onRestoreFlow={async (flowId, expectedVersion) => {
          await restoreFlow(flowId, expectedVersion);
        }}
        onDeleteFlow={async (flowId, expectedVersion) => {
          await deleteFlow(flowId, expectedVersion);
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
          await createFlowGroup(name);
        }}
        onRenameGroup={renameFlowGroup}
        onReorderGroups={reorderFlowGroups}
        onDeleteGroup={deleteFlowGroup}
        onReorderPins={reorderSidebarPins}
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
        onLoadModels={listModels}
        onUploadAttachment={uploadAttachment}
        onStartFlow={startFlow}
        onStarted={(runId, fid) => {
          router.push(`/flows/${encodeURIComponent(fid)}/runs/${encodeURIComponent(runId)}`);
        }}
        onClose={() => setRunSheetFlow(null)}
      />

      <FlowEditorModal
        visible={showCreateFlow}
        language={language}
        mode="create"
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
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
        onSearch={searchGlobal}
        onSelectHit={(hit) => {
          if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            router.push(`/groups/${encodeURIComponent(hit.groupChatId ?? hit.id)}`);
          } else if (hit.kind === 'flow') {
            router.push(`/flows/${encodeURIComponent(hit.id)}`);
          } else if (hit.kind === 'schedule') {
            router.push((hit.id ? `/schedules/${encodeURIComponent(hit.id)}` : '/schedules') as Href);
          } else if (hit.botId) {
            router.push(
              hit.sessionId
                ? `/bots/${encodeURIComponent(hit.botId)}?sessionId=${encodeURIComponent(hit.sessionId)}`
                : `/bots/${encodeURIComponent(hit.botId)}`,
            );
          }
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
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  iconActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  emptyWrap: { alignItems: 'center', paddingVertical: 56 },
  sectionLabelRow: { paddingHorizontal: 6, paddingTop: 12, paddingBottom: 6 },
  groupHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingTop: 14,
    paddingBottom: 6,
  },
});
