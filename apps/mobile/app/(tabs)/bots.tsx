import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { BotEditorModal } from '../../src/components/BotEditorModal';
import { ConnectionDot } from '../../src/components/ConnectionDot';
import { MobileBotAvatar, MobileGroupAvatar } from '../../src/components/EntityAvatar';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { GroupCreateModal } from '../../src/components/GroupChatModals';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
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
import { partitionMobileRoster, type MobileRosterEntry } from '../../src/features/groups/rosterLayout';
import { useRosterPrefsStore } from '../../src/features/groups/rosterPrefsStore';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  canViewLibraryOnHost,
  getAclRoleLabel,
  getBotAclMode,
  getGroupAclMode,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import {
  useAttentionStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import type { MobileTheme } from '../../src/theme/tokens';

type RosterEntry = MobileRosterEntry;

function displayHostName(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'Mac';
  if (trimmed.includes('·')) {
    const first = trimmed.split('·')[0]?.trim();
    if (first && !/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(first)) return first;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(trimmed)) return 'Mac';
  return trimmed;
}

type RosterFlatRow =
  | { key: string; kind: 'sectionLabel'; label: string }
  | {
      key: string;
      kind: 'groupHeader';
      groupId: string;
      title: string;
      count: number;
      collapsed: boolean;
      canManage: boolean;
    }
  | {
      key: string;
      kind: 'bot';
      entry: Extract<RosterEntry, { kind: 'bot' }>;
      cardIndex: number;
      isFirst: boolean;
      isLast: boolean;
      isRunning: boolean;
      hasPendingAttention: boolean;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'groupChat';
      entry: Extract<RosterEntry, { kind: 'group' }>;
      cardIndex: number;
      isFirst: boolean;
      isLast: boolean;
      members: readonly MobileBotSummary[];
      subtitle: string;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'archivedToggle';
      open: boolean;
      loading: boolean;
      count: number;
    }
  | { key: string; kind: 'archivedHint'; text: string }
  | { key: string; kind: 'archivedBot'; bot: MobileBotSummary }
  | { key: string; kind: 'archivedGroup'; groupChat: MobileGroupChat };

const flatRowKeyExtractor = (row: RosterFlatRow) => row.key;

const BotRosterRow = React.memo(function BotRosterRow(props: {
  entry: Extract<RosterEntry, { kind: 'bot' }>;
  cardIndex: number;
  isFirst: boolean;
  isLast: boolean;
  isRunning: boolean;
  hasPendingAttention: boolean;
  readOnly: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPressBot: (botId: string) => void;
  onLongPressEntry: (entry: RosterEntry) => void;
}) {
  const { entry, isFirst, isLast, isRunning, hasPendingAttention, readOnly, language, theme } = props;
  const bot = entry.bot;
  const liveState = bot.archived ? 'offline' : hasPendingAttention ? 'waiting' : isRunning ? 'working' : 'idle';

  return (
    <Pressable
      onPress={() => props.onPressBot(bot.id)}
      onLongPress={() => props.onLongPressEntry(entry)}
      style={({ pressed }) => [
        styles.botRow,
        styles.cardRowFrame,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: isFirst ? StyleSheet.hairlineWidth : StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          marginBottom: isLast ? 14 : 0,
        },
      ]}
    >
      <MobileBotAvatar bot={bot} size={42} state={liveState} cutoutColor={theme.colors.surface} />

      <View style={styles.botCopy}>
        <View style={styles.botTitleLine}>
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.typography.base + 1.5,
              fontWeight: '600',
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {bot.name}
          </Text>
          {readOnly ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
              {tMobile(language, 'common.state.readOnly')}
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            color: theme.colors.muted,
            fontSize: theme.typography.base - 0.5,
            lineHeight: 19,
            marginTop: 3,
          }}
          numberOfLines={1}
        >
          {bot.summary ?? bot.role ?? ''}
        </Text>
      </View>

      <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
    </Pressable>
  );
});

