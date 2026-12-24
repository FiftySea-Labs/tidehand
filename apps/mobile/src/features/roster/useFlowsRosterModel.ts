import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { deriveEntityAttentionMap } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { indexActiveEntityRuns } from '../groups/mobileListPresentation';
import {
  buildMobileFlowGroupFilterPills,
  buildMobilePinnedFlowDockItems,
  resolveEffectiveGroupFilter,
} from '../groups/mobileListRedesignHelpers';
import { listOrderedPinnedFlowItems, partitionMobileFlows } from '../groups/rosterLayout';
import { useRosterPrefsStore } from '../groups/rosterPrefsStore';
import type { MobileModelReadinessSummary } from '../onboarding/onboardingTypes';
import {
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canViewLibraryOnHost,
  isOwnerAcl,
} from '../security/aclPermissions';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import {
  buildFlowsRosterFlatRows,
  buildPinnedFlowIdSet,
  indexScheduleCountsByFlow,
  partitionFlowsByArchive,
} from './rosterHelpers';

export interface UseFlowsRosterModelOptions {
  /** Selected flow ID for tablet master pane highlight. */
  activeFlowId?: string | null;
  /** Currently starting flow ID (Phone quick-run button spinner state). */
  runningFlowId?: string | null;
  /** Preserves Tablet master pane runnable semantics for archived rows. */
  allowArchivedRunnable?: boolean;
  /** Enables background model readiness polling while focused (Phone tab). */
  isFocused?: boolean;
  pollModelReadiness?: boolean;
}

/**
 * Shared headless state, archive/group filtering, schedule indexing, attention
 * projections, and FlatList rows for Phone `FlowsTab` and iPad
 * `TabletFlowsMasterPane`.
 */
export function useFlowsRosterModel(options: UseFlowsRosterModelOptions = {}) {
  const {
    activeFlowId,
    runningFlowId = null,
    allowArchivedRunnable = false,
    isFocused = false,
    pollModelReadiness = false,
  } = options;

  const { language, connectionState, activeHostId, activeHostName, effectiveAcl, hostCapabilities } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        connectionState: s.connectionState,
        activeHostId: s.activeHost?.hostId,
        activeHostName: s.activeHost?.hostName,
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
  const { unifiedInbox, attentions } = useAttentionStore(
    useShallow((s) => ({
      unifiedInbox: s.unifiedInbox,
      attentions: s.attentions,
    })),
  );
  const { activeEntityRuns, activeRunByFlow } = useRunStreamStore(
    useShallow((s) => ({
      activeEntityRuns: s.activeEntityRuns,
      activeRunByFlow: s.activeRunByFlow,
    })),
  );
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedFlowGroupIds);
  const toggleFlowGroupCollapsed = useRosterPrefsStore((s) => s.toggleFlowGroupCollapsed);

  const actions = useRemoteActions();
  const { refreshWorkspace, fetchModelReadiness } = actions;

  const [refreshing, setRefreshing] = useState(false);
  const [flowFilter, setFlowFilter] = useState<'active' | 'archived'>('active');
  const [activeGroupFilter, setActiveGroupFilter] = useState<string | null>(null);
  const [modelReadiness, setModelReadiness] = useState<MobileModelReadinessSummary | null>(null);

  useEffect(() => {
    setActiveGroupFilter(null);
  }, [activeHostId]);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowLibrary = canViewLibraryOnHost(hostCapabilities);
  const hostOnline = connectionState.kind === 'online';

  const { activeFlows, archivedFlows } = useMemo(() => partitionFlowsByArchive(flows), [flows]);

  useEffect(() => {
    if (flowFilter === 'archived' && archivedFlows.length === 0) {
      setFlowFilter('active');
    }
  }, [archivedFlows.length, flowFilter]);

  useEffect(() => {
    if (!pollModelReadiness) return;
    setModelReadiness(null);
    if (!isFocused || !hostOnline) return;
    let active = true;
    void fetchModelReadiness().then((res) => {
      if (active) setModelReadiness(res);
    });
    return () => {
      active = false;
    };
  }, [pollModelReadiness, isFocused, hostOnline, activeHostId, activeFlows.length, fetchModelReadiness]);

  const effectiveFlowFilter: 'active' | 'archived' =
    flowFilter === 'archived' && archivedFlows.length > 0 ? 'archived' : 'active';
  const safeFlowGroups = useMemo(() => (Array.isArray(flowGroups) ? flowGroups : []), [flowGroups]);
  const scheduleCountByFlow = useMemo(() => indexScheduleCountsByFlow(schedules), [schedules]);
  const pinnedFlowIds = useMemo(() => buildPinnedFlowIdSet(sidebarPrefs), [sidebarPrefs]);
  const pinnedFlowItems = useMemo(
    () => listOrderedPinnedFlowItems(activeFlows, sidebarPrefs),
    [activeFlows, sidebarPrefs],
  );
  const pinnedActiveFlowCount = useMemo(
    () => activeFlows.filter((f) => pinnedFlowIds.has(f.id)).length,
    [activeFlows, pinnedFlowIds],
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

  const filterPillGroups = useMemo(
    () =>
      effectiveFlowFilter === 'active'
        ? buildMobileFlowGroupFilterPills({
            flows: activeFlows,
            flowGroups: safeFlowGroups,
            attentionMap,
            ownerAccess,
          })
        : [],
    [activeFlows, attentionMap, effectiveFlowFilter, ownerAccess, safeFlowGroups],
  );
  const validFilterGroupIds = useMemo(() => new Set(filterPillGroups.map((g) => g.id)), [filterPillGroups]);
  const effectiveGroupFilter =
    effectiveFlowFilter === 'active' ? resolveEffectiveGroupFilter(activeGroupFilter, validFilterGroupIds) : null;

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
        runningFlowId,
        activeFlowId,
      }),
    [activeFlowId, activeRunByFlow, activeRunsByKey, hostOnline, partition.pinnedFlows, runningFlowId],
  );

  const flatRows = useMemo(
    () =>
      buildFlowsRosterFlatRows({
        flowFilter: effectiveFlowFilter,
        activeFlows,
        archivedFlows,
        partition,
        pinnedDockItems,
        effectiveGroupFilter,
        attentionMap,
        activeRunsByKey,
        activeRunByFlow,
        scheduleCountByFlow,
        pinnedFlowIds,
        collapsedGroups,
        effectiveAcl,
        hostOnline,
        language,
        runningFlowId,
        allowArchivedRunnable,
      }),
    [
      activeFlows,
      activeRunByFlow,
      activeRunsByKey,
      allowArchivedRunnable,
      archivedFlows,
      attentionMap,
      collapsedGroups,
      effectiveAcl,
      effectiveFlowFilter,
      effectiveGroupFilter,
      hostOnline,
      language,
      partition,
      pinnedDockItems,
      pinnedFlowIds,
      runningFlowId,
      scheduleCountByFlow,
    ],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  return {
    actions,
    language,
    connectionState,
    activeHostId,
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
    pinnedActiveFlowCount,
    flowFilter: effectiveFlowFilter,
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
  };
}
