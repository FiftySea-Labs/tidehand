import { ProjectSyncManager } from '../../src/features/projects/ProjectSyncManager';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { MobileBotAvatar } from '../../src/components/EntityAvatar';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { mobileToast } from '../../src/components/toast';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { MobileProjectCreateSheet } from '../../src/features/projects/MobileProjectCreateSheet';
import {
  buildMobileProjectHostPrincipalScope,
  isMobileProjectAutoResumeSuppressed,
  readLastActiveMobileProjectId,
  writeLastActiveMobileProjectId,
} from '../../src/features/projects/layout/projectPadLayoutStore';
import { MobileProjectIdentityBadge } from '../../src/features/projects/MobileProjectPrimitives';
import { hostSupportsProjects, type MobileProjectSummary } from '../../src/features/projects/projectClient';
import { hostSupportsProjectsV3 } from '../../src/features/projects/projectV3Client';
import { isStaleProjectsLoad, resolveProjectsTabViewState } from '../../src/features/projects/projectsTabState';
import { canGlobalSearchOnHost, canViewLibraryOnHost } from '../../src/features/security/aclPermissions';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function ProjectsTab() {
  const router = useRouter();
  const { create: createParam } = useLocalSearchParams<{ create?: string }>();
  const isFocused = useIsFocused();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    listProjects,
    searchGlobal,
    listHostDirs,
    createHostDir,
    inspectProjectDirectory,
    archiveProject,
    listProjectTemplates,
    createProject,
  } = useRemoteActions();
  const { language, effectiveAcl, hostCapabilities, connectionState, activeHost, demoMode, hydrationState } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        connectionState: s.connectionState,
        activeHost: s.activeHost,
        demoMode: s.demoMode,
        hydrationState: s.hydrationState,
      })),
    );
  const { cachedProjects, bots } = useRosterStore(useShallow((s) => ({ cachedProjects: s.projects, bots: s.bots })));

  const isOnline = connectionState.kind === 'online';
  const supported = hostSupportsProjects(hostCapabilities);
  const canCreateRemoteProject = Boolean(isOnline && effectiveAcl?.isOwner && hostSupportsProjectsV3(hostCapabilities));
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowLibrary = canViewLibraryOnHost(hostCapabilities);

  const [items, setItems] = useState<MobileProjectSummary[]>(() => cachedProjects);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [restoringProjectId, setRestoringProjectId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [loading, setLoading] = useState(() => cachedProjects.length === 0 && isOnline && supported);
  const [refreshing, setRefreshing] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const loadSeqRef = useRef(0);

  const isWideGrid = adaptive.width >= 760;

  useEffect(() => {
    setQuery('');
    setSyncOpen(false);
  }, [activeHost?.hostId]);

  useEffect(() => {
    if (!isFocused) {
      setCreateOpen(false);
    }
  }, [isFocused]);

  useEffect(() => {
    if (createParam === '1' && canCreateRemoteProject) {
      setCreateOpen(true);
    }
  }, [createParam, canCreateRemoteProject]);

  useEffect(() => {
    setItems(cachedProjects);
    if (cachedProjects.length > 0) {
      setLoading(false);
    }
  }, [cachedProjects]);

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      setShowGlobalSearch(true);
      return true;
    },
    isFocused && allowGlobalSearch && !showGlobalSearch,
  );

  const load = useCallback(
    async (isRefresh = false) => {
      const requestSeq = ++loadSeqRef.current;
      const requestHostId = useHostSessionStore.getState().activeHost?.hostId ?? null;
      if (!supported) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!isOnline) {
        setItems(useRosterStore.getState().projects);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (isRefresh) setRefreshing(true);
      else if (useRosterStore.getState().projects.length === 0) setLoading(true);
      try {
        const list = await listProjects();
        if (
          isStaleProjectsLoad({
            requestSeq,
            latestSeq: loadSeqRef.current,
            requestHostId,
            currentHostId: useHostSessionStore.getState().activeHost?.hostId ?? null,
          })
        ) {
          return;
        }
        setItems(list);
      } catch {
        if (
          isStaleProjectsLoad({
            requestSeq,
            latestSeq: loadSeqRef.current,
            requestHostId,
            currentHostId: useHostSessionStore.getState().activeHost?.hostId ?? null,
          })
        ) {
          return;
        }
        // Keep cached/existing list on transient disconnect.
        const fallback = useRosterStore.getState().projects;
        if (fallback.length > 0) setItems(fallback);
      } finally {
        if (requestSeq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [isOnline, listProjects, supported],
  );

  useEffect(() => {
    void load(false);
  }, [activeHost?.hostId, load]);

  const viewState = resolveProjectsTabViewState({
    supported,
    capabilitiesCount: hostCapabilities.size,
    loading,
    itemCount: items.length,
    isOnline,
    demoMode,
    hydrationState,
    connectionKind: connectionState.kind,
  });

  const activeItems = useMemo(() => items.filter((item) => !item.archived), [items]);
  const archivedItems = useMemo(() => items.filter((item) => item.archived), [items]);

  const hostPrincipalScope = useMemo(
    () =>
      buildMobileProjectHostPrincipalScope({
        demoMode,
        hostId: activeHost?.hostId,
        principalId: effectiveAcl?.principalId,
      }),
    [activeHost?.hostId, demoMode, effectiveAcl?.principalId],
  );

  // Align Pad navigation with Desktop: entering Projects automatically resumes the last active
  // project for the current host+principal unless explicitly returning to the overview list.
  const autoResumedCycleRef = useRef(false);
  useEffect(() => {
    if (!isFocused) {
      autoResumedCycleRef.current = false;
      return;
    }
    if (
      autoResumedCycleRef.current ||
      !shell.geometry.showRail ||
      createParam === '1' ||
      createOpen ||
      viewState !== 'ready' ||
      activeItems.length === 0 ||
      isMobileProjectAutoResumeSuppressed(hostPrincipalScope)
    ) {
      return;
    }
    const rememberedId = readLastActiveMobileProjectId(hostPrincipalScope);
    if (rememberedId !== null && !activeItems.some((item) => item.id === rememberedId)) {
      // Remembered project was archived, deleted, or had access revoked: fall back safely to the overview grid.
      autoResumedCycleRef.current = true;
      return;
    }
    const targetId = rememberedId ?? activeItems[0]!.id;
    autoResumedCycleRef.current = true;
    router.replace(`/projects/${encodeURIComponent(targetId)}` as Href);
  }, [activeItems, createOpen, createParam, hostPrincipalScope, isFocused, router, shell.geometry.showRail, viewState]);

  const filteredActiveItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return activeItems;
    return activeItems.filter(
      (item) => item.name.toLowerCase().includes(q) || item.folderLabel.toLowerCase().includes(q),
    );
  }, [activeItems, query]);

  const filteredArchivedItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return archivedItems;
    return archivedItems.filter(
      (item) => item.name.toLowerCase().includes(q) || item.folderLabel.toLowerCase().includes(q),
    );
  }, [archivedItems, query]);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const renderProjectCard = useCallback(
    (item: (typeof items)[number]) => {
      const leadBot = botsById.get(item.leadBotId);
      const isArchivedItem = item.archived === true;
      const canRestoreItem = Boolean(
        isArchivedItem && isOnline && (effectiveAcl?.isOwner || item.remoteGrantMode === 'manage'),
      );
      const memberBots = [...new Set([item.leadBotId, ...(item.memberBotIds ?? [])])]
        .map((id) => botsById.get(id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b))
        .slice(0, 3);
      const card = (
        <Pressable
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            if (!isArchivedItem) {
              writeLastActiveMobileProjectId(hostPrincipalScope, item.id);
            }
            router.push(`/projects/${encodeURIComponent(item.id)}` as Href);
          }}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
              borderColor: theme.colors.border,
              opacity: isArchivedItem ? 0.78 : 1,
              transform: [{ scale: pressed ? 0.985 : 1 }],
            },
          ]}
        >
          <MobileProjectIdentityBadge
            theme={theme}
            projectId={item.id}
            icon={item.icon}
            color={item.color}
            templateId={item.templateId}
            leadBot={leadBot}
            pending={(item.pendingConsentCount ?? 0) > 0}
            size="md"
          />
          <View style={styles.rowMeta}>
            <Text style={[styles.rowName, { color: theme.colors.text }]} numberOfLines={1}>
              {item.name}
            </Text>
            <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
              {item.folderLabel}
              {isArchivedItem ? ` · ${tMobile(language, 'mobile.projects.archivedBadge')}` : ''}
              {(item.pendingConsentCount ?? 0) > 0
                ? ` · ${tMobile(language, 'mobile.projects.pendingApprovalCount', { count: item.pendingConsentCount ?? 0 })}`
                : ''}
            </Text>
          </View>
          {canRestoreItem ? (
            <Pressable
              disabled={restoringProjectId === item.id}
              onPress={(e) => {
                e.stopPropagation();
                if (restoringProjectId) return;
                setRestoringProjectId(item.id);
                void archiveProject({ projectId: item.id, archived: false })
                  .then(() => {
                    mobileToast.success(tMobile(language, 'mobile.projects.projectRestoredToast'));
                    void load(false);
                  })
                  .catch((err) => {
                    Alert.alert(
                      tMobile(language, 'mobile.projects.unarchiveProject'),
                      err instanceof Error ? err.message : String(err),
                    );
                  })
                  .finally(() => setRestoringProjectId(null));
              }}
              style={[
                styles.restorePill,
                {
                  borderColor: theme.colors.fieldBorder,
                  backgroundColor: theme.colors.surfaceL3,
                  opacity: restoringProjectId === item.id ? 0.5 : 1,
                },
              ]}
              testID={`projects.restore.${item.id}`}
            >
              <Text style={[styles.restorePillText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.restoreActionPill')}
              </Text>
            </Pressable>
          ) : memberBots.length > 0 ? (
            <View style={styles.avatarStack}>
              {memberBots.map((bot, idx) => (
                <View
                  key={bot.id}
                  style={[
                    styles.avatarStackItem,
                    {
                      marginLeft: idx === 0 ? 0 : -6,
                      borderColor: theme.colors.surfaceL2,
                    },
                  ]}
                >
                  <MobileBotAvatar bot={bot} size={20} />
                </View>
              ))}
            </View>
          ) : null}
          <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
        </Pressable>
      );
      return isWideGrid ? (
        <View key={item.id} style={styles.gridCell}>
          {card}
        </View>
      ) : (
        <View key={item.id}>{card}</View>
      );
    },
    [
      archiveProject,
      botsById,
      effectiveAcl?.isOwner,
      hostPrincipalScope,
      isOnline,
      isWideGrid,
      language,
      load,
      restoringProjectId,
      router,
      theme,
    ],
  );

  return (
    <SafeAreaView
      style={[styles.root, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="projects.screen"
    >
      <MobileRootTabHeader
        title={tMobile(language, 'mobile.projects.title')}
        language={language}
        horizontalPadding={adaptive.horizontalPadding}
        maxContentWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
        showRail={shell.geometry.showRail}
        testIDPrefix="projects"
        onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
        showSearch={allowGlobalSearch}
        onOpenSearch={() => setShowGlobalSearch(true)}
        primaryAction={
          canCreateRemoteProject
            ? {
                icon: 'plus',
                accessibilityLabel: tMobile(language, 'mobile.projects.addTitle'),
                testID: 'projects.createBtn',
                onPress: () => setCreateOpen(true),
              }
            : undefined
        }
      />

      {syncOpen ? <ProjectSyncManager onClose={() => setSyncOpen(false)} /> : null}
      {!isOnline && viewState === 'ready' ? (
        <View
          style={[
            styles.offlineBanner,
            {
              borderBottomColor: theme.colors.border,
              paddingHorizontal: adaptive.horizontalPadding,
              maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              alignSelf: 'center',
              width: '100%',
            },
          ]}
        >
          <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
            <Text style={[styles.offlineText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.offlineReadOnlyBanner')}
            </Text>
          </View>
        </View>
      ) : null}

      {viewState === 'unsupported' ? (
        <View style={[styles.emptyWrap, { paddingBottom: shell.geometry.showRail ? 48 : FLOATING_TAB_BAR_CLEARANCE }]}>
          <Reicon name="folder" color={theme.colors.muted} size={28} boxSize={36} />
          <Text style={[styles.emptyBody, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.unsupportedHost')}
          </Text>
        </View>
      ) : viewState === 'loading' ? (
        <View style={[styles.emptyWrap, { paddingBottom: shell.geometry.showRail ? 48 : FLOATING_TAB_BAR_CLEARANCE }]}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : (
        <FlatList
          key={isWideGrid ? 'grid-2' : 'list-1'}
          numColumns={isWideGrid ? 2 : 1}
          columnWrapperStyle={isWideGrid ? styles.gridRow : undefined}
          keyboardShouldPersistTaps="handled"
          data={filteredActiveItems}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={
            items.length > 2 ? (
              <View
                style={[
                  styles.searchWrap,
                  { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                ]}
              >
                <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder={tMobile(language, 'mobile.projects.searchProjectsPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  autoCorrect={false}
                  autoCapitalize="none"
                  returnKeyType="search"
                  style={[styles.searchInput, { color: theme.colors.text }]}
                />
                {query.length > 0 ? (
                  <Pressable
                    onPress={() => setQuery('')}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={tMobile(language, 'common.action.clear')}
                  >
                    <Reicon name="closeCircle" color={theme.colors.muted} size={15} boxSize={20} />
                  </Pressable>
                ) : null}
              </View>
            ) : null
          }
          contentContainerStyle={[
            styles.listContent,
            {
              maxWidth: adaptive.maxContentWidth,
              alignSelf: 'center',
              width: '100%',
              paddingHorizontal: adaptive.horizontalPadding,
              paddingBottom: shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16,
            },
          ]}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={theme.colors.accent} />
          }
          ListEmptyComponent={
            filteredArchivedItems.length > 0 ? null : items.length > 0 && query.trim().length > 0 ? (
              <View style={styles.emptyWrap}>
                <Reicon name="search" color={theme.colors.muted} size={24} boxSize={34} />
                <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                  {tMobile(language, 'mobile.projects.noMatchingProjects')}
                </Text>
              </View>
            ) : (
              <View style={styles.emptyWrap}>
                <Reicon name="folder" color={theme.colors.muted} size={28} boxSize={36} />
                <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                  {tMobile(language, 'mobile.projects.emptyTitle')}
                </Text>
                <Text style={[styles.emptyBody, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.projects.emptyBody')}
                </Text>
              </View>
            )
          }
          ListFooterComponent={
            filteredArchivedItems.length > 0 ? (
              <View style={styles.archivedSection}>
                <Pressable
                  onPress={() => setShowArchived((v) => !v)}
                  style={styles.archivedToggleRow}
                  testID="projects.toggleArchived"
                >
                  <Reicon
                    name={showArchived ? 'chevronDown' : 'chevronRight'}
                    color={theme.colors.muted}
                    size={13}
                    boxSize={16}
                  />
                  <Text style={{ fontSize: 12.5, fontWeight: '500', color: theme.colors.muted }}>
                    {showArchived
                      ? tMobile(language, 'mobile.projects.hideArchived')
                      : tMobile(language, 'mobile.projects.showArchived', { count: filteredArchivedItems.length })}
                  </Text>
                </Pressable>
                {showArchived ? (
                  <View style={isWideGrid ? styles.archivedGridWrap : styles.archivedStack}>
                    {filteredArchivedItems.map((archivedItem) => renderProjectCard(archivedItem))}
                  </View>
                ) : null}
              </View>
            ) : null
          }
          renderItem={({ item }) => renderProjectCard(item)}
        />
      )}

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={searchGlobal}
        onSelectHit={(target) => router.push(target.href as Href)}
        onClose={() => setShowGlobalSearch(false)}
      />

      <MobileProjectCreateSheet
        visible={createOpen}
        theme={theme}
        language={language}
        bots={bots}
        onListHostDirs={listHostDirs}
        onCreateHostDir={createHostDir}
        onInspectDirectory={inspectProjectDirectory}
        onRestoreArchivedProject={async (archivedId) => {
          await archiveProject({ projectId: archivedId, archived: false });
          await load(false);
        }}
        onListTemplates={listProjectTemplates}
        onCreateProject={createProject}
        onCreated={(newProjectId) => {
          writeLastActiveMobileProjectId(hostPrincipalScope, newProjectId);
          void load(false);
          router.push(`/projects/${encodeURIComponent(newProjectId)}` as Href);
        }}
        onClose={() => setCreateOpen(false)}
      />

      {!shell.geometry.showRail ? (
        <MobileWorkspaceToolsMenu
          visible={showWorkspaceTools}
          language={language}
          allowLibrary={allowLibrary}
          rightOffset={adaptive.horizontalPadding}
          onSync={() => {
            setShowWorkspaceTools(false);
            setSyncOpen(true);
          }}
          testID="projects.workspaceToolsMenu"
          onClose={() => setShowWorkspaceTools(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  listContent: { paddingTop: 10, gap: 10 },
  gridRow: { marginHorizontal: -5 },
  gridCell: { width: '50%', paddingHorizontal: 5 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 4,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowMeta: { flex: 1, gap: 2 },
  rowName: { fontSize: 15, fontWeight: '600' },
  rowSub: { fontSize: 12.5 },
  avatarStack: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatarStackItem: {
    borderRadius: 999,
    borderWidth: 1.5,
    overflow: 'hidden',
  },
  restorePill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  restorePillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  archivedSection: {
    marginTop: 6,
    gap: 10,
  },
  archivedToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingVertical: 8,
    paddingHorizontal: 4,
  },
  archivedStack: {
    gap: 10,
  },
  archivedGridWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginHorizontal: -5,
    rowGap: 10,
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    paddingVertical: 48,
    gap: 10,
  },
  emptyTitle: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  emptyBody: { fontSize: 13.5, lineHeight: 20, textAlign: 'center' },
  offlineBanner: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  offlineRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
  },
  offlineText: {
    fontSize: 12.5,
  },
});