const GroupRosterRow = React.memo(function GroupRosterRow(props: {
  entry: Extract<RosterEntry, { kind: 'group' }>;
  isFirst: boolean;
  isLast: boolean;
  members: readonly MobileBotSummary[];
  subtitle: string;
  readOnly: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPressGroup: (groupId: string) => void;
  onLongPressEntry: (entry: RosterEntry) => void;
}) {
  const { entry, isFirst, isLast, members, subtitle, readOnly, language, theme } = props;
  const gc = entry.groupChat;

  return (
    <Pressable
      onPress={() => props.onPressGroup(gc.id)}
      onLongPress={() => props.onLongPressEntry(entry)}
      style={({ pressed }) => [
        styles.botRow,
        styles.cardRowFrame,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          marginBottom: isLast ? 14 : 0,
        },
      ]}
    >
      <MobileGroupAvatar members={members} fallbackId={gc.id} fallbackName={gc.name} size={42} />

      <View style={styles.botCopy}>
        <View style={styles.botTitleLine}>
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.typography.base + 1.5,
              fontWeight: '600',
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {gc.name}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {tMobile(language, 'mobile.bots.bots', { count: gc.memberBotIds.length })}
          </Text>
          {readOnly ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
              {tMobile(language, 'common.state.readOnly')}
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            color: theme.colors.muted,
            fontSize: theme.typography.base - 0.5,
            lineHeight: 19,
            marginTop: 3,
          }}
          numberOfLines={1}
        >
          {subtitle}
        </Text>
      </View>

      <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
    </Pressable>
  );
});

