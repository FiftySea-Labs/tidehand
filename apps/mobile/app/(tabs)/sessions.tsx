import { useCallback, useMemo, useState } from 'react';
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
import { LEGACY_DEFAULT_SESSION_SENTINEL, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { formatMobileHostDisplayName, MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { resolveGlobalSearchNavigationHref } from '../../src/features/roster/rosterHelpers';
import { MobileSessionCard } from '../../src/features/sessions/MobileSessionCard';
import {
  type MobileSessionsFlatRow,
  type MobileSessionsQuickFilter,
  useMobileSessionsOverview,
} from '../../src/features/sessions/useMobileSessionsOverview';
import { tMobile } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const rowKeyExtractor = (row: MobileSessionsFlatRow) => row.key;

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
    canWriteItem,
    allowGlobalSearch,
    loading,
    refreshing,
    statusFilter,
    setStatusFilter,
    includeAutomation,
    setIncludeAutomation,
    quickFilter,
    setQuickFilter,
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
  } = model;

  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);

  const openSession = useCallback(
    (item: UnifiedSessionItemDto) => {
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
    [router],
  );

  const openSessionActions = useCallback(
    (item: UnifiedSessionItemDto) => {
      const writable = canWriteItem(item);
      if (!writable && !item.projectId) return;
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      const isUnread =
        item.runtimeSummary.unreadDone || item.runtimeSummary.hasUnreadMessage || item.runtimeSummary.state === 'error';
      Alert.alert(item.title, undefined, [
        ...(writable && !item.archived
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
        ...(item.projectId
          ? [
              {
                text: tMobile(language, 'mobile.sessions.openInProject'),
                onPress: () =>
                  router.push(
                    `/projects/${encodeURIComponent(item.projectId!)}?sessionId=${encodeURIComponent(item.sessionId)}` as Href,
                  ),
              },
            ]
          : []),
        ...(writable
          ? [
              {
                text: tMobile(language, item.archived ? 'mobile.sessions.restore' : 'mobile.sessions.archive'),
                onPress: () => (item.archived ? void restoreSession(item) : void archiveSession(item)),
              },
            ]
          : []),
        { text: tMobile(language, 'mobile.sessions.cancel'), style: 'cancel' },
      ]);
    },
    [archiveSession, canWriteItem, language, markSessionRead, restoreSession, router, togglePin],
  );

  const openFilterSheet = useCallback(() => {
    Alert.alert(tMobile(language, 'mobile.sessions.filterTitle'), undefined, [
      {
        text: tMobile(language, 'mobile.sessions.statusActive'),
        onPress: () => setStatusFilter('active'),
      },
      {
        text: tMobile(language, 'mobile.sessions.statusRunning'),
        onPress: () => {
          setStatusFilter('running');
          setQuickFilter('all');
        },
      },
      {
        text: tMobile(language, 'mobile.sessions.statusArchived'),
        onPress: () => {
          setStatusFilter('archived');
          setQuickFilter('all');
        },
      },
      {
        text: `${includeAutomation ? '✓ ' : ''}${tMobile(language, 'mobile.sessions.showAutomation')}`,
        onPress: () => setIncludeAutomation(!includeAutomation),
      },
      { text: tMobile(language, 'mobile.sessions.cancel'), style: 'cancel' },
    ]);
  }, [includeAutomation, language, setIncludeAutomation, setQuickFilter, setStatusFilter]);

  const flatRows = useMemo<MobileSessionsFlatRow[]>(() => {
    const rows: MobileSessionsFlatRow[] = [];
    const showAll = quickFilter === 'all';

    if ((showAll || quickFilter === 'attention') && partitioned.needsAttention.length > 0) {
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

    if ((showAll || quickFilter === 'pinned') && partitioned.pinned.length > 0) {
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

    if (showAll && partitioned.recent.length > 0) {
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

    if ((showAll || quickFilter === 'workspaces') && partitioned.groups.length > 0) {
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
  }, [collapsedGroups, language, partitioned, query, quickFilter]);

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
            <Reicon name={item.collapsed ? 'chevronRight' : 'chevronDown'} color={theme.colors.muted} size={14} />
            <Reicon name={item.groupKind === 'project' ? 'folder' : 'bot'} color={theme.colors.muted} size={14} />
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
          hideOwnerTag={item.hideOwnerTag}
          language={language}
          theme={theme}
          onPress={openSession}
          onLongPress={openSessionActions}
        />
      );
    },
    [language, openSession, openSessionActions, theme, toggleGroupCollapsed],
  );

  // On iPad Expanded split-view, `TabletSessionsMasterPane` renders the live list beside this Detail pane.
  if (shell.showSplitEmptyStage) {
    return (
      <TabletEmptyDetailStage
        domain="sessions"
        language={language}
        hostLabel={formatMobileHostDisplayName(activeHost?.hostName)}
        isOnline={connectionState.kind === 'online'}
        connectionState={connectionState}
        showSidebarToggle={!shell.geometry.showDockedMaster}
        onToggleSidebar={shell.toggleSidebar}
      />
    );
  }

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

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <MobileRootTabHeader
        title={tMobile(language, 'mobile.base.tabSessions')}
        language={language}
        horizontalPadding={adaptive.horizontalPadding}
        maxContentWidth={adaptive.maxContentWidth}
        showRail={shell.geometry.showRail}
        testIDPrefix="sessions"
        onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
        showSearch={allowGlobalSearch}
        onOpenSearch={() => setShowGlobalSearch(true)}
        primaryAction={{
          icon: 'sliders',
          accessibilityLabel: tMobile(language, 'mobile.sessions.toggleArchived'),
          onPress: openFilterSheet,
          testID: 'sessions.toggleArchived',
        }}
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
                : tMobile(language, 'mobile.sessions.statusRunning')}
            </Text>
            <Text style={[styles.filterBannerAction, { color: theme.colors.accent }]}>
              {tMobile(language, 'mobile.sessions.backToActive')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <View style={[styles.searchWrap, { paddingHorizontal: adaptive.horizontalPadding }]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name="search" color={theme.colors.muted} size={15} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(language, 'mobile.sessions.searchPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            style={[styles.searchInput, { color: theme.colors.text }]}
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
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

      <FlatList
        data={flatRows}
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

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={actions.searchGlobal}
        onSelectHit={(hit) => {
          setShowGlobalSearch(false);
          const href = resolveGlobalSearchNavigationHref(hit);
          if (href) router.push(href as Href);
        }}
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
    </SafeAreaView>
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
  sectionHeadText: {
    fontSize: 12,
    fontWeight: '600',
  },
  sectionHeadCount: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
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
