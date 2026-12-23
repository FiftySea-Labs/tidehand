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
import { type Href, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { deriveEntityAttentionMap } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { BotEditorModal } from '../../src/components/BotEditorModal';
import { MobileGroupFilterBar } from '../../src/components/MobileGroupFilterBar';
import { MobilePinnedDock } from '../../src/components/MobilePinnedDock';
import {
  MobileAttentionSectionHeader,
  MobileCollapsedGroupUnreadPill,
  MobileCollapsibleChevron,
  PhoneArchivedEntityRow,
  PhoneBotRosterRow,
  PhoneGroupRosterRow,
} from '../../src/components/MobileRosterRows';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { resolveGlobalSearchProjectHref } from '../../src/features/projects/projectGovernanceClient';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { GroupCreateModal } from '../../src/components/GroupChatModals';
import { formatMobileHostDisplayName, MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import {
  ManageGroupsAndSortModal,
  RosterCreateActionSheet,
  RosterRowActionSheet,
} from '../../src/components/RosterManagementModals';
import { StatusPill } from '../../src/components/StatusPill';
import { UpdateReadyBanner } from '../../src/components/UpdateReadyBanner';
import { HostModelReadinessStrip } from '../../src/features/onboarding/HostModelReadinessStrip';
import { MobileGuidedCreateSheet } from '../../src/features/onboarding/MobileGuidedCreateSheet';
import type { MobileModelReadinessSummary } from '../../src/features/onboarding/onboardingTypes';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileBotSummary } from '../../src/features/bots/botChatStore';
import type { MobileGroupChat } from '../../src/features/groups/groupChatStore';
import { findPreferredUnreadSessionId } from '../../src/features/inbox/unreadSyncHelpers';
import { indexActiveEntityRuns } from '../../src/features/groups/mobileListPresentation';
import {
  buildMobilePinnedRosterDockItems,
  buildMobileRosterGroupFilterPills,
  indexMobileUnreadCounts,
  resolveEffectiveGroupFilter,
  type MobilePinnedDockItem,
} from '../../src/features/groups/mobileListRedesignHelpers';
import { buildPhoneRosterFlatRows, type PhoneRosterFlatRow } from '../../src/features/groups/phoneRosterRowsBuilder';
import {
  listOrderedPinnedRosterItems,
  partitionMobileRoster,
  type MobileRosterEntry,
} from '../../src/features/groups/rosterLayout';
import { useRosterPrefsStore } from '../../src/features/groups/rosterPrefsStore';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  canViewLibraryOnHost,
  getAclRoleLabel,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import { tMobile, translateMobile } from '../../src/i18n';
import {
  useAttentionStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

type RosterEntry = MobileRosterEntry;

const flatRowKeyExtractor = (row: PhoneRosterFlatRow) => row.key;

export default function BotsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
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
  const {
    refreshWorkspace,
    toggleSidebarPin,
    assignBotGroup,
    createBotGroup,
    renameBotGroup,
    reorderBotGroups,
    deleteBotGroup,
    setSidebarSortMode,
    reorderSidebarItems,
    reorderSidebarPins,
    createGroupChat,
    createBot,
    restoreBot,
    deleteBot,
    listArchivedBots,
    listArchivedGroupChats,
    restoreGroupChat,
    deleteGroupChat,
    searchGlobal,
    fetchModelReadiness,
    connectHostFreeOpenCode,
    openDesktopSettings,
  } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const [activeGroupFilter, setActiveGroupFilter] = useState<string | null>(null);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedBotGroupIds);
  const toggleGroupCollapsed = useRosterPrefsStore((s) => s.toggleBotGroupCollapsed);

  useEffect(() => {
    setActiveGroupFilter(null);
  }, [activeHost?.hostId]);
  const [actionEntry, setActionEntry] = useState<RosterEntry | null>(null);
  const [showCreateSheet, setShowCreateSheet] = useState(false);
  const [showGuidedCreate, setShowGuidedCreate] = useState(false);
  const [modelReadiness, setModelReadiness] = useState<MobileModelReadinessSummary | null>(null);
  const [showManageGroups, setShowManageGroups] = useState(false);
  const [showCreateGroupChat, setShowCreateGroupChat] = useState(false);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedBots, setArchivedBots] = useState<MobileBotSummary[]>([]);
  const [archivedGroups, setArchivedGroups] = useState<MobileGroupChat[]>([]);

  const refreshArchivedLists = useCallback(async () => {
    const [bRows, gRows] = await Promise.all([listArchivedBots(), listArchivedGroupChats()]);
    setArchivedBots(bRows);
    setArchivedGroups(gRows);
  }, [listArchivedBots, listArchivedGroupChats]);

  useEffect(() => {
    setModelReadiness(null);
    if (!isFocused || connectionState.kind !== 'online') return;
    let active = true;
    void fetchModelReadiness().then((res) => {
      if (active) setModelReadiness(res);
    });
    return () => {
      active = false;
    };
  }, [isFocused, connectionState.kind, activeHost?.hostId, bots.length, fetchModelReadiness]);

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
                .catch(() => {});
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
                .catch(() => {});
            },
          },
        ],
      );
    },
    [deleteGroupChat, language, refreshArchivedLists],
  );

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowLibrary = canViewLibraryOnHost(hostCapabilities);

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      setShowGlobalSearch(true);
      return true;
    },
    isFocused && allowGlobalSearch && !showGlobalSearch,
  );
  const showPlusHeaderAction = ownerAccess || allowCreateBot;
  const createMenuTransitionRef = useRef(createModalTransitionController());
  useEffect(() => {
    const controller = createMenuTransitionRef.current;
    return () => {
      controller.cancel();
    };
  }, []);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pinSet = useMemo(() => new Set((sidebarPrefs?.pins ?? []).map((p) => `${p.kind}:${p.id}`)), [sidebarPrefs]);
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
      }),
    [activeBotIds, activeRunMap, botsById, hasAuthoritativeInbox, inboxUnreadCounts, isOnline, roster.pinnedEntries],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const openEntryActions = useCallback((entry: RosterEntry) => {
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    }
    setActionEntry(entry);
  }, []);

  const handlePressBot = useCallback(
    (botId: string, sessionId?: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Best-effort haptics.
        });
      }
      const targetSessionId =
        sessionId ?? findPreferredUnreadSessionId(unifiedInbox?.unreadConversations, 'bot', botId);
      if (targetSessionId) {
        router.push(`/bots/${encodeURIComponent(botId)}?sessionId=${encodeURIComponent(targetSessionId)}` as Href);
        return;
      }
      router.push(`/bots/${encodeURIComponent(botId)}`);
    },
    [router, unifiedInbox?.unreadConversations],
  );

  const handlePressGroup = useCallback(
    (groupId: string, sessionId?: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Best-effort haptics.
        });
      }
      const targetSessionId =
        sessionId ?? findPreferredUnreadSessionId(unifiedInbox?.unreadConversations, 'group', groupId);
      if (targetSessionId) {
        router.push(`/groups/${encodeURIComponent(groupId)}?sessionId=${encodeURIComponent(targetSessionId)}` as Href);
        return;
      }
      router.push(`/groups/${encodeURIComponent(groupId)}` as Href);
    },
    [router, unifiedInbox?.unreadConversations],
  );

  const handlePressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'group') handlePressGroup(item.id);
      else if (item.kind === 'bot') handlePressBot(item.id);
    },
    [handlePressBot, handlePressGroup],
  );

  const handleLongPressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      const entry = entryByKey.get(`${item.kind}:${item.id}`);
      if (entry) openEntryActions(entry);
    },
    [entryByKey, openEntryActions],
  );

  const flatRows = useMemo<PhoneRosterFlatRow[]>(
    () =>
      buildPhoneRosterFlatRows({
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
      isOnline,
      language,
      ownerAccess,
      pinnedDockItems,
      pinSet,
      roster,
      sidebarPrefs,
    ],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<PhoneRosterFlatRow>) => {
      switch (item.kind) {
        case 'attentionHeader':
          return (
            <MobileAttentionSectionHeader
              label={item.label}
              count={item.count}
              hasDecide={item.hasDecide}
              theme={theme}
            />
          );
        case 'sectionLabel':
          return (
            <Text style={[styles.sectionTitle, styles.sectionTitleSpacing, { color: theme.colors.muted }]}>
              {item.label}
            </Text>
          );
        case 'pinnedDock':
          return (
            <MobilePinnedDock
              items={item.items}
              variant="phone"
              language={language}
              theme={theme}
              onPressItem={handlePressPinnedItem}
              onLongPressItem={handleLongPressPinnedItem}
              testIDPrefix="bots.pinnedDock"
            />
          );
        case 'groupHeader':
          return (
            <View style={[styles.sectionHeaderRow, styles.sectionTitleSpacing]}>
              <Pressable onPress={() => toggleGroupCollapsed(item.groupId)} style={[styles.sectionHeader, { flex: 1 }]}>
                <MobileCollapsibleChevron
                  collapsed={item.collapsed}
                  color={theme.colors.muted}
                  size={14}
                  reduceMotion={theme.reduceMotion}
                />
                <Text style={[styles.sectionTitle, { color: theme.colors.muted }]} numberOfLines={1}>
                  {item.title}
                </Text>
                {item.collapsed && item.unreadCount > 0 ? (
                  <MobileCollapsedGroupUnreadPill count={item.unreadCount} language={language} theme={theme} />
                ) : null}
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
              </Pressable>
              {item.canManage ? (
                <Pressable onPress={() => setShowManageGroups(true)} hitSlop={8} style={{ padding: 2 }}>
                  <Reicon name="moreHorizontal" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>
              ) : null}
            </View>
          );
        case 'bot':
          return (
            <PhoneBotRosterRow
              entry={item.entry}
              isFirst={item.isFirst}
              isLast={item.isLast}
              avatarState={item.avatarState}
              attention={item.attention}
              subtitle={item.subtitle}
              timeLabel={item.timeLabel}
              unreadCount={item.unreadCount}
              pinnedMark={item.pinnedMark}
              readOnly={item.readOnly}
              language={language}
              theme={theme}
              onPressBot={handlePressBot}
              onLongPressEntry={openEntryActions}
            />
          );
        case 'groupChat':
          return (
            <PhoneGroupRosterRow
              entry={item.entry}
              isFirst={item.isFirst}
              isLast={item.isLast}
              members={item.members}
              avatarState={item.avatarState}
              attention={item.attention}
              subtitle={item.subtitle}
              timeLabel={item.timeLabel}
              unreadCount={item.unreadCount}
              pinnedMark={item.pinnedMark}
              readOnly={item.readOnly}
              language={language}
              theme={theme}
              onPressGroup={handlePressGroup}
              onLongPressEntry={openEntryActions}
            />
          );
        case 'archivedToggle':
          return (
            <Pressable
              onPress={() => void toggleArchivedSection()}
              style={[styles.sectionHeader, styles.archivedHeader]}
            >
              <Reicon
                name={item.open ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
              <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.bots.archivedBotsGroups')}
              </Text>
              {item.open && !item.loading ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
              ) : null}
            </Pressable>
          );
        case 'archivedHint':
          return (
            <Text style={{ color: theme.colors.muted, fontSize: 13, paddingHorizontal: 8, marginBottom: 8 }}>
              {item.text}
            </Text>
          );
        case 'archivedBot':
          return (
            <PhoneArchivedEntityRow
              name={item.bot.name}
              subtitle="BOT"
              language={language}
              theme={theme}
              onRestore={() =>
                void restoreBot(item.bot.id, item.bot.version ?? 1)
                  .then(refreshArchivedLists)
                  .catch(() => {})
              }
              onDelete={() => confirmDeleteArchivedBot(item.bot)}
            />
          );
        case 'archivedGroup':
          return (
            <PhoneArchivedEntityRow
              name={item.groupChat.name}
              subtitle={tMobile(language, 'mobile.bots.groupMembers', { count: item.groupChat.memberBotIds.length })}
              language={language}
              theme={theme}
              onRestore={() =>
                void restoreGroupChat(item.groupChat.id, item.groupChat.version)
                  .then(refreshArchivedLists)
                  .catch(() => {})
              }
              onDelete={() => confirmDeleteArchivedGroup(item.groupChat)}
            />
          );
      }
    },
    [
      confirmDeleteArchivedBot,
      confirmDeleteArchivedGroup,
      handleLongPressPinnedItem,
      handlePressBot,
      handlePressGroup,
      handlePressPinnedItem,
      language,
      openEntryActions,
      refreshArchivedLists,
      restoreBot,
      restoreGroupChat,
      theme,
      toggleArchivedSection,
      toggleGroupCollapsed,
    ],
  );

  const listContentContainerStyle = useMemo(
    () => ({
      paddingHorizontal: adaptive.horizontalPadding,
      paddingTop: 8,
      paddingBottom: shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16,
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.horizontalPadding, adaptive.isWide, adaptive.maxContentWidth, shell.geometry.showRail],
  );

  const listHeader = useMemo(
    () => (
      <View style={styles.bannerStack}>
        <StatusPill
          state={connectionState}
          language={language}
          onRetry={() => void refreshWorkspace()}
          onRepair={() => router.replace('/pair')}
        />

        <UpdateReadyBanner language={language} />

        <HostModelReadinessStrip
          readiness={modelReadiness}
          language={language}
          ownerAccess={ownerAccess}
          hostName={formatMobileHostDisplayName(activeHost?.hostName)}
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

        {effectiveAcl && !ownerAccess ? (
          <View style={[styles.aclBanner, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="shieldCheck" color={theme.colors.textSecondary} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500', flex: 1 }}>
              {getAclRoleLabel(effectiveAcl, language)}
            </Text>
          </View>
        ) : null}

        {roster.allEntries.length === 0 && (hydrationState !== 'empty' || connectionState.kind !== 'connecting') ? (
          <View style={styles.emptyWrap}>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', textAlign: 'center' }}>
              {tMobile(language, 'mobile.onboarding.emptyBotsTitle')}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
              {translateMobile(language, 'emptyBots')}
            </Text>
            {ownerAccess ? (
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
                  onPress={() => setShowCreateBot(true)}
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
        ) : null}
      </View>
    ),
    [
      activeHost?.hostName,
      connectHostFreeOpenCode,
      connectionState,
      effectiveAcl,
      fetchModelReadiness,
      hydrationState,
      language,
      modelReadiness,
      openDesktopSettings,
      ownerAccess,
      refreshWorkspace,
      roster.allEntries.length,
      router,
      theme.colors.accent,
      theme.colors.border,
      theme.colors.muted,
      theme.colors.quiet,
      theme.colors.surface,
      theme.colors.text,
      theme.colors.textSecondary,
      theme.typography.base,
    ],
  );

  const avatarList = useAvatarList<PhoneRosterFlatRow>(renderItem);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="bots.screen"
    >
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="bots"
          language={language}
          hostLabel={formatMobileHostDisplayName(activeHost?.hostName)}
          isOnline={isOnline}
          connectionState={connectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
          canCreate={ownerAccess && roster.allEntries.length === 0}
          onDescribeCreate={() => setShowGuidedCreate(true)}
          onManualCreate={() => setShowCreateBot(true)}
        />
      ) : (
        <>
          <MobileRootTabHeader
            title={translateMobile(language, 'tabBots')}
            language={language}
            horizontalPadding={adaptive.horizontalPadding}
            maxContentWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            showRail={shell.geometry.showRail}
            testIDPrefix="bots"
            onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
            showSearch={allowGlobalSearch}
            onOpenSearch={() => setShowGlobalSearch(true)}
            primaryAction={{
              icon: showPlusHeaderAction ? 'plus' : 'sliders',
              iconSize: showPlusHeaderAction ? 17 : 16,
              accessibilityLabel: showPlusHeaderAction
                ? tMobile(language, 'mobile.bots.createBotGroupChatOr')
                : tMobile(language, 'mobile.bots.sortOptions'),
              testID: 'bots.headerActionButton',
              onPress: () => {
                if (showPlusHeaderAction) {
                  setShowCreateSheet(true);
                } else {
                  setShowManageGroups(true);
                }
              },
            }}
          />

          <MobileGroupFilterBar
            groups={filterPillGroups}
            activeGroupId={effectiveGroupFilter}
            onSelectGroup={setActiveGroupFilter}
            language={language}
            theme={theme}
            horizontalInset={adaptive.horizontalPadding}
            maxWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            testIDPrefix="bots.groupFilter"
          />

          <FlatList
            data={flatRows}
            keyExtractor={flatRowKeyExtractor}
            {...avatarList}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={
              effectiveGroupFilter ? (
                <View style={styles.emptyWrap}>
                  <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
                    {tMobile(language, 'common.list.emptyGroup')}
                  </Text>
                </View>
              ) : null
            }
            contentContainerStyle={listContentContainerStyle}
            contentInsetAdjustmentBehavior="automatic"
            scrollEventThrottle={32}
            initialNumToRender={14}
            maxToRenderPerBatch={10}
            windowSize={5}
            removeClippedSubviews={Platform.OS === 'android'}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
          />
        </>
      )}

      <RosterRowActionSheet
        entry={actionEntry}
        language={language}
        pinned={Boolean(actionEntry && pinSet.has(`${actionEntry.kind}:${actionEntry.id}`))}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onTogglePin={toggleSidebarPin}
        onAssignGroup={assignBotGroup}
        onCreateGroupWithMember={async (name, member) => {
          await createBotGroup(name, [member]);
        }}
        onClose={() => setActionEntry(null)}
      />

      <RosterCreateActionSheet
        visible={showCreateSheet}
        language={language}
        canCreateBot={allowCreateBot}
        canStartGroupChat={ownerAccess && bots.length > 0}
        onCreateBot={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowCreateBot(true))}
        onStartGroupChat={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowCreateGroupChat(true))
        }
        onManageGroups={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowManageGroups(true))}
        onClose={() => setShowCreateSheet(false)}
        onDismiss={() => createMenuTransitionRef.current.notifyDismissed()}
      />

      <BotEditorModal
        visible={showCreateBot}
        language={language}
        mode="create"
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onSaveCreate={createBot}
        onSaved={(created) => router.push(`/bots/${encodeURIComponent(created.id)}` as Href)}
        onClose={() => setShowCreateBot(false)}
      />

      <ManageGroupsAndSortModal
        visible={showManageGroups}
        language={language}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        sidebarPrefs={sidebarPrefs}
        pinnedItems={pinnedRosterItems}
        regularEntries={roster.regularEntries}
        onCreateGroup={async (name) => {
          await createBotGroup(name);
        }}
        onRenameGroup={renameBotGroup}
        onReorderGroups={reorderBotGroups}
        onDeleteGroup={deleteBotGroup}
        onSetSortMode={setSidebarSortMode}
        onReorderItems={reorderSidebarItems}
        onReorderPins={reorderSidebarPins}
        onClose={() => setShowManageGroups(false)}
      />

      <GroupCreateModal
        visible={showCreateGroupChat}
        language={language}
        bots={bots}
        botGroups={botGroups}
        onCreateStandalone={createGroupChat}
        onCreated={(gc) => router.push(`/groups/${encodeURIComponent(gc.id)}` as Href)}
        onClose={() => setShowCreateGroupChat(false)}
      />

      <MobileGuidedCreateSheet
        visible={showGuidedCreate}
        language={language}
        preferredKind="auto"
        onClose={() => setShowGuidedCreate(false)}
      />

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={searchGlobal}
        onSelectHit={(hit) => {
          const projectHref = resolveGlobalSearchProjectHref(hit);
          if (projectHref) {
            router.push(projectHref as Href);
          } else if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            router.push(`/groups/${encodeURIComponent(hit.groupChatId ?? hit.id)}` as Href);
          } else if (hit.kind === 'flow') {
            router.push(`/flows/${encodeURIComponent(hit.id)}` as Href);
          } else if (hit.kind === 'schedule') {
            router.push((hit.id ? `/schedules/${encodeURIComponent(hit.id)}` : '/schedules') as Href);
          } else if (hit.botId) {
            router.push(
              (hit.sessionId
                ? `/bots/${encodeURIComponent(hit.botId)}?sessionId=${encodeURIComponent(hit.sessionId)}`
                : `/bots/${encodeURIComponent(hit.botId)}`) as Href,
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
          testID="bots.workspaceToolsMenu"
          onClose={() => setShowWorkspaceTools(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bannerStack: {
    gap: 12,
    marginBottom: 8,
  },
  aclBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitleSpacing: {
    marginTop: 4,
    marginBottom: 8,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  emptyWrap: { alignItems: 'center', paddingVertical: 56 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  archivedHeader: {
    marginTop: 12,
    marginBottom: 8,
  },
});
