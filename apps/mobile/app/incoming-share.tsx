import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePreventRemove } from '@react-navigation/native';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { type Href, useNavigation, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { ConnectionDot } from '../src/components/ConnectionDot';
import { HostSwitcherModal } from '../src/components/HostSwitcherModal';
import { Reicon } from '../src/components/Reicon';
import { useAdaptiveLayout } from '../src/components/ResponsiveLayout';
import { IncomingShareDestinationLists } from '../src/components/share/IncomingShareDestinationLists';
import { IncomingSharePinnedDock } from '../src/components/share/IncomingSharePinnedDock';
import { IncomingSharePreviewCard } from '../src/components/share/IncomingSharePreviewCard';
import { IncomingShareProjectConfirmCard } from '../src/components/share/IncomingShareProjectConfirmCard';
import { SharePinnedTargetsSheet } from '../src/components/share/SharePinnedTargetsSheet';
import { mobileToast } from '../src/components/toast';
import { useVisualConnectionIndicator } from '../src/components/useVisualConnectionIndicator';
import { useRemoteActions } from '../src/context/RemoteAppContext';
import { formatMobileHostDisplayName } from '../src/features/hosts/hostDisplayName';
import {
  canEditProjectRemotely,
  hostSupportsProjects,
  type MobileProjectSummary,
} from '../src/features/projects/projectClient';
import { canChatWithBot, formatRemoteErrorMessage } from '../src/features/security/aclPermissions';
import {
  clearIncomingShareBatch,
  getIncomingShareBatch,
  markIncomingShareScreenMounted,
  removeIncomingShareFile,
  selectIncomingShareBot,
  subscribeIncomingShare,
} from '../src/features/share/incomingShareStore';
import { executeIncomingShareProjectDrop } from '../src/features/share/projectShareDrop';
import { cleanupIncomingShareBatchFiles } from '../src/features/share/shareFileCleanup';
import {
  bindShareTargetsPrefsStorage,
  clearSharePinnedTargets,
  hydrateShareTargetPreferences,
  importSharePinsFromSidebar,
  MAX_SHARE_PINNED_TARGETS_PER_HOST,
  moveShareTargetPin,
  partitionIncomingShareTargets,
  recordRecentShareTarget,
  removeSharePreferencesForHost,
  toggleShareTargetPin,
  useSharePinnedTargets,
  useShareRecentTargets,
  type IncomingShareTargetRef,
} from '../src/features/share/sharePinnedTargetsStore';
import { tMobile } from '../src/i18n';
import { useHostSessionStore, useRosterStore } from '../src/stores/remoteStores';
import { useMobileTheme } from '../src/theme/ThemeProvider';
import { getSharedMobilePrefsStorage } from '../src/transport/persistentStorage';

/**
 * Incoming OS share destination chooser.
 * Supports customizable per-host pinned targets (Projects & BOTs), rich media/file
 * previews, direct E2EE chunked drops into writable Projects, and BOT composer handoff.
 */
export default function IncomingShareScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const {
    createProjectEntry,
    appendProjectFile,
    uploadProjectFile,
    createBotConversation,
    sendBotMessage,
    switchHost,
    renameHost,
    removeHost,
  } = useRemoteActions();
  const {
    bootReady,
    language,
    activeHost,
    hostPoolEntries,
    effectiveAcl,
    hostCapabilities,
    connectionState,
    demoMode,
  } = useHostSessionStore(
    useShallow((s) => ({
      bootReady: s.bootReady,
      language: s.language,
      activeHost: s.activeHost,
      hostPoolEntries: s.hostPoolEntries,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      connectionState: s.connectionState,
      demoMode: s.demoMode,
    })),
  );
  const { bots, projects, sidebarPrefs } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      projects: s.projects,
      sidebarPrefs: s.sidebarPrefs,
    })),
  );
  const batch = useSyncExternalStore(subscribeIncomingShare, getIncomingShareBatch, getIncomingShareBatch);
  const visualIndicator = useVisualConnectionIndicator(connectionState);

  // Isolate Demo mode pins/recents from real paired hosts even when `activeHost` remains populated.
  const scopeHostId = demoMode ? '__demo__' : (activeHost?.hostId ?? null);
  const pinnedRefs = useSharePinnedTargets(scopeHostId);
  const recentRefs = useShareRecentTargets(scopeHostId);

  const [query, setQuery] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [dropNote, setDropNote] = useState('');
  const [appendDaily, setAppendDaily] = useState(false);
  const [askLeadBot, setAskLeadBot] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [showPinsSheet, setShowPinsSheet] = useState(false);
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number; percent: number } | null>(
    null,
  );
  const abortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const leavingViaHandoffRef = useRef(false);
  const bypassPreventRemoveRef = useRef(false);

  const releaseUnclaimedBatch = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    if (leavingViaHandoffRef.current) return;
    const live = getIncomingShareBatch();
    if (live && !live.destinationBotId) {
      const removed = clearIncomingShareBatch(live.id);
      void cleanupIncomingShareBatchFiles(removed);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    leavingViaHandoffRef.current = false;
    bindShareTargetsPrefsStorage(() => getSharedMobilePrefsStorage());
    void hydrateShareTargetPreferences();
    const releaseMount = markIncomingShareScreenMounted();
    return () => {
      mountedRef.current = false;
      releaseMount();
      releaseUnclaimedBatch();
    };
  }, [releaseUnclaimedBatch]);

  useEffect(() => {
    if (!selectedProjectId && !submitting) {
      bypassPreventRemoveRef.current = false;
    }
  }, [selectedProjectId, submitting]);

  // Step back from project confirmation card before discarding the shared batch, and confirm
  // before aborting an in-flight upload on iOS swipe-back or Android hardware back.
  // First arg stays strictly reactive; synchronous bypasses (completed handoff/cancel) check the ref inside the callback.
  usePreventRemove(Boolean(selectedProjectId) || submitting, ({ data }) => {
    if (bypassPreventRemoveRef.current) {
      bypassPreventRemoveRef.current = false;
      navigation.dispatch(data.action);
      return;
    }
    if (submitting) {
      Alert.alert(
        tMobile(language, 'mobile.workspace.shareTitle'),
        tMobile(language, 'mobile.workspace.shareCancelUploadDesc'),
        [
          { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
          {
            text: tMobile(language, 'mobile.workspace.shareCancelUploadAction'),
            style: 'destructive',
            onPress: () => {
              abortControllerRef.current?.abort();
              abortControllerRef.current = null;
              navigation.dispatch(data.action);
            },
          },
        ],
      );
      return;
    }
    if (selectedProjectId) {
      setSelectedProjectId(null);
    }
  });

  // Run cleanup on committed iOS swipe-back and Android system back only when removal was NOT prevented.
  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (event) => {
      if (event.defaultPrevented) return;
      releaseUnclaimedBatch();
    });
    return unsubscribe;
  }, [navigation, releaseUnclaimedBatch]);

  // Reset transient selection whenever a new share batch supersedes in-place or host switches.
  useEffect(() => {
    bypassPreventRemoveRef.current = false;
    setSelectedProjectId(null);
    setDropNote('');
    setAppendDaily(false);
    setAskLeadBot(false);
  }, [batch?.id, scopeHostId]);

  const isOnline = connectionState.kind === 'online';
  const projectsEnabled = hostSupportsProjects(hostCapabilities);
  const hasMultiHost = !demoMode && hostPoolEntries.length > 1;

  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);

  const writableProjects = useMemo(() => {
    if (demoMode || !projectsEnabled) return [] as MobileProjectSummary[];
    return projects.filter((p) => !p.archived && canEditProjectRemotely(effectiveAcl, p.remoteGrantMode, p.id));
  }, [demoMode, effectiveAcl, projects, projectsEnabled]);

  const writableBots = useMemo(() => bots.filter((bot) => canChatWithBot(effectiveAcl, bot.id)), [bots, effectiveAcl]);

  const writableBotIds = useMemo(() => new Set(writableBots.map((bot) => bot.id)), [writableBots]);

  const visibleWritableKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const p of writableProjects) keys.add(`project:${p.id}`);
    for (const b of writableBots) keys.add(`bot:${b.id}`);
    return keys;
  }, [writableBots, writableProjects]);

  const partition = useMemo(
    () =>
      partitionIncomingShareTargets({
        projects: writableProjects,
        bots: writableBots,
        pinnedRefs,
        recentRefs,
        query,
      }),
    [pinnedRefs, query, recentRefs, writableBots, writableProjects],
  );

  const importableSidebarBotCount = useMemo(() => {
    if (demoMode || !sidebarPrefs?.pins?.length) return 0;
    let count = 0;
    const seen = new Set<string>();
    for (const pin of sidebarPrefs.pins) {
      if (pin.kind !== 'bot' || !writableBotIds.has(pin.id)) continue;
      const key = `bot:${pin.id}`;
      if (partition.pinnedKeySet.has(key) || seen.has(key)) continue;
      seen.add(key);
      count += 1;
    }
    return count;
  }, [demoMode, partition.pinnedKeySet, sidebarPrefs?.pins, writableBotIds]);

  const selectedProject = useMemo(
    () => writableProjects.find((p) => p.id === selectedProjectId) ?? null,
    [selectedProjectId, writableProjects],
  );

  const canAskLeadBot = Boolean(selectedProject && canChatWithBot(effectiveAcl, selectedProject.leadBotId));

  const leaveScreen = useCallback(() => {
    bypassPreventRemoveRef.current = true;
    if (router.canGoBack()) {
      router.back();
    } else if (!bootReady) {
      router.replace('/');
    } else {
      router.replace(activeHost || demoMode ? '/(tabs)/bots' : '/pair');
    }
  }, [activeHost, bootReady, demoMode, router]);

  const formatDestinationLabel = useCallback(
    (project: MobileProjectSummary): string =>
      project.inboxDir
        ? tMobile(language, 'mobile.projects.destSubdir', { dir: project.inboxDir })
        : tMobile(language, 'mobile.projects.destRoot'),
    [language],
  );

  async function handleCancel() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    const removed = clearIncomingShareBatch(batch?.id);
    await cleanupIncomingShareBatchFiles(removed);
    leaveScreen();
  }

  async function handleRemoveFile(fileId: string) {
    if (!batch || submitting) return;
    const { removedFile, emptied } = removeIncomingShareFile(batch.id, fileId);
    if (removedFile?.isolatedDir) {
      await FileSystem.deleteAsync(removedFile.isolatedDir, { idempotent: true }).catch(() => {
        // Best-effort cleanup of removed shared file slot.
      });
    }
    if (emptied) {
      await cleanupIncomingShareBatchFiles({ ...batch, files: removedFile ? [removedFile] : batch.files });
      leaveScreen();
    }
  }

  const handleTogglePin = useCallback(
    (target: IncomingShareTargetRef, name: string, showToast = true) => {
      if (!scopeHostId) return;
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {
          // Ignore haptic failures on unsupported devices.
        });
      }
      const outcome = toggleShareTargetPin(scopeHostId, target, { visibleKeys: visibleWritableKeys });
      if (outcome === 'limit_reached') {
        mobileToast.info(
          tMobile(language, 'mobile.workspace.sharePinLimitReached', { count: MAX_SHARE_PINNED_TARGETS_PER_HOST }),
        );
        return;
      }
      if (showToast) {
        mobileToast.show(
          outcome === 'pinned'
            ? tMobile(language, 'mobile.workspace.sharePinnedToast', { name })
            : tMobile(language, 'mobile.workspace.shareUnpinnedToast', { name }),
          {
            tone: 'neutral',
            action: {
              label: tMobile(language, 'common.action.undo'),
              onPress: () => {
                toggleShareTargetPin(scopeHostId, target, { visibleKeys: visibleWritableKeys });
              },
            },
          },
        );
      }
    },
    [language, scopeHostId, visibleWritableKeys],
  );

  const handleMovePin = useCallback(
    (target: IncomingShareTargetRef, direction: 'up' | 'down') => {
      if (!scopeHostId) return;
      moveShareTargetPin(scopeHostId, target, direction, { visibleKeys: partition.pinnedKeySet });
    },
    [partition.pinnedKeySet, scopeHostId],
  );

  const handleClearPins = useCallback(() => {
    if (!scopeHostId) return;
    clearSharePinnedTargets(scopeHostId);
  }, [scopeHostId]);

  const handleImportSidebarPins = useCallback(() => {
    if (!scopeHostId) return;
    const added = importSharePinsFromSidebar(scopeHostId, sidebarPrefs?.pins, writableBotIds);
    if (added > 0) {
      mobileToast.success(tMobile(language, 'mobile.workspace.shareImportedPinsToast', { count: added }));
    }
  }, [language, scopeHostId, sidebarPrefs?.pins, writableBotIds]);

  const handleSelectBot = useCallback(
    (botId: string) => {
      if (!batch || submitting) return;
      if (selectIncomingShareBot(batch.id, botId)) {
        leavingViaHandoffRef.current = true;
        if (scopeHostId) {
          recordRecentShareTarget(scopeHostId, { kind: 'bot', id: botId });
        }
        router.replace(`/bots/${encodeURIComponent(botId)}`);
      }
    },
    [batch, router, scopeHostId, submitting],
  );

  const handleSelectProject = useCallback(
    (projectId: string) => {
      if (submitting) return;
      setSelectedProjectId(projectId);
    },
    [submitting],
  );

  const navigateToPairAfterCleanup = useCallback(async () => {
    const removed = clearIncomingShareBatch(batch?.id);
    await cleanupIncomingShareBatchFiles(removed);
    if (!mountedRef.current) return;
    router.replace('/pair');
  }, [batch?.id, router]);

  async function handleConfirmProjectDrop() {
    if (!batch || !selectedProject || submitting) return;

    setSubmitting(true);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const outcome = await executeIncomingShareProjectDrop({
        batch,
        project: selectedProject,
        dropNote,
        appendDaily,
        askLeadBot,
        canAskLeadBot,
        isOnline,
        hostId: activeHost?.hostId,
        effectiveAcl,
        actions: {
          createProjectEntry,
          appendProjectFile,
          uploadProjectFile,
          createBotConversation,
          sendBotMessage,
        },
        signal: controller.signal,
        onProgress: (progress) => {
          if (mountedRef.current) setUploadProgress(progress);
        },
      });

      if (outcome === 'offline_unavailable') {
        mobileToast.info(tMobile(language, 'mobile.projects.shareOfflineHint'));
        return;
      }

      if (scopeHostId) {
        recordRecentShareTarget(scopeHostId, { kind: 'project', id: selectedProject.id });
      }
      leavingViaHandoffRef.current = true;
      const removed = clearIncomingShareBatch(batch.id);
      await cleanupIncomingShareBatchFiles(removed);
      const targetProjectId = selectedProject.id;
      const targetProjectName = selectedProject.name;
      if (outcome === 'queued_offline') {
        mobileToast.success(tMobile(language, 'mobile.projects.shareQueuedOffline'));
      } else {
        mobileToast.success(tMobile(language, 'mobile.projects.savedToProject', { name: targetProjectName }), {
          action: {
            label: tMobile(language, 'mobile.projects.openProject'),
            onPress: () => router.push(`/projects/${encodeURIComponent(targetProjectId)}` as Href),
          },
        });
      }
      if (!mountedRef.current) return;
      bypassPreventRemoveRef.current = true;
      if (router.canGoBack()) router.back();
      else router.replace(`/projects/${encodeURIComponent(targetProjectId)}` as Href);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'TRANSFER_CANCELLED' && mountedRef.current) {
        mobileToast.error(
          isOnline ? formatRemoteErrorMessage(err, language) : err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      abortControllerRef.current = null;
      if (mountedRef.current) {
        setSubmitting(false);
        setUploadProgress(null);
      }
    }
  }

  const canManagePins = Boolean(scopeHostId && partition.totalWritableCount > 0 && batch && !selectedProject);
  const canSwitchHost = Boolean(hasMultiHost && activeHost && !selectedProject && !submitting);
  const hostDisplayName = formatMobileHostDisplayName(activeHost?.hostName);
  const hasAnyDestination = Boolean(activeHost || demoMode);

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} testID="incomingShare.screen">
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerSide}>
          <Pressable
            onPress={() => void handleCancel()}
            hitSlop={8}
            accessibilityRole="button"
            testID="incomingShare.cancel"
            style={({ pressed }) => [styles.headerIconBtn, pressed && { backgroundColor: theme.colors.quiet }]}
          >
            <Reicon name="x" color={theme.colors.text} size={18} />
          </Pressable>
        </View>

        <View style={styles.headerCenter}>
          <Text style={[styles.headerTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {tMobile(language, 'mobile.workspace.shareTitle')}
          </Text>
          {canSwitchHost ? (
            <Pressable
              onPress={() => setShowHostSwitcher(true)}
              hitSlop={6}
              accessibilityRole="button"
              testID="incomingShare.hostSwitcher"
              style={({ pressed }) => [styles.hostChip, pressed && { backgroundColor: theme.colors.quiet }]}
            >
              <ConnectionDot status={visualIndicator.status} size={6.5} />
              <Text style={[styles.hostChipText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                {hostDisplayName}
              </Text>
              <Reicon name="chevronDown" color={theme.colors.muted} size={11} boxSize={13} />
            </Pressable>
          ) : null}
        </View>

        <View style={[styles.headerSide, styles.headerSideRight]}>
          {canManagePins ? (
            <Pressable
              onPress={() => setShowPinsSheet(true)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.workspace.shareManagePinsTitle')}
              testID="incomingShare.managePins"
              style={({ pressed }) => [
                styles.pinHeaderBtn,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon
                name="pin"
                color={partition.pinnedItems.length > 0 ? theme.colors.accent : theme.colors.textSecondary}
                size={13}
                boxSize={15}
                filled={partition.pinnedItems.length > 0}
              />
              <Text
                style={[
                  styles.pinHeaderLabel,
                  { color: partition.pinnedItems.length > 0 ? theme.colors.text : theme.colors.textSecondary },
                ]}
              >
                {tMobile(language, 'mobile.workspace.shareManagePins')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {!batch ? (
        <View style={styles.emptyWrap}>
          <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.workspace.noSharedContentWaiting')}
          </Text>
        </View>
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            {
              width: '100%',
              maxWidth: adaptive.isWide ? 640 : undefined,
              alignSelf: 'center',
              paddingHorizontal: adaptive.horizontalPadding,
            },
          ]}
        >
          <IncomingSharePreviewCard
            batch={batch}
            language={language}
            theme={theme}
            disabled={submitting}
            onRemoveFile={(fileId) => void handleRemoveFile(fileId)}
          />

          {bootReady && !isOnline && hasAnyDestination ? (
            <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
              <Text style={[styles.offlineText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.shareOfflineHint')}
              </Text>
            </View>
          ) : null}

          {!bootReady ? (
            <View style={styles.bootWrap}>
              <ActivityIndicator size="small" color={theme.colors.muted} />
            </View>
          ) : !hasAnyDestination ? (
            <View style={styles.unpairedWrap}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.workspace.pairAndConnectAMac')}
              </Text>
              <Pressable
                onPress={() => void navigateToPairAfterCleanup()}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.pairCta,
                  { backgroundColor: theme.colors.ctaNeutral, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <Text style={[styles.pairCtaLabel, { color: theme.colors.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.workspace.sharePairMacCta')}
                </Text>
              </Pressable>
            </View>
          ) : selectedProject ? (
            <IncomingShareProjectConfirmCard
              project={selectedProject}
              leadBot={botsById.get(selectedProject.leadBotId)}
              destinationLabel={formatDestinationLabel(selectedProject)}
              hasFiles={batch.files.length > 0}
              canAskLeadBot={canAskLeadBot}
              dropNote={dropNote}
              appendDaily={appendDaily}
              askLeadBot={askLeadBot}
              submitting={submitting}
              uploadProgress={uploadProgress}
              language={language}
              theme={theme}
              onChangeTarget={() => setSelectedProjectId(null)}
              onChangeDropNote={setDropNote}
              onChangeAppendDaily={setAppendDaily}
              onChangeAskLeadBot={setAskLeadBot}
              onConfirm={() => void handleConfirmProjectDrop()}
            />
          ) : (
            <>
              <View
                style={[
                  styles.searchWrap,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                  },
                ]}
              >
                <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder={
                    writableProjects.length > 0
                      ? tMobile(language, 'mobile.projects.shareSearchPlaceholder')
                      : tMobile(language, 'mobile.workspace.searchBot')
                  }
                  placeholderTextColor={theme.colors.muted}
                  style={[styles.searchInput, { color: theme.colors.text }]}
                  testID="incomingShare.search"
                />
                {query.length > 0 ? (
                  <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityRole="button">
                    <Reicon name="x" color={theme.colors.muted} size={14} boxSize={16} />
                  </Pressable>
                ) : null}
              </View>

              {!partition.isSearching ? (
                <IncomingSharePinnedDock
                  items={partition.pinnedItems}
                  botsById={botsById}
                  language={language}
                  theme={theme}
                  disabled={submitting}
                  onSelectProject={handleSelectProject}
                  onSelectBot={handleSelectBot}
                  onLongPressItem={() => setShowPinsSheet(true)}
                  onOpenManage={() => setShowPinsSheet(true)}
                />
              ) : null}

              <IncomingShareDestinationLists
                partition={partition}
                hasWritableProjects={writableProjects.length > 0}
                botsById={botsById}
                language={language}
                theme={theme}
                formatDestinationLabel={formatDestinationLabel}
                onSelectProject={handleSelectProject}
                onSelectBot={handleSelectBot}
                onTogglePin={(target, name) => handleTogglePin(target, name)}
              />
            </>
          )}
        </ScrollView>
      )}

      <SharePinnedTargetsSheet
        visible={showPinsSheet}
        language={language}
        theme={theme}
        pinnedItems={partition.pinnedItems}
        pinnedKeySet={partition.pinnedKeySet}
        projects={writableProjects}
        bots={writableBots}
        botsById={botsById}
        importableSidebarBotCount={importableSidebarBotCount}
        onTogglePin={(target, name) => handleTogglePin(target, name, false)}
        onMovePin={handleMovePin}
        onClearPins={handleClearPins}
        onImportSidebarPins={handleImportSidebarPins}
        onClose={() => setShowPinsSheet(false)}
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
          removeSharePreferencesForHost(hostId);
          setShowHostSwitcher(false);
          if (empty) {
            await navigateToPairAfterCleanup();
          }
        }}
        onAddNew={() => {
          setShowHostSwitcher(false);
          router.push('/pair');
        }}
        onClose={() => setShowHostSwitcher(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    minHeight: 54,
  },
  headerSide: {
    minWidth: 84,
    maxWidth: 112,
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerSideRight: {
    justifyContent: 'flex-end',
  },
  headerIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: 4,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  hostChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    maxWidth: 190,
  },
  hostChipText: {
    fontSize: 11.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  pinHeaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    height: 30,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pinHeaderLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  bootWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 32,
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
  },
  unpairedWrap: {
    alignItems: 'center',
    paddingVertical: 32,
    gap: 16,
  },
  pairCta: {
    paddingHorizontal: 20,
    height: 42,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pairCtaLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  content: {
    paddingTop: 16,
    paddingBottom: 32,
    gap: 16,
  },
  offlineRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  offlineText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    height: 40,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
});
