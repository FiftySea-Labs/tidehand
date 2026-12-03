import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import { partitionMobileRoster, type MobileRosterEntry } from '../features/groups/rosterLayout';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  getBotAclMode,
  getGroupAclMode,
  isOwnerAcl,
} from '../features/security/aclPermissions';
import { createModalTransitionController } from '../features/ui/modalTransition';
import { tMobile, translateMobile } from '../i18n';
import { useAttentionStore, useHostSessionStore, useRosterStore, useRunStreamStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { BotEditorModal } from './BotEditorModal';
import { MobileBotAvatar, MobileGroupAvatar } from './EntityAvatar';
import { GlobalSearchModal } from './GlobalSearchModal';
import { GroupCreateModal } from './GroupChatModals';
import { HostSwitcherModal } from './HostSwitcherModal';
import { Reicon } from './Reicon';
import { ManageGroupsAndSortModal, RosterCreateActionSheet, RosterRowActionSheet } from './RosterManagementModals';

function formatHostPillLabel(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'Mac';
  if (trimmed.includes('·')) {
    const first = trimmed.split('·')[0]?.trim();
    if (first && !/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(first)) return first;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(trimmed)) return 'Mac';
  return trimmed;
}

type MasterRow =
  | { key: string; kind: 'sectionLabel'; label: string }
  | { key: string; kind: 'groupHeader'; groupId: string; title: string; count: number; collapsed: boolean }
  | {
      key: string;
      kind: 'bot';
      entry: Extract<MobileRosterEntry, { kind: 'bot' }>;
      isRunning: boolean;
      hasPendingAttention: boolean;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'groupChat';
      entry: Extract<MobileRosterEntry, { kind: 'group' }>;
      members: readonly MobileBotSummary[];
      subtitle: string;
      readOnly: boolean;
    };

const masterRowKeyExtractor = (row: MasterRow) => row.key;

/**
 * Unfrozen live BOT & Group Chat sidebar list for the tablet Master column and
 * `medium` slide-over drawer. Rendered inside `AdaptiveTabletShell` outside `<Stack />`
 * so `enableFreeze(true)` never pauses live running dots or pending attention badges.
 */
export const TabletBotsMasterPane = React.memo(function TabletBotsMasterPane(props: {
  activeEntityKind: 'bot' | 'group' | 'flow' | null;
  activeEntityId: string | null;
  onSelectBot: (botId: string, sessionId?: string) => void;
  onSelectGroup: (groupId: string) => void;
  onSelectFlow?: (flowId: string) => void;
  onSelectSchedules?: () => void;
  onCloseDrawer?: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, connectionState, activeHost, hostPoolEntries, effectiveAcl, hostCapabilities } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        connectionState: s.connectionState,
        activeHost: s.activeHost,
        hostPoolEntries: s.hostPoolEntries,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
      })),
    );
  const { bots, botGroups, groupChats, sidebarPrefs } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
      groupChats: s.groupChats,
      sidebarPrefs: s.sidebarPrefs,
    })),
  );
  const activeBotSet = useRunStreamStore((s) => s.activeBotIds);
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    refreshWorkspace,
    switchHost,
    renameHost,
    removeHost,
    createBot,
    createGroupChat,
    createBotGroup,
    renameBotGroup,
    reorderBotGroups,
    deleteBotGroup,
    assignBotGroup,
    toggleSidebarPin,
    setSidebarSortMode,
    reorderSidebarItems,
    searchGlobal,
  } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showCreateSheet, setShowCreateSheet] = useState(false);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showCreateGroupChat, setShowCreateGroupChat] = useState(false);
  const [showManageGroups, setShowManageGroups] = useState(false);
  const [actionEntry, setActionEntry] = useState<MobileRosterEntry | null>(null);
  const createMenuTransitionRef = useRef(createModalTransitionController());

  useEffect(() => {
    const controller = createMenuTransitionRef.current;
    return () => controller.cancel();
  }, []);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const showPlusAction = ownerAccess || allowCreateBot;

  const pendingBotSet = useMemo(() => {
    const ids = new Set<string>();
    for (const item of attentions) {
      if (item.status === 'pending' && typeof item.details?.botId === 'string') {
        ids.add(item.details.botId);
      }
    }
    return ids;
  }, [attentions]);
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pinSet = useMemo(() => new Set((sidebarPrefs?.pins ?? []).map((p) => `${p.kind}:${p.id}`)), [sidebarPrefs]);

  const roster = useMemo(
    () =>
      partitionMobileRoster({
        bots,
        groupChats,
        botGroups,
        sidebarPrefs,
        ownerAccess,
      }),
    [botGroups, bots, groupChats, ownerAccess, sidebarPrefs],
  );

  const flatRows = useMemo<MasterRow[]>(() => {
    const rows: MasterRow[] = [];
    const appendEntries = (entries: readonly MobileRosterEntry[], sectionKey: string) => {
      for (const entry of entries) {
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
            isRunning: activeBotSet.has(bot.id),
            hasPendingAttention: pendingBotSet.has(bot.id),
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
        });
        if (!collapsed) appendEntries(items, `grp:${group.id}`);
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
        });
        if (!collapsed) appendEntries(roster.ungroupedEntries, 'ungrouped');
      }
    }
    return rows;
  }, [activeBotSet, botsById, collapsedGroups, effectiveAcl, language, pendingBotSet, roster]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<MasterRow>) => {
      if (item.kind === 'sectionLabel') {
        return (
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {item.label}
          </Text>
        );
      }
      if (item.kind === 'groupHeader') {
        return (
          <Pressable
            onPress={() => setCollapsedGroups((prev) => ({ ...prev, [item.groupId]: !prev[item.groupId] }))}
            style={styles.groupHeader}
          >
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

      if (item.kind === 'groupChat') {
        const gc = item.entry.groupChat;
        const selected = props.activeEntityKind === 'group' && props.activeEntityId === gc.id;
        return (
          <Pressable
            testID={`tabletMaster.group.${gc.id}`}
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              }
              props.onSelectGroup(gc.id);
            }}
            onLongPress={() => setActionEntry(item.entry)}
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
              },
            ]}
          >
            <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
            <MobileGroupAvatar members={item.members} fallbackId={gc.id} fallbackName={gc.name} size={34} />
            <View style={styles.rowBody}>
              <Text
                style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
                numberOfLines={1}
              >
                {gc.name}
              </Text>
              <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                {item.subtitle}
              </Text>
            </View>
          </Pressable>
        );
      }

      const bot = item.entry.bot;
      const selected = props.activeEntityKind === 'bot' && props.activeEntityId === bot.id;
      const avatarState = item.hasPendingAttention ? 'waiting' : item.isRunning ? 'working' : 'idle';

      return (
        <Pressable
          testID={`tabletMaster.bot.${bot.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            }
            props.onSelectBot(bot.id);
          }}
          onLongPress={() => setActionEntry(item.entry)}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
          <MobileBotAvatar bot={bot} size={34} state={avatarState} />
          <View style={styles.rowBody}>
            <View style={styles.rowTitleLine}>
              <Text
                style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
                numberOfLines={1}
              >
                {bot.name}
              </Text>
              {item.hasPendingAttention ? (
                <View style={[styles.statusBadgeDot, { backgroundColor: theme.colors.warningFg }]} />
              ) : item.isRunning ? (
                <View style={[styles.statusBadgeDot, { backgroundColor: theme.colors.accent }]} />
              ) : null}
            </View>
            <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
              {bot.summary || bot.role || translateMobile(language, 'tabBots')}
            </Text>
          </View>
        </Pressable>
      );
    },
    [language, props, theme.colors],
  );

  return (
    <View
      testID="tablet.botsMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface,
          paddingTop: Math.max(insets.top, 12) + 4,
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => setShowHostSwitcher(true)}
          style={({ pressed }) => [
            styles.hostPill,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={[styles.hostDot, { backgroundColor: isOnline ? theme.colors.success : theme.colors.muted }]} />
          <Text style={[styles.hostLabel, { color: theme.colors.text }]} numberOfLines={1}>
            {formatHostPillLabel(activeHost?.hostName)}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
        </Pressable>

        <View style={styles.headerActions}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={() => setShowGlobalSearch(true)}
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
          {showPlusAction ? (
            <Pressable
              onPress={() => setShowCreateSheet(true)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.bots.newBot')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="plus" color={theme.colors.textSecondary} size={18} />
            </Pressable>
          ) : null}
          {props.onCloseDrawer ? (
            <Pressable
              onPress={props.onCloseDrawer}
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
        data={flatRows}
        keyExtractor={masterRowKeyExtractor}
        renderItem={renderRow}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {translateMobile(language, 'emptyBots')}
            </Text>
          </View>
        }
      />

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
        onAddNew={() => {
          setShowHostSwitcher(false);
          props.onCloseDrawer?.();
          router.push('/pair');
        }}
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
        onSaved={(created) => props.onSelectBot(created.id)}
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
        onCreated={(gc) => props.onSelectGroup(gc.id)}
        onClose={() => setShowCreateGroupChat(false)}
      />

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={searchGlobal}
        onSelectHit={(hit) => {
          if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            props.onSelectGroup(hit.groupChatId ?? hit.id);
          } else if (hit.kind === 'flow') {
            if (props.onSelectFlow) {
              props.onSelectFlow(hit.id);
            } else {
              router.push(`/flows/${encodeURIComponent(hit.id)}` as Href);
            }
          } else if (hit.kind === 'schedule') {
            if (props.onSelectSchedules) {
              props.onSelectSchedules();
            } else {
              router.push('/(tabs)/flows?segment=schedules' as Href);
            }
          } else if (hit.botId) {
            props.onSelectBot(hit.botId, hit.sessionId);
          }
        }}
        onClose={() => setShowGlobalSearch(false)}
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
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  hostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 1,
  },
  hostDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  hostLabel: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 10,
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
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 4,
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingTop: 10,
    paddingBottom: 4,
  },
  groupHeaderTitle: {
    fontSize: 11.5,
    fontWeight: '600',
    flex: 1,
  },
  groupHeaderCount: {
    fontSize: 11,
    fontWeight: '500',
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
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  rowTitle: {
    fontSize: 14,
    flexShrink: 1,
  },
  statusBadgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  rowSub: {
    fontSize: 12,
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
