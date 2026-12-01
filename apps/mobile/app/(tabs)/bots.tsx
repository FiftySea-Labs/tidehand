import React, { useCallback, useMemo, useState } from 'react';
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
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { BotEditorModal } from '../../src/components/BotEditorModal';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { GroupCreateModal } from '../../src/components/GroupChatModals';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import {
  ManageGroupsAndSortModal,
  RosterCreateActionSheet,
  RosterRowActionSheet,
} from '../../src/components/RosterManagementModals';
import { StatusPill } from '../../src/components/StatusPill';
import { UpdateReadyBanner } from '../../src/components/UpdateReadyBanner';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileBotSummary } from '../../src/features/bots/botChatStore';
import type { MobileGroupChat } from '../../src/features/groups/groupChatStore';
import { partitionMobileRoster, type MobileRosterEntry } from '../../src/features/groups/rosterLayout';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  getAclRoleLabel,
  getBotAclMode,
  getGroupAclMode,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import { translateMobile, type MobileLanguage } from '../../src/i18n';
import {
  useAttentionStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import type { MobileTheme } from '../../src/theme/tokens';

interface AvatarPalette {
  bg: string;
  fg: string;
}

type RosterEntry = MobileRosterEntry;

const LIGHT_AVATAR_PALETTES: readonly AvatarPalette[] = [
  { bg: '#F7E7E2', fg: '#B93E28' },
  { bg: '#E6EEF8', fg: '#2556A6' },
  { bg: '#E6F1EA', fg: '#1F6B46' },
  { bg: '#F6EFE1', fg: '#8F5512' },
];

const DARK_AVATAR_PALETTES: readonly AvatarPalette[] = [
  { bg: '#3A2520', fg: '#FFA08E' },
  { bg: '#1D2C42', fg: '#8CBCFF' },
  { bg: '#1B3126', fg: '#78D7A5' },
  { bg: '#352A18', fg: '#F3C172' },
];

function resolveBotAvatarPalette(index: number, scheme: 'light' | 'dark'): AvatarPalette {
  const list = scheme === 'dark' ? DARK_AVATAR_PALETTES : LIGHT_AVATAR_PALETTES;
  return list[index % list.length]!;
}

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
  const { entry, cardIndex, isFirst, isLast, isRunning, hasPendingAttention, readOnly, language, theme } = props;
  const bot = entry.bot;
  const palette = resolveBotAvatarPalette(cardIndex, theme.scheme);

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
      <View style={[styles.avatar, { backgroundColor: palette.bg }]}>
        <Text style={{ color: palette.fg, fontSize: 16, fontWeight: '700' }}>
          {bot.name.slice(0, 1).toUpperCase()}
        </Text>
        {isRunning || hasPendingAttention ? (
          <View
            style={[
              styles.liveDot,
              {
                backgroundColor: hasPendingAttention ? theme.colors.action : theme.colors.success,
                borderColor: theme.colors.surface,
              },
            ]}
          />
        ) : null}
      </View>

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
              {language === 'zh-CN' ? '只读' : 'Read-only'}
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
  const avatarItems = members.length > 0 ? members.slice(0, 4) : [{ id: gc.id, name: gc.name }];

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
      <View
        style={[
          styles.groupAvatarGrid,
          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
        ]}
      >
        {avatarItems.map((m, mIdx) => {
          const mp = resolveBotAvatarPalette(mIdx, theme.scheme);
          return (
            <View key={m.id} style={[styles.groupAvatarCell, { backgroundColor: mp.bg }]}>
              <Text style={{ color: mp.fg, fontSize: 10, fontWeight: '700' }}>
                {m.name.slice(0, 1).toUpperCase()}
              </Text>
            </View>
          );
        })}
      </View>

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
            {language === 'zh-CN' ? `${gc.memberBotIds.length} 人群` : `${gc.memberBotIds.length} BOTs`}
          </Text>
          {readOnly ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
              {language === 'zh-CN' ? '只读' : 'Read-only'}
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
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const { language, connectionState, activeHost, effectiveAcl, hostCapabilities, hostPoolEntries } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        connectionState: s.connectionState,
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
  } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [actionEntry, setActionEntry] = useState<RosterEntry | null>(null);
  const [showCreateSheet, setShowCreateSheet] = useState(false);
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
        language === 'zh-CN' ? '永久删除 BOT' : 'Delete BOT permanently',
        language === 'zh-CN'
          ? `确定永久删除「${bot.name}」及其会话与定时记录？此操作不可恢复（外部绑定文件夹不会被删）。`
          : `Permanently delete "${bot.name}" and its conversations/schedules? This cannot be undone.`,
        [
          { text: language === 'zh-CN' ? '取消' : 'Cancel', style: 'cancel' },
          {
            text: language === 'zh-CN' ? '永久删除' : 'Delete',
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
        language === 'zh-CN' ? '永久删除群聊' : 'Delete group chat permanently',
        language === 'zh-CN'
          ? `确定永久删除群聊「${gc.name}」及其群聊历史？成员 BOT 不会被删除。`
          : `Permanently delete group chat "${gc.name}" and its history? Member BOTs stay intact.`,
        [
          { text: language === 'zh-CN' ? '取消' : 'Cancel', style: 'cancel' },
          {
            text: language === 'zh-CN' ? '永久删除' : 'Delete',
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
  const isLan = isOnline && (connectionState.route === 'lan' || connectionState.route === 'overlay');
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const showPlusHeaderAction = ownerAccess || allowCreateBot;
  const otherHostPending = useMemo(
    () =>
      hostPoolEntries.some(
        (entry) => entry.profile.hostId !== activeHost?.hostId && entry.pendingAttentionCount > 0,
      ),
    [activeHost?.hostId, hostPoolEntries],
  );

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pinSet = useMemo(
    () => new Set((sidebarPrefs?.pins ?? []).map((p) => `${p.kind}:${p.id}`)),
    [sidebarPrefs],
  );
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

  const toggleGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }, []);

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
              : language === 'zh-CN'
                ? '多 BOT 群聊'
                : 'Group chat';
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
        label: language === 'zh-CN' ? '置顶' : 'Pinned',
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
          title: language === 'zh-CN' ? '未分组' : 'Ungrouped',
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
            text: language === 'zh-CN' ? '加载中…' : 'Loading…',
          });
        } else if (archivedBots.length === 0 && archivedGroups.length === 0) {
          rows.push({
            key: 'archived:empty',
            kind: 'archivedHint',
            text: language === 'zh-CN' ? '暂无已归档的 BOT 或群聊' : 'No archived BOTs or group chats',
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
              <Pressable
                onPress={() => toggleGroupCollapsed(item.groupId)}
                style={[styles.sectionHeader, { flex: 1 }]}
              >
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
                {language === 'zh-CN' ? '已归档 BOT 与群聊' : 'Archived BOTs & groups'}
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
              style={[
                styles.archivedRow,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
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
                    {language === 'zh-CN' ? '恢复' : 'Restore'}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => confirmDeleteArchivedBot(item.bot)}
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
                    {language === 'zh-CN' ? '删除' : 'Delete'}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        case 'archivedGroup':
          return (
            <View
              style={[
                styles.archivedRow,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
                  {item.groupChat.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {language === 'zh-CN'
                    ? `群聊 · ${item.groupChat.memberBotIds.length} 位成员`
                    : `Group · ${item.groupChat.memberBotIds.length} members`}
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
                    {language === 'zh-CN' ? '恢复' : 'Restore'}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => confirmDeleteArchivedGroup(item.groupChat)}
                  style={[styles.archivedBtn, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
                    {language === 'zh-CN' ? '删除' : 'Delete'}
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
      paddingBottom: FLOATING_TAB_BAR_CLEARANCE + 16,
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.horizontalPadding, adaptive.isWide, adaptive.maxContentWidth],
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

        {!ownerAccess ? (
          <View style={[styles.aclBanner, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="shieldCheck" color={theme.colors.textSecondary} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500', flex: 1 }}>
              {getAclRoleLabel(effectiveAcl, language)}
            </Text>
          </View>
        ) : null}

        {roster.allEntries.length === 0 ? (
          <View style={styles.emptyWrap}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base }}>
              {translateMobile(language, 'emptyBots')}
            </Text>
          </View>
        ) : null}
      </View>
    ),
    [
      connectionState,
      effectiveAcl,
      language,
      ownerAccess,
      refreshWorkspace,
      roster.allEntries.length,
      router,
      theme.colors.muted,
      theme.colors.quiet,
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
              style={[
                styles.hostPill,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <View
                style={[
                  styles.dot,
                  {
                    backgroundColor: isOnline
                      ? isLan
                        ? theme.colors.success
                        : theme.colors.accent
                      : theme.colors.muted,
                  },
                ]}
              />
              <Text
                style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500', maxWidth: 112 }}
                numberOfLines={1}
              >
                {displayHostName(activeHost?.hostName)}
              </Text>
              {otherHostPending ? <View style={[styles.dot, { backgroundColor: theme.colors.action }]} /> : null}
              <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
            </Pressable>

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
                accessibilityLabel={language === 'zh-CN' ? '全局搜索' : 'Global search'}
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
                  ? language === 'zh-CN'
                    ? '新建 BOT、群聊或管理分组'
                    : 'Create BOT, group chat, or manage groups'
                  : language === 'zh-CN'
                    ? '排序方式'
                    : 'Sort options'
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

      {showHostSwitcher ? (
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
      ) : null}

      {actionEntry ? (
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
      ) : null}

      {showCreateSheet ? (
        <RosterCreateActionSheet
          visible={showCreateSheet}
          language={language}
          canCreateBot={allowCreateBot}
          canStartGroupChat={ownerAccess && bots.length > 0}
          onCreateBot={() => setShowCreateBot(true)}
          onStartGroupChat={() => setShowCreateGroupChat(true)}
          onManageGroups={() => setShowManageGroups(true)}
          onClose={() => setShowCreateSheet(false)}
        />
      ) : null}

      {showCreateBot ? (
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
      ) : null}

      {showManageGroups ? (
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
      ) : null}

      {showCreateGroupChat ? (
        <GroupCreateModal
          visible={showCreateGroupChat}
          language={language}
          bots={bots}
          botGroups={botGroups}
          onCreateStandalone={createGroupChat}
          onCreated={(gc) => router.push(`/groups/${encodeURIComponent(gc.id)}` as Href)}
          onClose={() => setShowCreateGroupChat(false)}
        />
      ) : null}

      {showGlobalSearch ? (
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
      ) : null}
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