export default function BotsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const { language, connectionState, hydrationState, activeHost, effectiveAcl, hostCapabilities, hostPoolEntries } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        connectionState: s.connectionState,
        hydrationState: s.hydrationState,
        activeHost: s.activeHost,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        hostPoolEntries: s.hostPoolEntries,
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
  const activeBotIds = useRunStreamStore((s) => s.activeBotIds);
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    switchHost,
    renameHost,
    removeHost,
    refreshWorkspace,
    toggleSidebarPin,
    assignBotGroup,
    createBotGroup,
    renameBotGroup,
    reorderBotGroups,
    deleteBotGroup,
    setSidebarSortMode,
    reorderSidebarItems,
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
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedBotGroupIds);
  const toggleGroupCollapsed = useRosterPrefsStore((s) => s.toggleBotGroupCollapsed);
  const [actionEntry, setActionEntry] = useState<RosterEntry | null>(null);
  const [showCreateSheet, setShowCreateSheet] = useState(false);
  const [showGuidedCreate, setShowGuidedCreate] = useState(false);
  const [modelReadiness, setModelReadiness] = useState<MobileModelReadinessSummary | null>(null);
  const [showManageGroups, setShowManageGroups] = useState(false);
  const [showCreateGroupChat, setShowCreateGroupChat] = useState(false);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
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
  const otherHostPending = useMemo(
    () =>
      hostPoolEntries.some((entry) => entry.profile.hostId !== activeHost?.hostId && entry.pendingAttentionCount > 0),
    [activeHost?.hostId, hostPoolEntries],
  );

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pinSet = useMemo(() => new Set((sidebarPrefs?.pins ?? []).map((p) => `${p.kind}:${p.id}`)), [sidebarPrefs]);
  const pendingBotIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of attentions) {
      if (item.status === 'pending' && typeof item.details?.botId === 'string') {
        set.add(item.details.botId);
      }
    }
    return set;
  }, [attentions]);

  const roster = useMemo(
    () =>
      partitionMobileRoster({
        bots,
        groupChats,
        botGroups,
        sidebarPrefs,
        ownerAccess,
      }),
    [bots, groupChats, botGroups, sidebarPrefs, ownerAccess],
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
    (botId: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      router.push(`/bots/${encodeURIComponent(botId)}`);
    },
    [router],
  );

  const handlePressGroup = useCallback(
    (groupId: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      router.push(`/groups/${encodeURIComponent(groupId)}` as Href);
    },
    [router],
  );

  const flatRows = useMemo<RosterFlatRow[]>(() => {
    const rows: RosterFlatRow[] = [];
    const appendEntries = (entries: readonly RosterEntry[], sectionKey: string) => {
      const len = entries.length;
      for (let idx = 0; idx < len; idx++) {
        const entry = entries[idx]!;
        const isFirst = idx === 0;
        const isLast = idx === len - 1;
        if (entry.kind === 'group') {
          const gc = entry.groupChat;
          const members = gc.memberBotIds
            .map((id) => botsById.get(id))
            .filter((b): b is MobileBotSummary => Boolean(b));
          const subtitle =
            members.length > 0
              ? members
                  .slice(0, 3)
                  .map((m) => m.name)
                  .join(' · ')
              : tMobile(language, 'mobile.bots.groupChat');
          rows.push({
            key: `${sectionKey}:group:${gc.id}`,
            kind: 'groupChat',
            entry,
            cardIndex: idx,
            isFirst,
            isLast,
            members,
            subtitle,
            readOnly: getGroupAclMode(effectiveAcl, gc.id) === 'read_only',
          });
        } else {
          const bot = entry.bot;
          rows.push({
            key: `${sectionKey}:bot:${bot.id}`,
            kind: 'bot',
            entry,
            cardIndex: idx,
            isFirst,
            isLast,
            isRunning: activeBotIds.has(bot.id),
            hasPendingAttention: pendingBotIds.has(bot.id),
            readOnly: getBotAclMode(effectiveAcl, bot.id) === 'read_only',
          });
        }
      }
    };

    if (roster.pinnedEntries.length > 0) {
      rows.push({
        key: 'sec:pinned',
        kind: 'sectionLabel',
        label: tMobile(language, 'mobile.bots.pinned'),
      });
      appendEntries(roster.pinnedEntries, 'pinned');
    }

    if (!roster.hasGroups) {
      appendEntries(roster.regularEntries, 'regular');
    } else {
      for (const { group, items } of roster.groupedSections) {
        const collapsed = Boolean(collapsedGroups[group.id]);
        rows.push({
          key: `gh:${group.id}`,
          kind: 'groupHeader',
          groupId: group.id,
          title: group.name,
          count: items.length,
          collapsed,
          canManage: ownerAccess,
        });
        if (!collapsed) {
          appendEntries(items, `grp:${group.id}`);
        }
      }

      if (roster.ungroupedEntries.length > 0) {
        const collapsed = Boolean(collapsedGroups.__ungrouped__);
        rows.push({
          key: 'gh:__ungrouped__',
          kind: 'groupHeader',
          groupId: '__ungrouped__',
          title: tMobile(language, 'mobile.bots.ungrouped'),
          count: roster.ungroupedEntries.length,
          collapsed,
          canManage: false,
        });
        if (!collapsed) {
          appendEntries(roster.ungroupedEntries, 'ungrouped');
        }
      }
    }

    if (ownerAccess && isOnline) {
      rows.push({
        key: 'archived:toggle',
        kind: 'archivedToggle',
        open: archivedOpen,
        loading: archivedLoading,
        count: archivedBots.length + archivedGroups.length,
      });
      if (archivedOpen) {
        if (archivedLoading) {
          rows.push({
            key: 'archived:loading',
            kind: 'archivedHint',
            text: tMobile(language, 'mobile.bots.loading'),
          });
        } else if (archivedBots.length === 0 && archivedGroups.length === 0) {
          rows.push({
            key: 'archived:empty',
            kind: 'archivedHint',
            text: tMobile(language, 'mobile.bots.noArchivedBotsOrGroup'),
          });
        } else {
          for (const bot of archivedBots) {
            rows.push({ key: `arch-bot-${bot.id}`, kind: 'archivedBot', bot });
          }
          for (const gc of archivedGroups) {
            rows.push({ key: `arch-gc-${gc.id}`, kind: 'archivedGroup', groupChat: gc });
          }
        }
      }
    }

    return rows;
  }, [
    activeBotIds,
    archivedBots,
    archivedGroups,
    archivedLoading,
    archivedOpen,
    botsById,
    collapsedGroups,
    effectiveAcl,
    isOnline,
    language,
    ownerAccess,
    pendingBotIds,
    roster,
  ]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<RosterFlatRow>) => {
      switch (item.kind) {
        case 'sectionLabel':
          return (
            <Text style={[styles.sectionTitle, styles.sectionTitleSpacing, { color: theme.colors.muted }]}>
              {item.label}
            </Text>
          );
        case 'groupHeader':
          return (
            <View style={[styles.sectionHeaderRow, styles.sectionTitleSpacing]}>
              <Pressable onPress={() => toggleGroupCollapsed(item.groupId)} style={[styles.sectionHeader, { flex: 1 }]}>
                <Reicon
                  name={item.collapsed ? 'chevronRight' : 'chevronDown'}
                  color={theme.colors.muted}
                  size={14}
                  boxSize={16}
                />
                <Text style={[styles.sectionTitle, { color: theme.colors.muted }]} numberOfLines={1}>
                  {item.title}
                </Text>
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
            <BotRosterRow
              entry={item.entry}
              cardIndex={item.cardIndex}
              isFirst={item.isFirst}
              isLast={item.isLast}
              isRunning={item.isRunning}
              hasPendingAttention={item.hasPendingAttention}
              readOnly={item.readOnly}
              language={language}
              theme={theme}
              onPressBot={handlePressBot}
              onLongPressEntry={openEntryActions}
            />
          );
        case 'groupChat':
          return (
            <GroupRosterRow
              entry={item.entry}
              isFirst={item.isFirst}
              isLast={item.isLast}
              members={item.members}
              subtitle={item.subtitle}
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
            <View
              style={[styles.archivedRow, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
                  {item.bot.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  BOT
                </Text>
              </View>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  onPress={() =>
                    void restoreBot(item.bot.id, item.bot.version ?? 1)
                      .then(refreshArchivedLists)
                      .catch(() => {})
                  }
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(language, 'common.action.restore')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => confirmDeleteArchivedBot(item.bot)}
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(language, 'common.action.delete')}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        case 'archivedGroup':
          return (
            <View
              style={[styles.archivedRow, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
                  {item.groupChat.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {tMobile(language, 'mobile.bots.groupMembers', { count: item.groupChat.memberBotIds.length })}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  onPress={() =>
                    void restoreGroupChat(item.groupChat.id, item.groupChat.version)
                      .then(refreshArchivedLists)
                      .catch(() => {})
                  }
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(language, 'common.action.restore')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => confirmDeleteArchivedGroup(item.groupChat)}
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(language, 'common.action.delete')}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
      }
    },
    [
      confirmDeleteArchivedBot,
      confirmDeleteArchivedGroup,
      handlePressBot,
      handlePressGroup,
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
          hostName={displayHostName(activeHost?.hostName)}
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

        {!ownerAccess ? (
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
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Reicon name="sparkles" color="#FFFFFF" size={14} boxSize={16} />
                  <Text style={{ color: '#FFFFFF', fontSize: 13.5, fontWeight: '600' }}>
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
          hostLabel={displayHostName(activeHost?.hostName)}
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
          {/* Static header outside FlatList: uses crisp surface pills instead of scrolling UIVisualEffectViews. */}
          <View
            style={[
              styles.topBarShell,
              {
                paddingHorizontal: adaptive.horizontalPadding,
                maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              },
            ]}
          >
            <View style={styles.topRow}>
              <Text style={{ color: theme.colors.text, fontSize: 32, fontWeight: '700', letterSpacing: -0.7 }}>
                {translateMobile(language, 'tabBots')}
              </Text>

              <View style={styles.topRightActions}>
                <Pressable
                  onPress={() => {
                    if (Platform.OS === 'ios') {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                    }
                    setShowHostSwitcher(true);
                  }}
                  style={[styles.hostPill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <ConnectionDot status={resolveClientConnectionIndicator(connectionState).status} size={8} />
                  <Text
                    style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500', maxWidth: 112 }}
                    numberOfLines={1}
                  >
                    {displayHostName(activeHost?.hostName)}
                  </Text>
                  {otherHostPending ? <View style={[styles.dot, { backgroundColor: theme.colors.action }]} /> : null}
                  <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
                </Pressable>

                {allowLibrary ? (
                  <Pressable
                    onPress={() => {
                      if (Platform.OS === 'ios') {
                        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                      }
                      router.push('/library' as Href);
                    }}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={tMobile(language, 'mobile.library.title')}
                    testID="bots.headerLibraryButton"
                    style={[
                      styles.iconActionPill,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    <Reicon name="library" color={theme.colors.text} size={16} boxSize={20} />
                  </Pressable>
                ) : null}

                {allowGlobalSearch ? (
                  <Pressable
                    onPress={() => {
                      if (Platform.OS === 'ios') {
                        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                      }
                      setShowGlobalSearch(true);
                    }}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
                    testID="bots.headerSearchButton"
                    style={[
                      styles.iconActionPill,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    <Reicon name="search" color={theme.colors.text} size={16} boxSize={20} />
                  </Pressable>
                ) : null}

                <Pressable
                  onPress={() => {
                    if (Platform.OS === 'ios') {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                    }
                    if (showPlusHeaderAction) {
                      setShowCreateSheet(true);
                    } else {
                      setShowManageGroups(true);
                    }
                  }}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={
                    showPlusHeaderAction
                      ? tMobile(language, 'mobile.bots.createBotGroupChatOr')
                      : tMobile(language, 'mobile.bots.sortOptions')
                  }
                  testID="bots.headerActionButton"
                  style={[
                    styles.iconActionPill,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                >
                  <Reicon
                    name={showPlusHeaderAction ? 'plus' : 'sliders'}
                    color={theme.colors.text}
                    size={17}
                    boxSize={20}
                  />
                </Pressable>
              </View>
            </View>
          </View>

          <FlatList
            data={flatRows}
            keyExtractor={flatRowKeyExtractor}
            renderItem={renderItem}
            ListHeaderComponent={listHeader}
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

      <HostSwitcherModal
        visible={showHostSwitcher}
        language={language}
        entries={hostPoolEntries}
        activeHostId={activeHost?.hostId ?? null}
        onSwitch={(hostId) => {
          setShowHostSwitcher(false);
          void switchHost(hostId);
        }}
        onRename={renameHost}
        onRemove={async (hostId) => {
          const empty = await removeHost(hostId);
          setShowHostSwitcher(false);
          if (empty) router.replace('/pair');
        }}
        onAddNew={() => router.push('/pair')}
        onClose={() => setShowHostSwitcher(false)}
      />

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
        regularEntries={roster.regularEntries}
        onCreateGroup={async (name) => {
          await createBotGroup(name);
        }}
        onRenameGroup={renameBotGroup}
        onReorderGroups={reorderBotGroups}
        onDeleteGroup={deleteBotGroup}
        onSetSortMode={setSidebarSortMode}
        onReorderItems={reorderSidebarItems}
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
          if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            router.push(`/groups/${encodeURIComponent(hit.groupChatId ?? hit.id)}` as Href);
          } else if (hit.kind === 'flow') {
            router.push(`/flows/${encodeURIComponent(hit.id)}` as Href);
          } else if (hit.kind === 'schedule') {
            router.push('/(tabs)/flows?segment=schedules' as Href);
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
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topBarShell: {
    width: '100%',
    alignSelf: 'center',
    paddingTop: 12,
    paddingBottom: 6,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 4,
  },
  topRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  hostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  iconActionPill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
  archivedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
  },
  archivedBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
  cardRowFrame: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    paddingHorizontal: 16,
    paddingVertical: 15,
  },
  botRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  groupAvatarGrid: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 2,
    overflow: 'hidden',
  },
  groupAvatarCell: {
    width: 18,
    height: 18,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveDot: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 11,
    height: 11,
    borderRadius: 6,
    borderWidth: 2,
  },
  botCopy: { flex: 1, minWidth: 0 },
  botTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
