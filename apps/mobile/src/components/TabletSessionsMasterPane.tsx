import { useSessionListPosition } from '../features/sessions/useSessionListPosition';
import { CachedSessionPreview, type PreviewProps } from '../features/sessions/CachedSessionPreview';
import { SessionOverviewNotice } from '../features/sessions/SessionOverviewNotice';
import React, { useCallback, useMemo } from 'react';
import {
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
import { DEFAULT_RECENT_SESSIONS_LIMIT, EXPANDED_RECENT_SESSIONS_LIMIT } from '@tidehand/composer-kit';
import { LEGACY_DEFAULT_SESSION_SENTINEL, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { formatMobileHostDisplayName } from '../features/hosts/hostDisplayName';
import { MobileSessionCard } from '../features/sessions/MobileSessionCard';
import { useMobileSessionsOverview, type MobileSessionsFlatRow } from '../features/sessions/useMobileSessionsOverview';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { Reicon, type ReiconName } from './Reicon';
import { useVisualConnectionIndicator } from './useVisualConnectionIndicator';

const sessionsRowKeyExtractor = (row: MobileSessionsFlatRow) => row.key;

function resolveGroupIcon(
  kind: 'unscoped_bots' | 'project' | 'bot' | 'group' | 'today' | 'week' | 'earlier',
): ReiconName {
  if (kind === 'project') return 'folder';
  if (kind === 'group') return 'users';
  if (kind === 'today' || kind === 'week' || kind === 'earlier') return 'clock';
  return 'bot';
}

function resolveGroupTitle(
  kind: 'unscoped_bots' | 'project' | 'bot' | 'group' | 'today' | 'week' | 'earlier',
  name: string,
  language: MobileLanguage,
): string {
  if (kind === 'unscoped_bots') return tMobile(language, 'mobile.base.tabBots');
  if (kind === 'today') return tMobile(language, 'mobile.sessions.today');
  if (kind === 'week') return tMobile(language, 'mobile.sessions.previous7Days');
  if (kind === 'earlier') return tMobile(language, 'mobile.sessions.earlier');
  return name;
}

/**
 * Permanently mounted unified Sessions Master list for iPad / Android Tablet
 * (`expanded` docked Master column and `medium` slide-over drawer).
 * Rendered outside `<Stack />` inside `AdaptiveTabletShell` so switching sessions
 * preserves scroll position and avoids list remounts; all sheets are delegated to
 * permanently mounted `TabletShellModals` so drawer dismissals never unmount modals.
 */
export const TabletSessionsMasterPane = React.memo(function TabletSessionsMasterPane(props: {
  activeSessionId?: string | null;
  onPreview?: (value: PreviewProps | undefined) => void;
  onSelectSession: (item: UnifiedSessionItemDto) => void;
  onOpenHostSwitcher: () => void;
  onOpenSearch: (query: string, scope: 'active' | 'archived' | 'all') => void;
  onOpenFilterSheet: () => void;
  onOpenNewSession: () => void;
  onOpenSessionActions: (item: UnifiedSessionItemDto) => void;
  onCloseDrawer?: () => void;
}) {
  const {
    activeSessionId,
    onSelectSession,
    onOpenHostSwitcher,
    onOpenSearch,
    onOpenFilterSheet,
    onOpenNewSession,
    onOpenSessionActions,
    onCloseDrawer,
  } = props;
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();

  const {
    language,
    activeHost,
    connectionState,
    canWrite,
    canWriteItem,
    allowGlobalSearch,
    bots,
    groupChats,
    loading,
    overviewNotice,
    readOnly,
    cacheLabel,
    cachePartial,
    cachePreview,
    openCached,
    closeCached,
    statusFilter,
    viewCached,
    lastUpdatedAt,
    serverStatus,
    refreshing,
    groupBy,
    density,
    hasNonDefaultFilter,
    query,
    setQuery,
    recentExpanded,
    setRecentExpanded,
    nowMs,
    collapsedGroups,
    toggleGroupCollapsed,
    partitioned,
    refresh,
  } = useMobileSessionsOverview({ activeSessionId });

  const { onPreview } = props;
  React.useLayoutEffect(() => {
    if (!onPreview) return;
    onPreview(cachePreview ? { data: cachePreview, close: closeCached } : undefined);
    return () => onPreview(undefined);
  }, [cachePreview, closeCached, onPreview]);

  const handleLongPressSession = useCallback(
    (item: UnifiedSessionItemDto) => {
      if (item.isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL) return;
      if (!canWriteItem(item) && !item.projectId) return;
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      onOpenSessionActions(item);
    },
    [canWriteItem, onOpenSessionActions],
  );

  const listPosition = useSessionListPosition(JSON.stringify([activeHost?.hostId, query, groupBy, statusFilter]));
  const flatRows = useMemo<MobileSessionsFlatRow[]>(() => {
    const rows: MobileSessionsFlatRow[] = [];
    const hasSearch = query.trim().length > 0;

    if (partitioned.needsAttention.length > 0) {
      const collapsed = Boolean(collapsedGroups['sec:attention']) && !hasSearch;
      rows.push({
        key: 'sec:attention',
        kind: 'sectionHeader',
        zoneKey: 'sec:attention',
        title: tMobile(language, 'mobile.sessions.needsYou'),
        count: partitioned.needsAttention.length,
        collapsible: true,
        collapsed,
      });
      if (!collapsed) {
        for (const item of partitioned.needsAttention) {
          rows.push({
            key: `att:${item.kind}:${item.entityId}:${item.sessionId}`,
            kind: 'session',
            item,
            hideProjectTag: false,
            hideEntityTag: false,
            inAttentionZone: true,
          });
        }
      }
    }

    if (partitioned.pinned.length > 0) {
      const collapsed = Boolean(collapsedGroups['sec:pinned']) && !hasSearch;
      rows.push({
        key: 'sec:pinned',
        kind: 'sectionHeader',
        zoneKey: 'sec:pinned',
        title: tMobile(language, 'mobile.sessions.pinned'),
        count: partitioned.pinned.length,
        collapsible: true,
        collapsed,
      });
      if (!collapsed) {
        for (const item of partitioned.pinned) {
          rows.push({
            key: `pin:${item.kind}:${item.entityId}:${item.sessionId}`,
            kind: 'session',
            item,
            hideProjectTag: false,
            hideEntityTag: false,
          });
        }
      }
    }

    if (partitioned.recent.length > 0) {
      const collapsed = Boolean(collapsedGroups['sec:recent']) && !hasSearch;
      rows.push({
        key: 'sec:recent',
        kind: 'sectionHeader',
        zoneKey: 'sec:recent',
        title: tMobile(language, 'mobile.sessions.recent'),
        count: partitioned.recentTotal,
        collapsible: true,
        collapsed,
      });
      if (!collapsed) {
        for (const item of partitioned.recent) {
          rows.push({
            key: `rec:${item.kind}:${item.entityId}:${item.sessionId}`,
            kind: 'session',
            item,
            hideProjectTag: false,
            hideEntityTag: false,
          });
        }
        if (partitioned.hasMoreRecent || (recentExpanded && partitioned.recentTotal > DEFAULT_RECENT_SESSIONS_LIMIT)) {
          const remainingCount = Math.max(
            1,
            Math.min(EXPANDED_RECENT_SESSIONS_LIMIT, partitioned.recentTotal) - partitioned.recent.length,
          );
          rows.push({
            key: 'sec:recent:toggle',
            kind: 'recentToggle',
            expanded: recentExpanded,
            remainingCount,
          });
        }
      }
    }

    if (partitioned.groups.length > 0) {
      const workspacesTitle =
        groupBy === 'entity'
          ? tMobile(language, 'mobile.sessions.groupByEntity')
          : groupBy === 'timeline'
            ? tMobile(language, 'mobile.sessions.groupByTimeline')
            : tMobile(language, 'mobile.sessions.workspaces');
      rows.push({
        key: 'sec:workspaces',
        kind: 'sectionHeader',
        title: workspacesTitle,
      });
      for (const group of partitioned.groups) {
        const collapsed = Boolean(collapsedGroups[group.id]) && !hasSearch;
        const title = resolveGroupTitle(group.kind, group.name, language);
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
          const hideProjectTag = group.kind === 'project' || group.kind === 'unscoped_bots';
          const hideEntityTag = group.kind === 'bot' || group.kind === 'group';
          for (const item of group.items) {
            rows.push({
              key: `ws:${group.id}:${item.kind}:${item.entityId}:${item.sessionId}`,
              kind: 'session',
              item,
              hideProjectTag,
              hideEntityTag,
            });
          }
        }
      }
    }
    return rows;
  }, [collapsedGroups, groupBy, language, partitioned, query, recentExpanded]);

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<MobileSessionsFlatRow>) => {
      if (item.kind === 'sectionHeader') {
        if (item.collapsible && item.zoneKey) {
          const zoneKey = item.zoneKey;
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !item.collapsed }}
              onPress={() => toggleGroupCollapsed(zoneKey)}
              style={({ pressed }) => [
                styles.sectionHeadBtn,
                { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
              ]}
            >
              <View style={styles.sectionHeadLeft}>
                <Reicon
                  name={item.collapsed ? 'chevronRight' : 'chevronDown'}
                  color={theme.colors.muted}
                  size={12}
                  boxSize={14}
                />
                <Text style={[styles.sectionHeadText, { color: theme.colors.muted }]}>{item.title}</Text>
              </View>
              {typeof item.count === 'number' ? (
                <Text style={[styles.sectionHeadCount, { color: theme.colors.muted }]}>{item.count}</Text>
              ) : null}
            </Pressable>
          );
        }
        return (
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionHeadText, { color: theme.colors.muted }]}>{item.title}</Text>
            {typeof item.count === 'number' ? (
              <Text style={[styles.sectionHeadCount, { color: theme.colors.muted }]}>{item.count}</Text>
            ) : null}
          </View>
        );
      }
      if (item.kind === 'recentToggle') {
        return (
          <Pressable
            accessibilityRole="button"
            onPress={() => setRecentExpanded((v) => !v)}
            style={({ pressed }) => [
              styles.recentToggleBtn,
              { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
            ]}
          >
            <Text style={[styles.recentToggleText, { color: theme.colors.muted }]}>
              {item.expanded
                ? tMobile(language, 'mobile.sessions.showLess')
                : tMobile(language, 'mobile.sessions.showMoreCount', { count: item.remainingCount })}
            </Text>
          </Pressable>
        );
      }
      if (item.kind === 'workspaceHeader') {
        return (
          <Pressable
            onPress={() => toggleGroupCollapsed(item.id)}
            accessibilityRole="button"
            accessibilityState={{ expanded: !item.collapsed }}
            style={({ pressed }) => [
              styles.wsHeader,
              { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
            ]}
          >
            <Reicon name={item.collapsed ? 'chevronRight' : 'chevronDown'} color={theme.colors.muted} size={13} />
            <Reicon name={resolveGroupIcon(item.groupKind)} color={theme.colors.muted} size={13} />
            <Text numberOfLines={1} style={[styles.wsHeaderTitle, { color: theme.colors.text }]}>
              {item.title}
            </Text>
            <Text style={[styles.wsHeaderCount, { color: theme.colors.muted }]}>{item.count}</Text>
          </Pressable>
        );
      }
      return (
        <MobileSessionCard
          cached={!!cacheLabel}
          item={item.item}
          selected={(cachePreview?.sessionId ?? activeSessionId) === item.item.sessionId}
          density={density}
          hideProjectTag={item.hideProjectTag}
          hideEntityTag={item.hideEntityTag}
          inAttentionZone={item.inAttentionZone}
          compactModelLabel
          nowMs={nowMs}
          language={language}
          theme={theme}
          onPress={(target) => {
            if (readOnly) {
              void openCached(target);
              return;
            }
            onSelectSession(target);
            onCloseDrawer?.();
          }}
          onLongPress={readOnly ? undefined : handleLongPressSession}
        />
      );
    },
    [
      activeSessionId,
      cachePreview?.sessionId,
      readOnly,
      openCached,
      cacheLabel,
      density,
      handleLongPressSession,
      language,
      nowMs,
      onCloseDrawer,
      onSelectSession,
      setRecentExpanded,
      theme,
      toggleGroupCollapsed,
    ],
  );

  const indicator = useVisualConnectionIndicator(connectionState);
  const canCreateSession = canWrite && (bots.length > 0 || groupChats.length > 0);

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
            onPress={onOpenFilterSheet}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'mobile.sessions.filterAndDisplay')}
            style={({ pressed }) => [
              styles.iconBtn,
              {
                backgroundColor: hasNonDefaultFilter
                  ? theme.colors.accentWash
                  : pressed
                    ? theme.colors.quiet
                    : 'transparent',
              },
            ]}
          >
            <Reicon name="sliders" color={hasNonDefaultFilter ? theme.colors.accent : theme.colors.muted} size={16} />
            {hasNonDefaultFilter ? <View style={[styles.filterDot, { backgroundColor: theme.colors.accent }]} /> : null}
          </Pressable>
          {canCreateSession ? (
            <Pressable
              onPress={onOpenNewSession}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.sessions.newSession')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
              ]}
            >
              <Reicon name="squarePen" color={theme.colors.muted} size={15} />
            </Pressable>
          ) : null}
          {allowGlobalSearch ? (
            <Pressable
              onPress={() => onOpenSearch(query, serverStatus)}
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

      {overviewNotice !== 'offline' && (
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name="search" color={theme.colors.muted} size={14} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(
              language,
              cacheLabel ? 'mobile.sessions.cachePlaceholder' : 'mobile.sessions.searchPlaceholder',
            )}
            placeholderTextColor={theme.colors.muted}
            style={[styles.searchInput, { color: theme.colors.text }]}
          />
        </View>
      )}
      {!onPreview && <CachedSessionPreview data={cachePreview} close={closeCached} />}
      {cacheLabel && (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: theme.colors.muted, fontSize: 12, paddingHorizontal: 14, paddingVertical: 7 }}
        >
          {cacheLabel}
          {cachePartial ? ' · ' + tMobile(language, 'mobile.sessions.cachePartial') : ''}
        </Text>
      )}
      {readOnly && statusFilter !== 'active' && (
        <Pressable accessibilityRole="button" onPress={viewCached} style={{ padding: 12 }}>
          <Text style={{ color: theme.colors.text }}>{tMobile(language, 'mobile.sessions.cacheActive')}</Text>
        </Pressable>
      )}
      {overviewNotice && (
        <SessionOverviewNotice lastUpdatedAt={lastUpdatedAt} notice={overviewNotice} retry={() => void refresh(true)} />
      )}
      <FlatList
        {...listPosition}
        data={overviewNotice === 'offline' ? [] : flatRows}
        keyExtractor={sessionsRowKeyExtractor}
        renderItem={renderRow}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) }]}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh(true)} tintColor={theme.colors.muted} />
        }
        ListEmptyComponent={
          overviewNotice ? null : (
            <View style={styles.emptyWrap}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {cacheLabel
                  ? tMobile(language, query.trim() ? 'mobile.sessions.cacheNoMatch' : 'mobile.sessions.cacheEmpty')
                  : loading
                    ? tMobile(language, 'mobile.sessions.loading')
                    : tMobile(language, 'mobile.sessions.emptyList')}
              </Text>
            </View>
          )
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
    position: 'relative',
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterDot: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 5,
    height: 5,
    borderRadius: 999,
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
  sectionHeadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingVertical: 6,
    marginTop: 4,
    borderRadius: 8,
  },
  sectionHeadLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  sectionHeadText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  sectionHeadCount: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  recentToggleBtn: {
    alignSelf: 'flex-start',
    marginLeft: 8,
    marginTop: 2,
    marginBottom: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 7,
  },
  recentToggleText: {
    fontSize: 11.5,
    fontWeight: '500',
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
