import { useAvatarList } from './avatar/AvatarVisibility';
import React, { useCallback } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View, type ListRenderItemInfo } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobilePinnedDockItem } from '../features/groups/mobileListRedesignHelpers';
import type { MobileRosterEntry } from '../features/groups/rosterLayout';
import { formatMobileHostDisplayName } from '../features/hosts/hostDisplayName';
import {
  RosterSectionChromeRow,
  TabletMasterHeaderActions,
  TabletRosterEntityRow,
} from '../features/roster/RosterSharedComponents';
import type { BotsRosterFlatRow } from '../features/roster/rosterHelpers';
import { useBotsRosterModel } from '../features/roster/useBotsRosterModel';
import { tMobile, translateMobile } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { MobileGroupFilterBar } from './MobileGroupFilterBar';
import { Reicon } from './Reicon';
import { useVisualConnectionIndicator } from './useVisualConnectionIndicator';

const masterRowKeyExtractor = (row: BotsRosterFlatRow) => row.key;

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

  const {
    language,
    connectionState,
    activeHost,
    allowGlobalSearch,
    showPlusAction,
    filterPillGroups,
    effectiveGroupFilter,
    setActiveGroupFilter,
    entryByKey,
    flatRows,
    refreshing,
    handleRefresh,
    toggleGroupCollapsed,
    resolvePreferredSessionId,
  } = useBotsRosterModel({
    activeEntityKind,
    activeEntityId,
  });

  const handlePressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'group') {
        onSelectGroup(item.id, resolvePreferredSessionId('group', item.id));
      } else if (item.kind === 'bot') {
        onSelectBot(item.id, resolvePreferredSessionId('bot', item.id));
      }
    },
    [onSelectBot, onSelectGroup, resolvePreferredSessionId],
  );

  const handleLongPressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      const entry = entryByKey.get(`${item.kind}:${item.id}`);
      if (entry) onOpenEntryActions(entry);
    },
    [entryByKey, onOpenEntryActions],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<BotsRosterFlatRow>) => {
      if (
        item.kind === 'attentionHeader' ||
        item.kind === 'sectionLabel' ||
        item.kind === 'pinnedDock' ||
        item.kind === 'groupHeader'
      ) {
        return (
          <RosterSectionChromeRow
            item={item}
            variant="tablet-bots"
            language={language}
            theme={theme}
            pinnedDockTestIDPrefix="tabletMaster.pinnedDock"
            onPressPinnedItem={handlePressPinnedItem}
            onLongPressPinnedItem={handleLongPressPinnedItem}
            onToggleGroupCollapsed={toggleGroupCollapsed}
          />
        );
      }

      if (item.kind === 'groupChat') {
        const gc = item.entry.groupChat;
        return (
          <TabletRosterEntityRow
            entry={item.entry}
            members={item.members}
            selected={activeEntityKind === 'group' && activeEntityId === gc.id}
            avatarState={item.avatarState}
            attention={item.attention}
            subtitle={item.subtitle}
            timeLabel={item.timeLabel}
            unreadCount={item.unreadCount}
            pinnedMark={item.pinnedMark}
            language={language}
            theme={theme}
            subLineStyle={styles.rowSubLine}
            onPress={() => onSelectGroup(gc.id, resolvePreferredSessionId('group', gc.id, item.attention?.sessionId))}
            onLongPress={onOpenEntryActions}
          />
        );
      }

      if (item.kind === 'bot') {
        const bot = item.entry.bot;
        return (
          <TabletRosterEntityRow
            entry={item.entry}
            selected={activeEntityKind === 'bot' && activeEntityId === bot.id}
            avatarState={item.avatarState}
            attention={item.attention}
            subtitle={item.subtitle}
            timeLabel={item.timeLabel}
            unreadCount={item.unreadCount}
            pinnedMark={item.pinnedMark}
            language={language}
            theme={theme}
            subLineStyle={styles.rowSubLine}
            onPress={() => onSelectBot(bot.id, resolvePreferredSessionId('bot', bot.id, item.attention?.sessionId))}
            onLongPress={onOpenEntryActions}
          />
        );
      }

      return null;
    },
    [
      activeEntityId,
      activeEntityKind,
      handleLongPressPinnedItem,
      handlePressPinnedItem,
      language,
      onOpenEntryActions,
      onSelectBot,
      onSelectGroup,
      resolvePreferredSessionId,
      theme,
      toggleGroupCollapsed,
    ],
  );

  const avatarList = useAvatarList<BotsRosterFlatRow>(renderRow);
  const visualIndicator = useVisualConnectionIndicator(connectionState);

  return (
    <View
      testID="tablet.botsMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.background,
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
              backgroundColor: pressed
                ? theme.colors.selected
                : theme.scheme === 'dark'
                  ? theme.colors.quiet
                  : theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <ConnectionDot status={visualIndicator.status} size={8} />
          <Text style={[styles.hostLabel, { color: theme.colors.text }]} numberOfLines={1}>
            {formatMobileHostDisplayName(activeHost?.hostName)}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
        </Pressable>

        <TabletMasterHeaderActions
          language={language}
          theme={theme}
          allowGlobalSearch={allowGlobalSearch}
          onOpenSearch={onOpenSearch}
          primaryAction={{
            icon: showPlusAction ? 'plus' : 'sliders',
            accessibilityLabel: tMobile(language, showPlusAction ? 'mobile.bots.newBot' : 'mobile.bots.sortOptions'),
            onPress: showPlusAction ? onOpenCreate : onOpenManageGroups,
          }}
          onCloseDrawer={onCloseDrawer}
        />
      </View>

      <MobileGroupFilterBar
        groups={filterPillGroups}
        activeGroupId={effectiveGroupFilter}
        onSelectGroup={setActiveGroupFilter}
        language={language}
        theme={theme}
        compact
        horizontalInset={10}
        testIDPrefix="tabletMaster.groupFilter"
      />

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
              {effectiveGroupFilter
                ? tMobile(language, 'common.list.emptyGroup')
                : translateMobile(language, 'emptyBots')}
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
  hostLabel: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    gap: 2,
  },
  rowSubLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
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
