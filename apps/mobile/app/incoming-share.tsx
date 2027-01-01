import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { ConnectionDot } from '../src/components/ConnectionDot';
import { MobileBotAvatar } from '../src/components/EntityAvatar';
import { HostSwitcherModal } from '../src/components/HostSwitcherModal';
import { Reicon } from '../src/components/Reicon';
import { useAdaptiveLayout } from '../src/components/ResponsiveLayout';
import { IncomingSharePinnedDock } from '../src/components/share/IncomingSharePinnedDock';
import { IncomingSharePreviewCard } from '../src/components/share/IncomingSharePreviewCard';
import { IncomingShareProjectConfirmCard } from '../src/components/share/IncomingShareProjectConfirmCard';
import { SharePinnedTargetsSheet } from '../src/components/share/SharePinnedTargetsSheet';
import { mobileToast } from '../src/components/toast';
import { useVisualConnectionIndicator } from '../src/components/useVisualConnectionIndicator';
import { useRemoteActions } from '../src/context/RemoteAppContext';
import { formatMobileHostDisplayName } from '../src/features/hosts/hostDisplayName';
import { readLocalFileBytes } from '../src/features/media/nativeFileIo';
import { MobileProjectIdentityBadge } from '../src/features/projects/MobileProjectPrimitives';
import {
  canEditProjectRemotely,
  hostSupportsProjects,
  type MobileProjectSummary,
} from '../src/features/projects/projectClient';
import { resolveProjectCacheFence } from '../src/features/projects/projectOfflineCache';
import {
  getSharedProjectOfflineQueue,
  rollbackStagedOfflineEntryDir,
  stageOfflineShareFilesToDocumentDir,
} from '../src/features/projects/projectOfflineQueueRuntime';
import { canChatWithBot, formatRemoteErrorMessage } from '../src/features/security/aclPermissions';
import {
  clearIncomingShareBatch,
  formatIncomingShareText,
  getIncomingShareBatch,
  markIncomingShareScreenMounted,
  removeIncomingShareFile,
  selectIncomingShareBot,
  subscribeIncomingShare,
  type IncomingShareBatch,
} from '../src/features/share/incomingShareStore';
import {
  bindShareTargetsPrefsStorage,
  clearSharePinnedTargets,
  hydrateShareTargetPreferences,
  importSharePinsFromSidebar,
  makeShareTargetKey,
  moveShareTargetPin,
  partitionIncomingShareTargets,
  recordRecentShareTarget,
  toggleShareTargetPin,
  useSharePinnedTargets,
  useShareRecentTargets,
  type IncomingShareTargetRef,
} from '../src/features/share/sharePinnedTargetsStore';
import { tMobile } from '../src/i18n';
import { useHostSessionStore, useRosterStore } from '../src/stores/remoteStores';
import { useMobileTheme } from '../src/theme/ThemeProvider';
import { getSharedMobilePrefsStorage } from '../src/transport/persistentStorage';

function buildSharedMarkdownDocument(params: { text?: string; url?: string; note?: string; stamp: string }): {
  fileName: string;
  content: string;
} {
  const lines: string[] = [];
  const cleanUrl = params.url?.trim();
  const cleanText = params.text?.trim();
  const cleanNote = params.note?.trim();

  if (cleanUrl) {
    lines.push('---');
    lines.push(`captured_at: ${new Date().toISOString()}`);
    lines.push(`source_url: ${cleanUrl}`);
    lines.push('---', '');
  }

  lines.push(`# Capture ${params.stamp}`, '');
  if (cleanNote) {
    lines.push(cleanNote, '');
  }
  if (cleanText) {
    lines.push(cleanText, '');
  }
  if (cleanUrl && !cleanText?.includes(cleanUrl)) {
    lines.push(cleanUrl, '');
  }

  return {
    fileName: `capture-${params.stamp}.md`,
    content: `${lines.join('\n').trimEnd()}\n`,
  };
}

async function cleanupShareBatchFiles(batch: IncomingShareBatch | null): Promise<void> {
  if (!batch?.files.length) return;
  await Promise.all(
    batch.files
      .map((f) => f.isolatedDir)
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) =>
        FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {
          // Best-effort cleanup of ephemeral share cache slots.
        }),
      ),
  );
}

/**
 * Incoming OS share destination chooser.
 * Supports customizable per-host pinned targets (Projects & BOTs), rich media/file
 * previews, direct E2EE chunked drops into writable Projects, and BOT composer handoff.
 */
