import React, { useCallback, useMemo } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { resolveClientConnectionIndicator, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { formatMobileHostDisplayName } from '../features/hosts/hostDisplayName';
import { MobileSessionCard } from '../features/sessions/MobileSessionCard';
import { useMobileSessionsOverview, type MobileSessionsFlatRow } from '../features/sessions/useMobileSessionsOverview';
import { tMobile } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { Reicon } from './Reicon';

const sessionsRowKeyExtractor = (row: MobileSessionsFlatRow) => row.key;

/**
 * Permanently mounted unified Sessions Master list for iPad / Android Tablet
 * (`expanded` docked Master column and `medium` slide-over drawer).
 * Rendered outside `<Stack />` inside `AdaptiveTabletShell` so switching sessions
 * preserves scroll position and avoids list remounts.
 */
export const TabletSessionsMasterPane = React.memo(function TabletSessionsMasterPane(props: {
  activeSessionId?: string | null;
  onSelectSession: (item: UnifiedSessionItemDto) => void;
  onOpenHostSwitcher: () => void;
  onOpenSearch: () => void;
  onCloseDrawer?: () => void;
}) {
  const { activeSessionId, onSelectSession, onOpenHostSwitcher, onOpenSearch, onCloseDrawer } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();

  const {
    language,
    activeHost,
    connectionState,
    canWriteItem,
    allowGlobalSearch,
    loading,
    refreshing,
    statusFilter,
    setStatusFilter,
    query,
    setQuery,
    collapsedGroups,
    toggleGroupCollapsed,
    partitioned,
    refresh,
    togglePin,
    markSessionRead,
    archiveSession,
    restoreSession,
  } = useMobileSessionsOverview();

  const handleLongPressSession = useCallback(
    (item: UnifiedSessionItemDto) => {
      if (!canWriteItem(item)) return;
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      const isUnread =
        item.runtimeSummary.unreadDone || item.runtimeSummary.hasUnreadMessage || item.runtimeSummary.state === 'error';
      Alert.alert(item.title, undefined, [
        ...(!item.archived
          ? [
              {
                text: tMobile(language, item.pinned ? 'mobile.sessions.unpin' : 'mobile.sessions.pin'),
                onPress: () => void togglePin(item),
              },
              ...(isUnread
                ? [
                    {
                      text: tMobile(language, 'mobile.sessions.markRead'),
                      onPress: () => void markSessionRead(item),
                    },
                  ]
                : []),
            ]
          : []),
        {
          text: tMobile(language, item.archived ? 'mobile.sessions.restore' : 'mobile.sessions.archive'),
          onPress: () => (item.archived ? void restoreSession(item) : void archiveSession(item)),
        },
        { text: tMobile(language, 'mobile.sessions.cancel'), style: 'cancel' },
      ]);
    },
    [archiveSession, canWriteItem, language, markSessionRead, restoreSession, togglePin],
  );

  const flatRows = useMemo<MobileSessionsFlatRow[]>(() => {
    const rows: MobileSessionsFlatRow[] = [];
    if (partitioned.needsAttention.length > 0) {
      rows.push({
        key: 'sec:attention',
        kind: 'sectionHeader',
        title: tMobile(language, 'mobile.sessions.needsYou'),
        count: partitioned.needsAttention.length,
      });
      for (const item of partitioned.needsAttention) {
        rows.push({
          key: `att:${item.kind}:${item.entityId}:${item.sessionId}`,
          kind: 'session',
          item,
          hideOwnerTag: false,
        });
      }
    }
    if (partitioned.pinned.length > 0) {
      rows.push({
        key: 'sec:pinned',
        kind: 'sectionHeader',
        title: tMobile(language, 'mobile.sessions.pinned'),
        count: partitioned.pinned.length,
      });
      for (const item of partitioned.pinned) {
        rows.push({
          key: `pin:${item.kind}:${item.entityId}:${item.sessionId}`,
          kind: 'session',
          item,
          hideOwnerTag: false,
        });
      }
    }
    if (partitioned.recent.length > 0) {
      rows.push({
        key: 'sec:recent',
        kind: 'sectionHeader',
        title: tMobile(language, 'mobile.sessions.recent'),
      });
      for (const item of partitioned.recent) {
        rows.push({
          key: `rec:${item.kind}:${item.entityId}:${item.sessionId}`,
          kind: 'session',
          item,
          hideOwnerTag: false,
        });
      }
    }
    if (partitioned.groups.length > 0) {
      rows.push({
        key: 'sec:workspaces',
        kind: 'sectionHeader',
        title: tMobile(language, 'mobile.sessions.workspaces'),
      });
      for (const group of partitioned.groups) {
        const collapsed = Boolean(collapsedGroups[group.id]) && !query.trim();
        const title = group.kind === 'unscoped_bots' ? tMobile(language, 'mobile.base.tabBots') : group.name;
        rows.push({
          key: `ws:${group.id}`,
          kind: 'workspaceHeader',
          id: group.id,
          groupKind: group.kind,
          title,
          count: group.items.length,
          collapsed,
        });
        if (!collapsed) {
          for (const item of group.items) {
            rows.push({
              key: `ws:${group.id}:${item.kind}:${item.entityId}:${item.sessionId}`,
              kind: 'session',
              item,
              hideOwnerTag: true,
            });
          }
        }
      }
    }
    return rows;
  }, [collapsedGroups, language, partitioned, query]);

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<MobileSessionsFlatRow>) => {
      if (item.kind === 'sectionHeader') {
        return (
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionHeadText, { color: theme.colors.muted }]}>{item.title}</Text>
            {typeof item.count === 'number' ? (
              <Text style={[styles.sectionHeadCount, { color: theme.colors.muted }]}>{item.count}</Text>
            ) : null}
          </View>
        );
      }
      if (item.kind === 'workspaceHeader') {
        return (
          <Pressable
            onPress={() => toggleGroupCollapsed(item.id)}
            style={({ pressed }) => [
              styles.wsHeader,
              { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
            ]}
          >
            <Reicon name={item.collapsed ? 'chevronRight' : 'chevronDown'} color={theme.colors.muted} size={13} />
            <Reicon name={item.groupKind === 'project' ? 'folder' : 'bot'} color={theme.colors.muted} size={13} />
            <Text numberOfLines={1} style={[styles.wsHeaderTitle, { color: theme.colors.text }]}>
              {item.title}
            </Text>
            <Text style={[styles.wsHeaderCount, { color: theme.colors.muted }]}>{item.count}</Text>
          </Pressable>
        );
      }
      return (
        <MobileSessionCard
          item={item.item}
          selected={activeSessionId === item.item.sessionId}
          hideOwnerTag={item.hideOwnerTag}
          language={language}
          theme={theme}
          onPress={(target) => {
            onSelectSession(target);
            onCloseDrawer?.();
          }}
          onLongPress={handleLongPressSession}
        />
      );
    },
    [activeSessionId, handleLongPressSession, language, onCloseDrawer, onSelectSession, theme, toggleGroupCollapsed],
  );

  const indicator = resolveClientConnectionIndicator(connectionState);

  return (
    <View
      testID="tablet.sessionsMasterPane"
      style={[
        styles.container,
        {
          paddingTop: Math.max(insets.top, 12),
          backgroundColor: theme.colors.surface,
        },
      ]}
    >
      <View style={styles.header}>
        <View style={styles.titleBlock}>
          <Text style={[styles.title, { color: theme.colors.text }]}>
            {tMobile(language, 'mobile.base.tabSessions')}
          </Text>
          {activeHost ? (
            <Pressable onPress={onOpenHostSwitcher} style={styles.hostSubRow}>
              <ConnectionDot status={indicator.status} />
              <Text numberOfLines={1} style={[styles.hostSubText, { color: theme.colors.muted }]}>
                {formatMobileHostDisplayName(activeHost.hostName)}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.headerActions}>
          <Pressable
            onPress={() => setStatusFilter(statusFilter === 'archived' ? 'active' : 'archived')}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'mobile.sessions.toggleArchived')}
            style={({ pressed }) => [
              styles.iconBtn,
              {
                backgroundColor:
                  statusFilter === 'archived' ? theme.colors.accentWash : pressed ? theme.colors.quiet : 'transparent',
              },
            ]}
          >
            <Reicon
              name="sliders"
              color={statusFilter === 'archived' ? theme.colors.accent : theme.colors.muted}
              size={16}
            />
          </Pressable>
          {allowGlobalSearch ? (
            <Pressable
              onPress={onOpenSearch}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.sessions.search')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
              ]}
            >
              <Reicon name="search" color={theme.colors.muted} size={16} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
        <Reicon name="search" color={theme.colors.muted} size={14} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={tMobile(language, 'mobile.sessions.searchPlaceholder')}
          placeholderTextColor={theme.colors.muted}
          style={[styles.searchInput, { color: theme.colors.text }]}
        />
      </View>

      <FlatList
        data={flatRows}
        keyExtractor={sessionsRowKeyExtractor}
        renderItem={renderRow}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) }]}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh(true)} tintColor={theme.colors.muted} />
        }
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {loading ? tMobile(language, 'mobile.sessions.loading') : tMobile(language, 'mobile.sessions.emptyList')}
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
    paddingHorizontal: 14,
    paddingBottom: 10,
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
  },
  titleBlock: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  hostSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  hostSubText: {
    fontSize: 11.5,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchBox: {
    marginHorizontal: 12,
    marginBottom: 8,
    height: 34,
    borderRadius: 10,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
  },
  listContent: {
    paddingHorizontal: 8,
    gap: 2,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingTop: 10,
    paddingBottom: 3,
  },
  sectionHeadText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  sectionHeadCount: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  wsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderRadius: 9,
  },
  wsHeaderTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
  },
  wsHeaderCount: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  emptyWrap: {
    paddingVertical: 36,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13,
  },
});
