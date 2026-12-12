import { useAvatarList } from './avatar/AvatarVisibility';
import React, { useCallback, useMemo, useState } from 'react';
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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import {
  deriveEntityAttentionMap,
  resolveClientConnectionIndicator,
  type EntityAttentionEntry,
} from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import {
  formatMobileListTime,
  indexActiveEntityRuns,
  resolveMobileBotAvatarState,
  resolveMobileBotSubtitle,
  resolveMobileGroupAvatarState,
} from '../features/groups/mobileListPresentation';
import { partitionMobileRoster, type MobileRosterEntry } from '../features/groups/rosterLayout';
import { useRosterPrefsStore } from '../features/groups/rosterPrefsStore';
import { findPreferredUnreadSessionId } from '../features/inbox/unreadSyncHelpers';
import {
  canCreateBotOnHost,
  canGlobalSearchOnHost,
  getBotAclMode,
  getGroupAclMode,
  isOwnerAcl,
} from '../features/security/aclPermissions';
import { tMobile, translateMobile } from '../i18n';
import { useAttentionStore, useHostSessionStore, useRosterStore, useRunStreamStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { MobileBotAvatar, MobileGroupAvatar } from './EntityAvatar';
import { MobileAttentionSectionHeader, MobileCollapsibleChevron, MobileWaitChip } from './MobileRosterRows';
import { Reicon } from './Reicon';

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
  | { key: string; kind: 'attentionHeader'; label: string; count: number; hasDecide: boolean }
  | { key: string; kind: 'sectionLabel'; label: string }
  | { key: string; kind: 'groupHeader'; groupId: string; title: string; count: number; collapsed: boolean }
  | {
      key: string;
      kind: 'bot';
      entry: Extract<MobileRosterEntry, { kind: 'bot' }>;
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      subtitle: string;
      timeLabel: string;
      pinnedMark: boolean;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'groupChat';
      entry: Extract<MobileRosterEntry, { kind: 'group' }>;
      members: readonly MobileBotSummary[];
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      subtitle: string;
      timeLabel: string;
      pinnedMark: boolean;
      readOnly: boolean;
    };

const masterRowKeyExtractor = (row: MasterRow) => row.key;

/**
 * Unfrozen live BOT & Group Chat sidebar list for the tablet Master column and
 * `medium` slide-over drawer. Rendered inside `AdaptiveTabletShell` outside `<Stack />`
 * so live running dots and pending attention badges stay continuously synchronized.
 * All modals live persistently in `TabletShellModals` so closing the drawer or collapsing
 * the sidebar never unmounts an animating `<SafeModal>`.
 */
export const TabletBotsMasterPane = React.memo(function TabletBotsMasterPane(props: {
  activeEntityKind: 'bot' | 'group' | 'flow' | null;
  activeEntityId: string | null;
  onSelectBot: (botId: string, sessionId?: string) => void;
  onSelectGroup: (groupId: string, sessionId?: string) => void;
  onOpenHostSwitcher: () => void;
  onOpenSearch: () => void;
  onOpenCreate: () => void;
  onOpenManageGroups: () => void;
  onOpenEntryActions: (entry: MobileRosterEntry) => void;
  onCloseDrawer?: () => void;
}) {
  const {
    activeEntityKind,
    activeEntityId,
    onSelectBot,
    onSelectGroup,
    onOpenHostSwitcher,
    onOpenSearch,
    onOpenCreate,
    onOpenManageGroups,
    onOpenEntryActions,
    onCloseDrawer,
  } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, connectionState, activeHost, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      activeHost: s.activeHost,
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
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const unifiedInbox = useAttentionStore((s) => s.unifiedInbox);
  const attentions = useAttentionStore((s) => s.attentions);
  const { refreshWorkspace } = useRemoteActions();

  const [refreshing, setRefreshing] = useState(false);
  const collapsedGroups = useRosterPrefsStore((s) => s.collapsedBotGroupIds);
  const toggleBotGroupCollapsed = useRosterPrefsStore((s) => s.toggleBotGroupCollapsed);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const showPlusAction = ownerAccess || allowCreateBot;
  const hostOnline = connectionState.kind === 'online';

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
  const pinnedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const pin of sidebarPrefs?.pins ?? []) {
      set.add(`${pin.kind}:${pin.id}`);
    }
    return set;
  }, [sidebarPrefs]);
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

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
    [attentionMap, botGroups, bots, groupChats, ownerAccess, sidebarPrefs],
  );

  const flatRows = useMemo<MasterRow[]>(() => {
    const rows: MasterRow[] = [];
    const appendEntries = (entries: readonly MobileRosterEntry[], sectionKey: string, inAttentionSection: boolean) => {
      for (const entry of entries) {
        if (entry.kind === 'group') {
          const gc = entry.groupChat;
          const attention = attentionMap.get(`group:${gc.id}`);
          const activeRun = activeRunsByKey.get(`group:${gc.id}`);
          const members = gc.memberBotIds
            .map((id) => botsById.get(id))
            .filter((b): b is MobileBotSummary => Boolean(b));
          const membersFallback =
            members.length > 0
              ? members
                  .slice(0, 3)
                  .map((m) => m.name)
                  .join(' · ')
              : tMobile(language, 'mobile.bots.groupChat');
          const avatarState = resolveMobileGroupAvatarState({
            groupChat: gc,
            attention,
            activeRun,
            hostOnline,
          });
          const subtitle =
            resolveMobileBotSubtitle({
              attention,
              avatarState,
              activeRun,
              lastMessagePreview: gc.lastMessagePreview || membersFallback,
              language,
            }) || membersFallback;
          const timeLabel =
            attention || avatarState === 'working' || avatarState === 'thinking'
              ? ''
              : formatMobileListTime(gc.lastActivityAt ?? gc.updatedAt, language);
          rows.push({
            key: `${sectionKey}:group:${gc.id}`,
            kind: 'groupChat',
            entry,
            members,
            avatarState,
            attention,
            subtitle,
            timeLabel,
            pinnedMark: inAttentionSection && pinnedKeySet.has(`group:${gc.id}`),
            readOnly: getGroupAclMode(effectiveAcl, gc.id) === 'read_only',
          });
        } else {
          const bot = entry.bot;
          const attention = attentionMap.get(`bot:${bot.id}`);
          const activeRun = activeRunsByKey.get(`bot:${bot.id}`);
          const avatarState = resolveMobileBotAvatarState({
            bot,
            attention,
            activeRun,
            isStreamingActive: activeBotSet.has(bot.id),
            hostOnline,
          });
          const subtitle = resolveMobileBotSubtitle({
            attention,
            avatarState,
            activeRun,
            lastMessagePreview: bot.lastMessagePreview,
            language,
          });
          const timeLabel =
            attention || avatarState === 'working' || avatarState === 'thinking'
              ? ''
              : formatMobileListTime(bot.lastActivityAt ?? bot.updatedAt, language);
          rows.push({
            key: `${sectionKey}:bot:${bot.id}`,
            kind: 'bot',
            entry,
            avatarState,
            attention,
            subtitle,
            timeLabel,
            pinnedMark: inAttentionSection && pinnedKeySet.has(`bot:${bot.id}`),
            readOnly: getBotAclMode(effectiveAcl, bot.id) === 'read_only',
          });
        }
      }
    };

    if (roster.pendingEntries.length > 0) {
      const hasDecide = roster.pendingEntries.some(
        (entry) => attentionMap.get(`${entry.kind}:${entry.id}`)?.tier === 'decide',
      );
      rows.push({
        key: 'sec:attention',
        kind: 'attentionHeader',
        label: tMobile(language, 'common.list.needsAttention'),
        count: roster.pendingEntries.length,
        hasDecide,
      });
      appendEntries(roster.pendingEntries, 'attention', true);
    }

    if (roster.pinnedEntries.length > 0) {
      rows.push({
        key: 'sec:pinned',
        kind: 'sectionLabel',
        label: tMobile(language, 'mobile.bots.pinned'),
      });
      appendEntries(roster.pinnedEntries, 'pinned', false);
    }

    if (!roster.hasGroups) {
      appendEntries(roster.regularEntries, 'regular', false);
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
        if (!collapsed) appendEntries(items, `grp:${group.id}`, false);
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
        if (!collapsed) appendEntries(roster.ungroupedEntries, 'ungrouped', false);
      }
    }
    return rows;
  }, [
    activeBotSet,
    activeRunsByKey,
    attentionMap,
    botsById,
    collapsedGroups,
    effectiveAcl,
    hostOnline,
    language,
    pinnedKeySet,
    roster,
  ]);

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
      if (item.kind === 'groupHeader') {
        return (
          <Pressable onPress={() => toggleBotGroupCollapsed(item.groupId)} style={styles.groupHeader}>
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

      if (item.kind === 'groupChat') {
        const gc = item.entry.groupChat;
        const selected = activeEntityKind === 'group' && activeEntityId === gc.id;
        return (
          <Pressable
            testID={`tabletMaster.group.${gc.id}`}
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                  // Best-effort haptics.
                });
              }
              onSelectGroup(
                gc.id,
                item.attention?.sessionId ??
                  findPreferredUnreadSessionId(unifiedInbox?.unreadConversations, 'group', gc.id),
              );
            }}
            onLongPress={() => onOpenEntryActions(item.entry)}
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
              },
            ]}
          >
            <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
            <MobileGroupAvatar
              members={item.members}
              fallbackId={gc.id}
              fallbackName={gc.name}
              size={34}
              state={item.avatarState}
              cutoutColor={selected ? theme.colors.selected : theme.colors.surface}
            />
            <View style={styles.rowBody}>
              <View style={styles.rowTitleLine}>
                <Text
                  style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
                  numberOfLines={1}
                >
                  {gc.name}
                </Text>
                {item.pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={11} boxSize={13} /> : null}
                <View style={styles.rowTrailing}>
                  {item.attention ? (
                    <MobileWaitChip attention={item.attention} language={language} theme={theme} />
                  ) : item.timeLabel ? (
                    <Text style={[styles.rowTime, { color: theme.colors.muted }]}>{item.timeLabel}</Text>
                  ) : null}
                </View>
              </View>
              <Text
                style={[styles.rowSub, { color: item.attention ? theme.colors.textSecondary : theme.colors.muted }]}
                numberOfLines={1}
              >
                {item.subtitle}
              </Text>
            </View>
          </Pressable>
        );
      }

      const bot = item.entry.bot;
      const selected = activeEntityKind === 'bot' && activeEntityId === bot.id;

      return (
        <Pressable
          testID={`tabletMaster.bot.${bot.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            }
            onSelectBot(
              bot.id,
              item.attention?.sessionId ??
                findPreferredUnreadSessionId(unifiedInbox?.unreadConversations, 'bot', bot.id),
            );
          }}
          onLongPress={() => onOpenEntryActions(item.entry)}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
          <MobileBotAvatar
            bot={bot}
            size={34}
            state={item.avatarState}
            cutoutColor={selected ? theme.colors.selected : theme.colors.surface}
          />
          <View style={styles.rowBody}>
            <View style={styles.rowTitleLine}>
              <Text
                style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
                numberOfLines={1}
              >
                {bot.name}
              </Text>
              {item.pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={11} boxSize={13} /> : null}
              <View style={styles.rowTrailing}>
                {item.attention ? (
                  <MobileWaitChip attention={item.attention} language={language} theme={theme} />
                ) : item.timeLabel ? (
                  <Text style={[styles.rowTime, { color: theme.colors.muted }]}>{item.timeLabel}</Text>
                ) : null}
              </View>
            </View>
            {item.subtitle ? (
              <Text
                style={[styles.rowSub, { color: item.attention ? theme.colors.textSecondary : theme.colors.muted }]}
                numberOfLines={1}
              >
                {item.subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
      );
    },
    [
      activeEntityId,
      activeEntityKind,
      language,
      onOpenEntryActions,
      onSelectBot,
      onSelectGroup,
      theme,
      toggleBotGroupCollapsed,
      unifiedInbox?.unreadConversations,
    ],
  );

  const avatarList = useAvatarList<MasterRow>(renderRow);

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
          onPress={onOpenHostSwitcher}
          style={({ pressed }) => [
            styles.hostPill,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <ConnectionDot status={resolveClientConnectionIndicator(connectionState).status} size={8} />
          <Text style={[styles.hostLabel, { color: theme.colors.text }]} numberOfLines={1}>
            {formatHostPillLabel(activeHost?.hostName)}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
        </Pressable>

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
          <Pressable
            onPress={showPlusAction ? onOpenCreate : onOpenManageGroups}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, showPlusAction ? 'mobile.bots.newBot' : 'mobile.bots.sortOptions')}
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
            ]}
          >
            <Reicon
              name={showPlusAction ? 'plus' : 'sliders'}
              color={theme.colors.textSecondary}
              size={showPlusAction ? 18 : 16}
            />
          </Pressable>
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

      <FlatList
        data={flatRows}
        keyExtractor={masterRowKeyExtractor}
        {...avatarList}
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
  rowTime: {
    fontSize: 11,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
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