export default function IncomingShareScreen() {
  const router = useRouter();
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
  const { language, activeHost, hostPoolEntries, effectiveAcl, hostCapabilities, connectionState, demoMode } =
    useHostSessionStore(
      useShallow((s) => ({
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

  const scopeHostId = activeHost?.hostId ?? (demoMode ? '__demo__' : null);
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

  useEffect(() => {
    bindShareTargetsPrefsStorage(() => getSharedMobilePrefsStorage());
    void hydrateShareTargetPreferences();
    return markIncomingShareScreenMounted();
  }, []);

  // Reset transient selection whenever a new share batch supersedes in-place or host switches.
  useEffect(() => {
    setSelectedProjectId(null);
    setDropNote('');
    setAppendDaily(false);
    setAskLeadBot(false);
  }, [batch?.id, scopeHostId]);

  const isOnline = connectionState.kind === 'online';
  const projectsEnabled = hostSupportsProjects(hostCapabilities);
  const hasMultiHost = hostPoolEntries.length > 1;

  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);

  const writableProjects = useMemo(() => {
    if (demoMode || !projectsEnabled) return [] as MobileProjectSummary[];
    return projects.filter((p) => !p.archived && canEditProjectRemotely(effectiveAcl, p.remoteGrantMode, p.id));
  }, [demoMode, effectiveAcl, projects, projectsEnabled]);

  const writableBots = useMemo(() => bots.filter((bot) => canChatWithBot(effectiveAcl, bot.id)), [bots, effectiveAcl]);

  const writableBotIds = useMemo(() => new Set(writableBots.map((bot) => bot.id)), [writableBots]);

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
    if (!sidebarPrefs?.pins?.length) return 0;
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
  }, [partition.pinnedKeySet, sidebarPrefs?.pins, writableBotIds]);

  const selectedProject = useMemo(
    () => writableProjects.find((p) => p.id === selectedProjectId) ?? null,
    [selectedProjectId, writableProjects],
  );

  const previewText = batch ? formatIncomingShareText(batch) : '';
  const canAskLeadBot = Boolean(selectedProject && canChatWithBot(effectiveAcl, selectedProject.leadBotId));

  const leaveScreen = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(activeHost || demoMode ? '/(tabs)/bots' : '/pair');
  }, [activeHost, demoMode, router]);

  function formatDestinationLabel(project: MobileProjectSummary): string {
    return project.inboxDir
      ? tMobile(language, 'mobile.projects.destSubdir', { dir: project.inboxDir })
      : tMobile(language, 'mobile.projects.destRoot');
  }

  async function handleCancel() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    const removed = clearIncomingShareBatch(batch?.id);
    await cleanupShareBatchFiles(removed);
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
      const nowPinned = toggleShareTargetPin(scopeHostId, target);
      if (showToast) {
        mobileToast.show(
          nowPinned
            ? tMobile(language, 'mobile.workspace.sharePinnedToast', { name })
            : tMobile(language, 'mobile.workspace.shareUnpinnedToast', { name }),
          {
            tone: 'neutral',
            action: {
              label: tMobile(language, 'common.action.undo'),
              onPress: () => {
                toggleShareTargetPin(scopeHostId, target);
              },
            },
          },
        );
      }
    },
    [language, scopeHostId],
  );

  const handleMovePin = useCallback(
    (target: IncomingShareTargetRef, direction: 'up' | 'down') => {
      if (!scopeHostId) return;
      moveShareTargetPin(scopeHostId, target, direction);
    },
    [scopeHostId],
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

  async function handleConfirmProjectDrop() {
    if (!batch || !selectedProject || submitting) return;

    const targetRelDir = selectedProject.inboxDir ?? '';
    const trimmedNote = dropNote.trim();
    const shouldTriggerLead = askLeadBot && canAskLeadBot;
    const isAppendDaily = batch.files.length === 0 && selectedProject.dailyNoteEnabled !== false && appendDaily;
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const rawDailyTpl =
      selectedProject.dailyNotePathTemplate?.trim() || '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';
    const expandedDaily = rawDailyTpl
      .replace(/\{\{YYYY-MM-DD\}\}/g, `${yyyy}-${mm}-${dd}`)
      .replace(/\{\{date\}\}/g, `${yyyy}-${mm}-${dd}`)
      .replace(/\{\{YYYY-MM\}\}/g, `${yyyy}-${mm}`)
      .replace(/\{\{YYYY\}\}/g, yyyy)
      .replace(/\{\{MM\}\}/g, mm)
      .replace(/\{\{DD\}\}/g, dd)
      .replace(/^\/+/, '');
    const dailyRelPath = /\.(md|markdown|txt)$/i.test(expandedDaily) ? expandedDaily : `${expandedDaily}.md`;
    const appendBody = [trimmedNote, batch.text?.trim(), batch.url?.trim()].filter(Boolean).join('\n\n');

    if (!isOnline) {
      const queue = getSharedProjectOfflineQueue();
      const fence = resolveProjectCacheFence(activeHost?.hostId, effectiveAcl);
      if (!queue || !fence) {
        mobileToast.info(tMobile(language, 'mobile.projects.shareOfflineHint'));
        return;
      }
      setSubmitting(true);
      const entryKey = `share-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let didStageFiles = false;
      try {
        if (isAppendDaily) {
          await queue.enqueue({
            hostId: fence.hostId,
            principalId: fence.principalId,
            aclVersion: fence.aclVersion,
            projectId: selectedProject.id,
            projectName: selectedProject.name,
            kind: 'append_note',
            relPath: dailyRelPath,
            sectionHeading: `### ${hhmm}`,
            content: appendBody || previewText || trimmedNote,
          });
        } else {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
          const stagedFiles = await stageOfflineShareFilesToDocumentDir({
            hostId: fence.hostId,
            entryKey,
            files: batch.files,
          });
          didStageFiles = stagedFiles.length > 0;
          const doc =
            stagedFiles.length === 0
              ? buildSharedMarkdownDocument({ text: batch.text, url: batch.url, note: trimmedNote, stamp })
              : undefined;
          const combinedNote = [trimmedNote, previewText].filter(Boolean).join('\n\n').slice(0, 1000);
          await queue.enqueue({
            hostId: fence.hostId,
            principalId: fence.principalId,
            aclVersion: fence.aclVersion,
            projectId: selectedProject.id,
            projectName: selectedProject.name,
            kind: 'share_drop',
            parentRelDir: targetRelDir,
            ...(doc ? { fileName: doc.fileName, content: doc.content } : {}),
            ...(combinedNote ? { note: combinedNote } : {}),
            ...(stagedFiles.length > 0 ? { files: stagedFiles } : {}),
            askLeadBot: shouldTriggerLead,
            leadBotId: selectedProject.leadBotId,
          });
        }
        if (scopeHostId) {
          recordRecentShareTarget(scopeHostId, { kind: 'project', id: selectedProject.id });
        }
        const removed = clearIncomingShareBatch(batch.id);
        await cleanupShareBatchFiles(removed);
        mobileToast.success(tMobile(language, 'mobile.projects.shareQueuedOffline'));
        if (router.canGoBack()) router.back();
        else router.replace(`/projects/${encodeURIComponent(selectedProject.id)}` as Href);
      } catch (err) {
        if (didStageFiles) {
          await rollbackStagedOfflineEntryDir(fence.hostId, entryKey);
        }
        mobileToast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      if (isAppendDaily) {
        await appendProjectFile({
          projectId: selectedProject.id,
          relPath: dailyRelPath,
          sectionHeading: `### ${hhmm}`,
          content: appendBody || previewText || trimmedNote,
          createIfMissing: true,
          clientMutationId: `share-daily-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        });
      } else if (batch.files.length === 0) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
        const doc = buildSharedMarkdownDocument({
          text: batch.text,
          url: batch.url,
          note: trimmedNote,
          stamp,
        });
        const created = await createProjectEntry({
          projectId: selectedProject.id,
          parentRelDir: targetRelDir,
          name: doc.fileName,
          kind: 'md',
          initialContent: doc.content,
        });
        if (shouldTriggerLead && created?.relPath) {
          try {
            const conv = await createBotConversation(selectedProject.leadBotId, undefined, {
              projectId: selectedProject.id,
            });
            if (conv?.id) {
              const prompt = trimmedNote
                ? `Saved \`${created.relPath}\` into this project.\n\nNote: ${trimmedNote}\n\nPlease review and summarize it.`
                : `Saved \`${created.relPath}\` into this project. Please review and summarize its key takeaways.`;
              await sendBotMessage(selectedProject.leadBotId, conv.id, prompt, undefined, undefined, undefined, [
                { kind: 'file', id: created.relPath, label: created.relPath.split('/').pop() ?? created.relPath },
              ]);
            }
          } catch {
            // File is already saved; best-effort lead BOT follow-up.
          }
        }
      } else {
        const total = batch.files.length;
        const combinedNote = [trimmedNote, previewText].filter(Boolean).join('\n\n').slice(0, 1000);
        for (let i = 0; i < total; i++) {
          const file = batch.files[i]!;
          setUploadProgress({ current: i + 1, total, percent: 0 });
          const bytes = await readLocalFileBytes(file.uri);
          const isLast = i === total - 1;
          await uploadProjectFile({
            projectId: selectedProject.id,
            name: file.name,
            mimeType: file.mimeType,
            bytes,
            targetRelDir,
            autoTriggerLeadBot: isLast && shouldTriggerLead,
            note: isLast && combinedNote ? combinedNote : undefined,
            signal: controller.signal,
            onProgress: ({ percent }) => {
              setUploadProgress({ current: i + 1, total, percent });
            },
          });
        }
      }

      if (scopeHostId) {
        recordRecentShareTarget(scopeHostId, { kind: 'project', id: selectedProject.id });
      }
      const removed = clearIncomingShareBatch(batch.id);
      await cleanupShareBatchFiles(removed);
      const targetProjectId = selectedProject.id;
      const targetProjectName = selectedProject.name;
      mobileToast.success(tMobile(language, 'mobile.projects.savedToProject', { name: targetProjectName }), {
        action: {
          label: tMobile(language, 'mobile.projects.openProject'),
          onPress: () => router.push(`/projects/${encodeURIComponent(targetProjectId)}` as Href),
        },
      });
      if (router.canGoBack()) router.back();
      else router.replace(`/projects/${encodeURIComponent(targetProjectId)}` as Href);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'TRANSFER_CANCELLED') {
        mobileToast.error(formatRemoteErrorMessage(err, language));
      }
    } finally {
      abortControllerRef.current = null;
      setSubmitting(false);
      setUploadProgress(null);
    }
  }

  const canManagePins = Boolean(scopeHostId && partition.totalWritableCount > 0 && batch && !selectedProject);
  const hostDisplayName = formatMobileHostDisplayName(activeHost?.hostName);
  const hasAnyDestination = Boolean(activeHost || demoMode);
  const showProjectsSection = partition.isSearching ? partition.projects.length > 0 : partition.projects.length > 0;
  const showBotsSection = partition.isSearching
    ? partition.bots.length > 0
    : partition.bots.length > 0 || (partition.pinnedItems.length === 0 && writableProjects.length === 0);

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
          {hasMultiHost && activeHost ? (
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

          {!isOnline && hasAnyDestination ? (
            <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
              <Text style={[styles.offlineText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.shareOfflineHint')}
              </Text>
            </View>
          ) : null}

          {!hasAnyDestination ? (
            <View style={styles.unpairedWrap}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.workspace.pairAndConnectAMac')}
              </Text>
              <Pressable
                onPress={() => router.replace('/pair')}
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

              {showProjectsSection ? (
                <View style={styles.sectionWrap}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                    {tMobile(language, 'mobile.projects.shareSectionProjects')}
                  </Text>
                  <View
                    style={[
                      styles.listCard,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    {partition.projects.map((project, idx) => {
                      const target: IncomingShareTargetRef = { kind: 'project', id: project.id };
                      const pinned = partition.pinnedKeySet.has(makeShareTargetKey(target));
                      return (
                        <View
                          key={project.id}
                          style={[
                            styles.rowOuter,
                            idx > 0 && {
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Pressable
                            onPress={() => handleSelectProject(project.id)}
                            accessibilityRole="button"
                            testID={`incomingShare.project.${project.id}`}
                            style={({ pressed }) => [
                              styles.rowMain,
                              pressed && { backgroundColor: theme.colors.selected },
                            ]}
                          >
                            <MobileProjectIdentityBadge
                              theme={theme}
                              projectId={project.id}
                              icon={project.icon}
                              color={project.color}
                              templateId={project.templateId}
                              leadBot={botsById.get(project.leadBotId)}
                              size="md"
                            />
                            <View style={styles.rowTextWrap}>
                              <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                                {project.name}
                              </Text>
                              <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                                {formatDestinationLabel(project)}
                              </Text>
                            </View>
                          </Pressable>

                          <Pressable
                            onPress={() => handleTogglePin(target, project.name)}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={
                              pinned
                                ? tMobile(language, 'mobile.workspace.shareUnpinAction')
                                : tMobile(language, 'mobile.workspace.sharePinAction')
                            }
                            testID={`incomingShare.pinToggle.project.${project.id}`}
                            style={({ pressed }) => [styles.rowPinBtn, pressed && { opacity: 0.6 }]}
                          >
                            <Reicon
                              name="pin"
                              color={pinned ? theme.colors.accent : theme.colors.muted}
                              size={15}
                              boxSize={20}
                              filled={pinned}
                            />
                          </Pressable>

                          <Pressable
                            onPress={() => handleSelectProject(project.id)}
                            accessibilityElementsHidden
                            importantForAccessibility="no-hide-descendants"
                            style={styles.rowChevronWrap}
                          >
                            <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                          </Pressable>
                        </View>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {showBotsSection ? (
                <View style={styles.sectionWrap}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                    {writableProjects.length > 0
                      ? tMobile(language, 'mobile.projects.shareSectionBots')
                      : tMobile(language, 'mobile.workspace.chooseDestinationBot')}
                  </Text>

                  <View
                    style={[
                      styles.listCard,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    {partition.bots.length === 0 ? (
                      <Text style={[styles.emptyRowText, { color: theme.colors.muted }]}>
                        {tMobile(language, 'mobile.workspace.noWritableBotsAvailable')}
                      </Text>
                    ) : (
                      partition.bots.map((bot, idx) => {
                        const target: IncomingShareTargetRef = { kind: 'bot', id: bot.id };
                        const pinned = partition.pinnedKeySet.has(makeShareTargetKey(target));
                        const hasSubtitle = Boolean(bot.workspaceLabel && bot.workspaceLabel !== bot.id);
                        return (
                          <View
                            key={bot.id}
                            style={[
                              styles.rowOuter,
                              idx > 0 && {
                                borderTopWidth: StyleSheet.hairlineWidth,
                                borderTopColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Pressable
                              onPress={() => handleSelectBot(bot.id)}
                              accessibilityRole="button"
                              testID={`incomingShare.bot.${bot.id}`}
                              style={({ pressed }) => [
                                styles.rowMain,
                                pressed && { backgroundColor: theme.colors.selected },
                              ]}
                            >
                              <MobileBotAvatar bot={bot} size={40} cutoutColor={theme.colors.surface} />
                              <View style={styles.rowTextWrap}>
                                <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                                  {bot.name}
                                </Text>
                                {hasSubtitle ? (
                                  <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                                    {bot.workspaceLabel}
                                  </Text>
                                ) : null}
                              </View>
                            </Pressable>

                            <Pressable
                              onPress={() => handleTogglePin(target, bot.name)}
                              hitSlop={8}
                              accessibilityRole="button"
                              accessibilityLabel={
                                pinned
                                  ? tMobile(language, 'mobile.workspace.shareUnpinAction')
                                  : tMobile(language, 'mobile.workspace.sharePinAction')
                              }
                              testID={`incomingShare.pinToggle.bot.${bot.id}`}
                              style={({ pressed }) => [styles.rowPinBtn, pressed && { opacity: 0.6 }]}
                            >
                              <Reicon
                                name="pin"
                                color={pinned ? theme.colors.accent : theme.colors.muted}
                                size={15}
                                boxSize={20}
                                filled={pinned}
                              />
                            </Pressable>

                            <Pressable
                              onPress={() => handleSelectBot(bot.id)}
                              accessibilityElementsHidden
                              importantForAccessibility="no-hide-descendants"
                              style={styles.rowChevronWrap}
                            >
                              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                            </Pressable>
                          </View>
                        );
                      })
                    )}
                  </View>
                </View>
              ) : null}

              {partition.isSearching && partition.projects.length === 0 && partition.bots.length === 0 ? (
                <Text style={[styles.emptySearchText, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.workspace.noMatchingResults')}
                </Text>
              ) : null}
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
          setShowHostSwitcher(false);
          if (empty) router.replace('/pair');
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
  sectionWrap: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    paddingHorizontal: 2,
  },
  listCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  rowOuter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 12,
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowSub: {
    fontSize: 12,
    marginTop: 2,
  },
  rowPinBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 2,
  },
  rowChevronWrap: {
    paddingRight: 12,
    paddingLeft: 2,
    height: 40,
    justifyContent: 'center',
  },
  emptyRowText: {
    fontSize: 13.5,
    padding: 16,
  },
  emptySearchText: {
    fontSize: 13.5,
    textAlign: 'center',
    paddingVertical: 20,
  },
});
