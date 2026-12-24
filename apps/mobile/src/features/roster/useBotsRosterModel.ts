import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert } from 'react-native';
import { useShallow } from 'zustand/react/shallow';
import { deriveEntityAttentionMap } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { indexActiveEntityRuns } from '../groups/mobileListPresentation';
import {
  buildMobilePinnedRosterDockItems,
  buildMobileRosterGroupFilterPills,
  indexMobileUnreadCounts,
  resolveEffectiveGroupFilter,
} from '../groups/mobileListRedesignHelpers';
import { listOrderedPinnedRosterItems, partitionMobileRoster } from '../groups/rosterLayout';
import { useRosterPrefsStore } from '../groups/rosterPrefsStore';
import { findPreferredUnreadSessionId } from '../inbox/unreadSyncHelpers';
import type { MobileModelReadinessSummary } from '../onboarding/onboardingTypes';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  canViewLibraryOnHost,
  isOwnerAcl,
} from '../security/aclPermissions';
import { tMobile } from '../../i18n';
import { useAttentionStore, useHostSessionStore, useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import { buildBotsRosterFlatRows, buildPinnedKeySet } from './rosterHelpers';

export interface UseBotsRosterModelOptions {
  /** Selected entity kind for tablet master pane highlight. */
  activeEntityKind?: 'bot' | 'group' | 'flow' | null;
  /** Selected entity ID for tablet master pane highlight. */
  activeEntityId?: string | null;
  /** Enables the expandable Archived BOTs & Group Chats footer (Phone tab). */
  includeArchivedSection?: boolean;
  /** Enables background model readiness polling while the screen is focused (Phone tab). */
  isFocused?: boolean;
  pollModelReadiness?: boolean;
}

/**
 * Shared headless state, derived projections, filtering, unread indexing,
 * archived entity handlers, and FlatList rows for Phone `BotsTab` and iPad
 * `TabletBotsMasterPane`.
 */
export function useBotsRosterModel(options: UseBotsRosterModelOptions = {}) {
  const {
    activeEntityKind,
    activeEntityId,
    includeArchivedSection = false,
    isFocused = false,
    pollModelReadiness = false,
  } = options;

  const { language, connectionState, hydrationState, activeHost, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      hydrationState: s.hydrationState,
      activeHost: s.activeHost,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const { bots, botGroups, sidebarPrefs, groupChats } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
      sidebarPrefs: s.sidebarPrefs,
      groupChats: s.groupChats,
    })),
  );
  const { activeBotIds, activeEntityRuns } = useRunStreamStore(
    useShallow((s) => ({
      activeBotIds: s.activeBotIds,
      activeEntityRuns: s.activeEntityRuns,
    })),
  );
  const { attentions, unifiedInbox } = useAttentionStore(
    useShallow((s) => ({
      attentions: s.attentions,
      unifiedInbox: s.unifiedInbox,
    })),
  );
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedBotGroupIds);
  const toggleGroupCollapsed = useRosterPrefsStore((s) => s.toggleBotGroupCollapsed);

  const actions = useRemoteActions();
  const {
    refreshWorkspace,
    restoreBot,
    deleteBot,
    listArchivedBots,
    listArchivedGroupChats,
    restoreGroupChat,
    deleteGroupChat,
    fetchModelReadiness,
  } = actions;

  const [refreshing, setRefreshing] = useState(false);
  const [activeGroupFilter, setActiveGroupFilter] = useState<string | null>(null);
  const [modelReadiness, setModelReadiness] = useState<MobileModelReadinessSummary | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedBots, setArchivedBots] = useState<MobileBotSummary[]>([]);
  const [archivedGroups, setArchivedGroups] = useState<MobileGroupChat[]>([]);

  useEffect(() => {
    setActiveGroupFilter(null);
  }, [activeHost?.hostId]);

  useEffect(() => {
    if (!pollModelReadiness) return;
    setModelReadiness(null);
    if (!isFocused || connectionState.kind !== 'online') return;
    let active = true;
    void fetchModelReadiness().then((res) => {
      if (active) setModelReadiness(res);
    });
    return () => {
      active = false;
    };
  }, [pollModelReadiness, isFocused, connectionState.kind, activeHost?.hostId, bots.length, fetchModelReadiness]);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowLibrary = canViewLibraryOnHost(hostCapabilities);
  const showPlusAction = ownerAccess || allowCreateBot;

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pinSet = useMemo(() => buildPinnedKeySet(sidebarPrefs), [sidebarPrefs]);
  const activeRunMap = useMemo(() => indexActiveEntityRuns(activeEntityRuns), [activeEntityRuns]);
  const hasAuthoritativeInbox = Boolean(unifiedInbox);
  const inboxUnreadCounts = useMemo(
    () => indexMobileUnreadCounts(unifiedInbox?.unreadConversations),
    [unifiedInbox?.unreadConversations],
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

  const roster = useMemo(
    () =>
      partitionMobileRoster({
        bots,
        groupChats,
        botGroups,
        sidebarPrefs,
        attentionMap,
        ownerAccess,
      }),
    [attentionMap, bots, groupChats, botGroups, sidebarPrefs, ownerAccess],
  );
  const pinnedRosterItems = useMemo(
    () => listOrderedPinnedRosterItems(roster.allEntries, sidebarPrefs),
    [roster.allEntries, sidebarPrefs],
  );
  const filterPillGroups = useMemo(
    () =>
      buildMobileRosterGroupFilterPills({
        allEntries: roster.allEntries,
        botGroups,
        attentionMap,
        inboxUnreadCounts,
        hasAuthoritativeInbox,
        ownerAccess,
      }),
    [attentionMap, botGroups, hasAuthoritativeInbox, inboxUnreadCounts, ownerAccess, roster.allEntries],
  );
  const validFilterGroupIds = useMemo(() => new Set(filterPillGroups.map((g) => g.id)), [filterPillGroups]);
  const effectiveGroupFilter = resolveEffectiveGroupFilter(activeGroupFilter, validFilterGroupIds);
  const entryByKey = useMemo(
    () => new Map(roster.allEntries.map((entry) => [`${entry.kind}:${entry.id}`, entry])),
    [roster.allEntries],
  );
  const pinnedDockItems = useMemo(
    () =>
      buildMobilePinnedRosterDockItems({
        pinnedEntries: roster.pinnedEntries,
        botsById,
        activeRunsByKey: activeRunMap,
        activeBotIds,
        hostOnline: isOnline,
        inboxUnreadCounts,
        hasAuthoritativeInbox,
        activeEntityKind,
        activeEntityId,
      }),
    [
      activeBotIds,
      activeEntityId,
      activeEntityKind,
      activeRunMap,
      botsById,
      hasAuthoritativeInbox,
      inboxUnreadCounts,
      isOnline,
      roster.pinnedEntries,
    ],
  );

  const flatRows = useMemo(
    () =>
      buildBotsRosterFlatRows({
        roster,
        pinnedDockItems,
        effectiveGroupFilter,
        sidebarPrefs,
        attentionMap,
        activeRunMap,
        activeBotIds,
        botsById,
        pinSet,
        collapsedGroups,
        inboxUnreadCounts,
        hasAuthoritativeInbox,
        effectiveAcl,
        ownerAccess,
        isOnline,
        language,
        includeArchivedSection,
        archivedOpen,
        archivedLoading,
        archivedBots,
        archivedGroups,
      }),
    [
      activeBotIds,
      activeRunMap,
      archivedBots,
      archivedGroups,
      archivedLoading,
      archivedOpen,
      attentionMap,
      botsById,
      collapsedGroups,
      effectiveAcl,
      effectiveGroupFilter,
      hasAuthoritativeInbox,
      inboxUnreadCounts,
      includeArchivedSection,
      isOnline,
      language,
      ownerAccess,
      pinnedDockItems,
      pinSet,
      roster,
      sidebarPrefs,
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

  const refreshArchivedLists = useCallback(async () => {
    const [bRows, gRows] = await Promise.all([listArchivedBots(), listArchivedGroupChats()]);
    setArchivedBots(bRows);
    setArchivedGroups(gRows);
  }, [listArchivedBots, listArchivedGroupChats]);

  const toggleArchivedSection = useCallback(async () => {
    const next = !archivedOpen;
    setArchivedOpen(next);
    if (!next) return;
    setArchivedLoading(true);
    try {
      await refreshArchivedLists();
    } finally {
      setArchivedLoading(false);
    }
  }, [archivedOpen, refreshArchivedLists]);

  const handleRestoreArchivedBot = useCallback(
    (bot: MobileBotSummary) => {
      void restoreBot(bot.id, bot.version ?? 1)
        .then(refreshArchivedLists)
        .catch(() => {
          // Best-effort restore refresh
        });
    },
    [refreshArchivedLists, restoreBot],
  );

  const handleRestoreArchivedGroup = useCallback(
    (gc: MobileGroupChat) => {
      void restoreGroupChat(gc.id, gc.version)
        .then(refreshArchivedLists)
        .catch(() => {
          // Best-effort restore refresh
        });
    },
    [refreshArchivedLists, restoreGroupChat],
  );

  const confirmDeleteArchivedBot = useCallback(
    (bot: MobileBotSummary) => {
      Alert.alert(
        tMobile(language, 'mobile.bots.deleteBotPermanently'),
        tMobile(language, 'mobile.bots.permanentlyDeleteAndItsConversations', { name: bot.name }),
        [
          { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
          {
            text: tMobile(language, 'mobile.bots.delete'),
            style: 'destructive',
            onPress: () => {
              void deleteBot(bot.id, bot.version ?? 1, false)
                .then(refreshArchivedLists)
                .catch(() => {
                  // Best-effort archived deletion
                });
            },
          },
        ],
      );
    },
    [deleteBot, language, refreshArchivedLists],
  );

  const confirmDeleteArchivedGroup = useCallback(
    (gc: MobileGroupChat) => {
      Alert.alert(
        tMobile(language, 'mobile.bots.deleteGroupChatPermanently'),
        tMobile(language, 'mobile.bots.permanentlyDeleteGroupChatAnd', { name: gc.name }),
        [
          { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
          {
            text: tMobile(language, 'mobile.bots.delete'),
            style: 'destructive',
            onPress: () => {
              void deleteGroupChat(gc.id, gc.version)
                .then(refreshArchivedLists)
                .catch(() => {
                  // Best-effort archived deletion
                });
            },
          },
        ],
      );
    },
    [deleteGroupChat, language, refreshArchivedLists],
  );

  const resolvePreferredSessionId = useCallback(
    (kind: 'bot' | 'group', entityId: string, explicitSessionId?: string) =>
      explicitSessionId ?? findPreferredUnreadSessionId(unifiedInbox?.unreadConversations, kind, entityId),
    [unifiedInbox?.unreadConversations],
  );

  return {
    actions,
    language,
    connectionState,
    hydrationState,
    activeHost,
    effectiveAcl,
    hostCapabilities,
    bots,
    botGroups,
    sidebarPrefs,
    groupChats,
    isOnline,
    ownerAccess,
    allowCreateBot,
    allowGlobalSearch,
    allowLibrary,
    showPlusAction,
    pinSet,
    roster,
    pinnedRosterItems,
    filterPillGroups,
    effectiveGroupFilter,
    setActiveGroupFilter,
    entryByKey,
    pinnedDockItems,
    flatRows,
    refreshing,
    handleRefresh,
    toggleGroupCollapsed,
    modelReadiness,
    setModelReadiness,
    toggleArchivedSection,
    handleRestoreArchivedBot,
    handleRestoreArchivedGroup,
    confirmDeleteArchivedBot,
    confirmDeleteArchivedGroup,
    resolvePreferredSessionId,
  };
}
