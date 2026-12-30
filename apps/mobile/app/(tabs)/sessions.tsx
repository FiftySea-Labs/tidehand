import { useSessionListPosition } from '../../src/features/sessions/useSessionListPosition';
import { CachedSessionPreview } from '../../src/features/sessions/CachedSessionPreview';
import { SessionOverviewNotice } from '../../src/features/sessions/SessionOverviewNotice';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DEFAULT_RECENT_SESSIONS_LIMIT, EXPANDED_RECENT_SESSIONS_LIMIT } from '@tidehand/composer-kit';
import { LEGACY_DEFAULT_SESSION_SENTINEL, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { formatMobileHostDisplayName, MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon, type ReiconName } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { MobileSessionCard } from '../../src/features/sessions/MobileSessionCard';
import {
  MobileNewSessionSheet,
  MobileSessionActionSheet,
  MobileSessionsFilterSheet,
} from '../../src/features/sessions/MobileSessionsSheets';
import {
  type MobileSessionsFlatRow,
  type MobileSessionsQuickFilter,
  useMobileSessionsOverview,
} from '../../src/features/sessions/useMobileSessionsOverview';
import { tMobile, type MobileLanguage } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const rowKeyExtractor = (row: MobileSessionsFlatRow) => row.key;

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

export default function SessionsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();

  const actions = useRemoteActions();
  const model = useMobileSessionsOverview({ isFocused });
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
    lastUpdatedAt,
    serverStatus,
    scope,
    refreshing,
    statusFilter,
    viewCached,
    setStatusFilter,
    groupBy,
    setGroupBy,
    density,
    setDensity,
    includeAutomation,
    setIncludeAutomation,
    hasNonDefaultFilter,
    quickFilter,
    setQuickFilter,
    query,
    setQuery,
    recentExpanded,
    setRecentExpanded,
    nowMs,
    collapsedGroups,
    toggleGroupCollapsed,
    partitioned,
    refresh,
    togglePin,
    markSessionRead,
    stopSession,
    renameSession,
    regenerateTitle,
    archiveSession,
    restoreSession,
    deleteSession,
    createSession,
  } = model;

  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const [showFilterSheet, setShowFilterSheet] = useState(false);
  const [showNewSessionSheet, setShowNewSessionSheet] = useState(false);
  const [actionItem, setActionItem] = useState<UnifiedSessionItemDto | null>(null);

  useEffect(() => {
    setActionItem(null);
    setShowGlobalSearch(false);
    setShowNewSessionSheet(false);
  }, [scope, readOnly]);

  const openSession = useCallback(
    (item: UnifiedSessionItemDto) => {
      if (readOnly) {
        void openCached(item);
        return;
      }
      const isLegacy = Boolean(item.isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL);
      const q = isLegacy ? '' : `?sessionId=${encodeURIComponent(item.sessionId)}`;
      if (item.kind === 'group') {
        router.push(`/groups/${encodeURIComponent(item.entityId)}${q}` as Href);
        return;
      }
      if (item.projectId) {
        router.push(`/projects/${encodeURIComponent(item.projectId)}${q}` as Href);
        return;
      }
      router.push(`/bots/${encodeURIComponent(item.entityId)}${q}` as Href);
    },
    [router, openCached, readOnly],
  );

  const openSessionActions = useCallback(
    (item: UnifiedSessionItemDto) => {
      if (readOnly || item.isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL) return;
      if (!canWriteItem(item) && !item.projectId) return;
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      setActionItem(item);
    },
    [canWriteItem, readOnly],
  );

  const handleCreateSession = useCallback(
    async (target: { kind: 'bot' | 'group'; entityId: string }) => {
      try {
        const created = await createSession(target);
        if (!created) return;
        const q = `?sessionId=${encodeURIComponent(created.sessionId)}`;
        if (created.kind === 'group') {
          router.push(`/groups/${encodeURIComponent(created.entityId)}${q}` as Href);
        } else {
          router.push(`/bots/${encodeURIComponent(created.entityId)}${q}` as Href);
        }
      } catch {
        Alert.alert(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [createSession, language, router],
  );

  const listPosition = useSessionListPosition(JSON.stringify([activeHost?.hostId, query, groupBy, statusFilter]));
  const flatRows = useMemo<MobileSessionsFlatRow[]>(() => {
    const rows: MobileSessionsFlatRow[] = [];
    const showAll = quickFilter === 'all';
    const hasSearch = query.trim().length > 0;

    if ((showAll || quickFilter === 'attention') && partitioned.needsAttention.length > 0) {
      const collapsed = showAll && Boolean(collapsedGroups['sec:attention']) && !hasSearch;
      rows.push({
        key: 'sec:attention',
        kind: 'sectionHeader',
        zoneKey: 'sec:attention',
        title: tMobile(language, 'mobile.sessions.needsYou'),
        count: partitioned.needsAttention.length,
        collapsible: showAll,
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

    if ((showAll || quickFilter === 'pinned') && partitioned.pinned.length > 0) {
      const collapsed = showAll && Boolean(collapsedGroups['sec:pinned']) && !hasSearch;
      rows.push({
        key: 'sec:pinned',
        kind: 'sectionHeader',
        zoneKey: 'sec:pinned',
        title: tMobile(language, 'mobile.sessions.pinned'),
        count: partitioned.pinned.length,
        collapsible: showAll,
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

    if (showAll && partitioned.recent.length > 0) {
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

    if ((showAll || quickFilter === 'workspaces') && partitioned.groups.length > 0) {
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
  }, [collapsedGroups, groupBy, language, partitioned, query, quickFilter, recentExpanded]);

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<MobileSessionsFlatRow>) => {
      if (item.kind === 'sectionHeader') {
        if (item.collapsible && item.zoneKey) {
          const zoneKey = item.zoneKey;
          return (
            <Pressable
              testID={`sessions.section.${zoneKey}`}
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
                  size={13}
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
            testID="sessions.recentToggle"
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
            <Reicon name={item.collapsed ? 'chevronRight' : 'chevronDown'} color={theme.colors.muted} size={14} />
            <Reicon name={resolveGroupIcon(item.groupKind)} color={theme.colors.muted} size={14} />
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
          density={density}
          hideProjectTag={item.hideProjectTag}
          hideEntityTag={item.hideEntityTag}
          inAttentionZone={item.inAttentionZone}
          nowMs={nowMs}
          language={language}
          theme={theme}
          onPress={openSession}
          onLongPress={openSessionActions}
        />
      );
    },
    [
      cacheLabel,
      density,
      language,
      nowMs,
      openSession,
      openSessionActions,
      setRecentExpanded,
      theme,
      toggleGroupCollapsed,
    ],
  );

  const pills: Array<{ id: MobileSessionsQuickFilter; label: string }> = [
    { id: 'all', label: tMobile(language, 'mobile.sessions.filterAll') },
    {
      id: 'attention',
      label:
        partitioned.needsAttention.length > 0
          ? `${tMobile(language, 'mobile.sessions.needsYou')} ${partitioned.needsAttention.length}`
          : tMobile(language, 'mobile.sessions.needsYou'),
    },
    {
      id: 'pinned',
      label:
        partitioned.pinned.length > 0
          ? `${tMobile(language, 'mobile.sessions.pinned')} ${partitioned.pinned.length}`
          : tMobile(language, 'mobile.sessions.pinned'),
    },
    { id: 'workspaces', label: tMobile(language, 'mobile.sessions.workspaces') },
  ];

  const canCreateSession = canWrite && (bots.length > 0 || groupChats.length > 0);

  return (
    <>
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="sessions"
          language={language}
          hostLabel={formatMobileHostDisplayName(activeHost?.hostName)}
          isOnline={connectionState.kind === 'online'}
          connectionState={connectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
        />
      ) : (
        <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
          <MobileRootTabHeader
            title={tMobile(language, 'mobile.base.tabSessions')}
            language={language}
            horizontalPadding={adaptive.horizontalPadding}
            maxContentWidth={adaptive.maxContentWidth}
            showRail={shell.geometry.showRail}
            testIDPrefix="sessions"
            onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
            secondaryAction={{
              icon: 'sliders',
              accessibilityLabel: tMobile(language, 'mobile.sessions.filterAndDisplay'),
              onPress: () => setShowFilterSheet(true),
              testID: 'sessions.toggleArchived',
              badgeDot: hasNonDefaultFilter,
            }}
            primaryAction={
              canCreateSession
                ? {
                    icon: 'squarePen',
                    accessibilityLabel: tMobile(language, 'mobile.sessions.newSession'),
                    onPress: () => setShowNewSessionSheet(true),
                    testID: 'sessions.newSession',
                    iconSize: 16,
                  }
                : undefined
            }
          />

          {statusFilter !== 'active' ? (
            <View style={[styles.filterBannerWrap, { paddingHorizontal: adaptive.horizontalPadding }]}>
              <Pressable
                testID="sessions.filterBanner"
                accessibilityRole="button"
                onPress={() => {
                  setStatusFilter('active');
                  setQuickFilter('all');
                }}
                style={[styles.filterBanner, { backgroundColor: theme.colors.accentWash }]}
              >
                <Text style={[styles.filterBannerText, { color: theme.colors.accent }]}>
                  {statusFilter === 'archived'
                    ? tMobile(language, 'mobile.sessions.viewingArchived')
                    : statusFilter === 'running'
                      ? tMobile(language, 'mobile.sessions.statusRunning')
                      : statusFilter === 'attention'
                        ? tMobile(language, 'mobile.sessions.needsYou')
                        : tMobile(language, 'mobile.sessions.statusAll')}
                </Text>
                <Text style={[styles.filterBannerAction, { color: theme.colors.accent }]}>
                  {tMobile(language, 'mobile.sessions.backToActive')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {overviewNotice !== 'offline' && (
            <>
              <View style={[styles.searchWrap, { paddingHorizontal: adaptive.horizontalPadding }]}>
                <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
                  <Reicon name="search" color={theme.colors.muted} size={15} />
                  <TextInput
                    value={query}
                    onChangeText={setQuery}
                    placeholder={tMobile(
                      language,
                      cacheLabel ? 'mobile.sessions.cachePlaceholder' : 'mobile.sessions.searchPlaceholder',
                    )}
                    placeholderTextColor={theme.colors.muted}
                    style={[styles.searchInput, { color: theme.colors.text }]}
                    returnKeyType="search"
                    clearButtonMode="while-editing"
                  />
                  {allowGlobalSearch ? (
                    <Pressable
                      testID="sessions.headerSearchButton"
                      accessibilityRole="button"
                      accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
                      hitSlop={6}
                      onPress={() => setShowGlobalSearch(true)}
                      style={({ pressed }) => [
                        styles.globalSearchInlineBtn,
                        { backgroundColor: pressed ? theme.colors.selected : theme.colors.surface },
                      ]}
                    >
                      <Reicon name="arrowUpRight" color={theme.colors.muted} size={13} boxSize={16} />
                    </Pressable>
                  ) : null}
                </View>
              </View>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.pillsScroller}
                contentContainerStyle={[styles.pillsContent, { paddingHorizontal: adaptive.horizontalPadding }]}
              >
                {pills.map((pill) => {
                  const active = quickFilter === pill.id;
                  return (
                    <Pressable
                      key={pill.id}
                      testID={`sessions.pill.${pill.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={readOnly && pill.id === 'attention'}
                      onPress={() => setQuickFilter(pill.id)}
                      style={[
                        styles.pill,
                        {
                          backgroundColor: active ? theme.colors.accentWash : theme.colors.quiet,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.pillText,
                          {
                            color: active ? theme.colors.accent : theme.colors.muted,
                            fontWeight: active ? '600' : '500',
                          },
                        ]}
                      >
                        {pill.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </>
          )}
          <CachedSessionPreview data={cachePreview} close={closeCached} />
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
            <SessionOverviewNotice
              lastUpdatedAt={lastUpdatedAt}
              notice={overviewNotice}
              retry={() => void refresh(true)}
            />
          )}
          <FlatList
            {...listPosition}
            data={overviewNotice === 'offline' ? [] : flatRows}
            keyExtractor={rowKeyExtractor}
            renderItem={renderRow}
            contentContainerStyle={[
              styles.listContent,
              {
                paddingHorizontal: Math.max(8, adaptive.horizontalPadding - 4),
                paddingBottom: shell.geometry.showRail ? 24 : FLOATING_TAB_BAR_CLEARANCE,
              },
            ]}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void refresh(true)}
                tintColor={theme.colors.muted}
              />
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
        </SafeAreaView>
      )}

      <MobileSessionsFilterSheet
        visible={showFilterSheet}
        language={language}
        statusFilter={statusFilter}
        groupBy={groupBy}
        density={density}
        includeAutomation={includeAutomation}
        onSelectStatusFilter={(next) => {
          setStatusFilter(next);
          setQuickFilter('all');
        }}
        onSelectGroupBy={setGroupBy}
        onToggleDensity={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
        onToggleAutomation={() => setIncludeAutomation(!includeAutomation)}
        onClose={() => setShowFilterSheet(false)}
      />

      <MobileSessionActionSheet
        item={actionItem}
        language={language}
        canWrite={actionItem ? canWriteItem(actionItem) : false}
        onClose={() => setActionItem(null)}
        onStop={(item) => void stopSession(item)}
        onTogglePin={(item) => void togglePin(item)}
        onRename={renameSession}
        onRegenerateTitle={(item) => void regenerateTitle(item)}
        onMarkRead={(item) => void markSessionRead(item)}
        onOpenInProject={(item) => {
          if (!item.projectId) return;
          router.push(
            `/projects/${encodeURIComponent(item.projectId)}?sessionId=${encodeURIComponent(item.sessionId)}` as Href,
          );
        }}
        onArchive={(item) => void archiveSession(item)}
        onRestore={(item) => void restoreSession(item)}
        onDelete={deleteSession}
      />

      <MobileNewSessionSheet
        visible={showNewSessionSheet}
        language={language}
        bots={bots}
        groupChats={groupChats}
        onCreate={(target) => void handleCreateSession(target)}
        onClose={() => setShowNewSessionSheet(false)}
      />

      <GlobalSearchModal
        visible={showGlobalSearch}
        initialQuery={query}
        archiveFilter={serverStatus}
        language={language}
        onSearch={actions.searchGlobal}
        onSelectHit={(target) => router.push(target.href as Href)}
        onClose={() => setShowGlobalSearch(false)}
      />

      {!shell.geometry.showRail ? (
        <MobileWorkspaceToolsMenu
          visible={showWorkspaceTools}
          language={language}
          allowLibrary={allowGlobalSearch}
          rightOffset={adaptive.horizontalPadding}
          testID="sessions.workspaceToolsMenu"
          onClose={() => setShowWorkspaceTools(false)}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  filterBannerWrap: {
    paddingBottom: 8,
  },
  filterBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  filterBannerText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  filterBannerAction: {
    fontSize: 12,
    fontWeight: '500',
  },
  searchWrap: {
    paddingBottom: 8,
  },
  searchBox: {
    height: 36,
    borderRadius: 11,
    paddingHorizontal: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  globalSearchInlineBtn: {
    width: 24,
    height: 24,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillsScroller: {
    flexGrow: 0,
    flexShrink: 0,
    minHeight: 38,
    marginBottom: 6,
  },
  pillsContent: {
    gap: 8,
    paddingVertical: 2,
    alignItems: 'center',
  },
  pill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  pillText: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  listContent: {
    gap: 2,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingTop: 12,
    paddingBottom: 4,
  },
  sectionHeadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginTop: 6,
    borderRadius: 9,
  },
  sectionHeadLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  sectionHeadText: {
    fontSize: 12,
    fontWeight: '600',
  },
  sectionHeadCount: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  recentToggleBtn: {
    alignSelf: 'flex-start',
    marginLeft: 10,
    marginTop: 2,
    marginBottom: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
  },
  recentToggleText: {
    fontSize: 12,
    fontWeight: '500',
  },
  wsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
  },
  wsHeaderTitle: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '600',
  },
  wsHeaderCount: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  emptyWrap: {
    paddingVertical: 48,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13.5,
  },
});
