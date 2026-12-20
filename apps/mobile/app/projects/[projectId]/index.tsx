import type { StructuredContextRef } from '@tidehand/composer-kit';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { MobileBotAvatar, MobileGroupAvatar } from '../../../src/components/EntityAvatar';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { mobileToast } from '../../../src/components/toast';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { EmbeddedBotChatView } from '../../../src/features/bots/EmbeddedBotChatView';
import { EmbeddedGroupChatView } from '../../../src/features/groups/EmbeddedGroupChatView';
import { MobileConflictSheet } from '../../../src/features/projects/editor/MobileConflictSheet';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import { applyMobileFrontmatterPatch } from '../../../src/features/projects/MobileProjectFolderTable';
import {
  MobileProjectIdentityBadge,
  MobileSlidingSegmentedControl,
} from '../../../src/features/projects/MobileProjectPrimitives';
import {
  MobileProjectModals,
  type MobileProjectEntryDialogState,
} from '../../../src/features/projects/MobileProjectSheets';
import { cachePinnedProjectFile } from '../../../src/features/projects/offlineCache';
import {
  MobileProjectFileBrowser,
  MobileProjectFileViewer,
  MobileProjectFlowsView,
  MobileProjectTasksView,
} from '../../../src/features/projects/ProjectMobileViews';
import {
  canEditProjectRemotely,
  hostSupportsProjectsV2,
  type MobileProjectBacklinkEntry,
  type MobileProjectChangeSummary,
  type MobileProjectConversationSummary,
  type MobileProjectCrossTopicNudge,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileEntry,
  type MobileProjectFileReadResult,
  type MobileProjectFrontmatterValue,
  type MobileProjectQuickAction,
  type MobileProjectSchedulesSummary,
  type MobileProjectSearchFileHit,
} from '../../../src/features/projects/projectClient';
import { projectDetailStyles as styles } from '../../../src/features/projects/projectDetailStyles';
import {
  getSharedProjectOfflineCache,
  readFencedOfflineProjectFile,
  resolveProjectCacheFence,
  resolveProjectFileReadError,
} from '../../../src/features/projects/projectOfflineCache';
import { useProjectMediaDrop } from '../../../src/features/projects/useProjectMediaDrop';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { tMobile } from '../../../src/i18n';
import { useFlowStore, useHostSessionStore, useRosterStore } from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type PhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
type PadRailTab = 'files' | 'history' | 'flows' | 'tasks';

export default function ProjectDetailScreen() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const router = useRouter();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    getProject,
    updateProject,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    patchProjectFrontmatter,
    updateProjectFrontmatter,
    createProjectEntry,
    uploadProjectFile,
    downloadProjectFile,
    renameProjectEntry,
    moveProjectEntry,
    trashProjectEntry,
    togglePinProjectFile,
    saveProjectAsset,
    searchProject,
    listProjectBacklinks,
    readProjectMemory,
    writeProjectMemory,
    listProjectConversations,
    listProjectSchedules,
    listProjectChanges,
    getProjectChange,
    undoProjectChange,
    reapplyProjectChange,
    approveProjectAutomation,
    evaluateProjectCrossTopicNudge,
    createBotConversation,
    createGroupSession,
    runScheduleNow,
    startFlow,
  } = useRemoteActions();

  const { language, effectiveAcl, hostCapabilities, activeHost, connectionState } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      activeHost: s.activeHost,
      connectionState: s.connectionState,
    })),
  );
  const { bots, groupChats, projects } = useRosterStore(
    useShallow((s) => ({ bots: s.bots, groupChats: s.groupChats, projects: s.projects })),
  );
  const flows = useFlowStore((s) => s.flows);

  const isOnline = connectionState.kind === 'online';
  const supportsV2 = hostSupportsProjectsV2(hostCapabilities);
  const activeHostId = activeHost?.hostId ?? 'default';
  const cacheFence = useMemo(
    () => resolveProjectCacheFence(activeHost?.hostId, effectiveAcl),
    [activeHost?.hostId, effectiveAcl],
  );
  const rosterSummary = useMemo(() => projects.find((p) => p.id === projectId) ?? null, [projectId, projects]);

  const [detail, setDetail] = useState<MobileProjectDetail | null>(() =>
    rosterSummary
      ? {
          project: rosterSummary,
          folderLabel: rosterSummary.folderLabel,
          manifest: rosterSummary.inboxDir ? { schemaVersion: 1, inboxDir: rosterSummary.inboxDir } : undefined,
          automations: [],
          remoteGrantMode: rosterSummary.remoteGrantMode,
        }
      : null,
  );
  const [phoneTab, setPhoneTab] = useState<PhoneTab>('chat');
  const [padRailTab, setPadRailTab] = useState<PadRailTab>('files');
  const [padShowSplitChat, setPadShowSplitChat] = useState(true);
  const [relDir, setRelDir] = useState('');
  const [fileFilter, setFileFilter] = useState<'all' | 'md' | 'pdf' | 'media' | 'sheet'>('all');
  const [fileSort, setFileSort] = useState<'name' | 'recent'>('name');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MobileProjectSearchFileHit[]>([]);
  const [dirData, setDirData] = useState<MobileProjectDirResponse | null>(null);
  const [openedFile, setOpenedFile] = useState<MobileProjectFileReadResult | null>(null);
  const [openedOffline, setOpenedOffline] = useState(false);
  const [backlinks, setBacklinks] = useState<MobileProjectBacklinkEntry[]>([]);
  const [relatedConvs, setRelatedConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [allConvs, setAllConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [schedules, setSchedules] = useState<MobileProjectSchedulesSummary | null>(null);
  const [changes, setChanges] = useState<MobileProjectChangeSummary[]>([]);
  const [activeEntity, setActiveEntity] = useState<{ kind: 'bot' | 'group'; id: string } | null>(() =>
    rosterSummary ? { kind: 'bot', id: rosterSummary.leadBotId } : null,
  );
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsName, setSettingsName] = useState('');
  const [settingsMemory, setSettingsMemory] = useState('');
  const [settingsMemSha, setSettingsMemSha] = useState('');
  const [entryMenuTarget, setEntryMenuTarget] = useState<MobileProjectFileEntry | null>(null);
  const [entryDialog, setEntryDialog] = useState<MobileProjectEntryDialogState>(null);
  const [captureSheet, setCaptureSheet] = useState<{ title: string; targetDir: string; text: string } | null>(null);
  const [focusDismissedFor, setFocusDismissedFor] = useState<string | undefined>();
  const [nudge, setNudge] = useState<MobileProjectCrossTopicNudge | null>(null);
  const [nudgeDismissedFor, setNudgeDismissedFor] = useState<string | undefined>();
  const [rolledOverHint, setRolledOverHint] = useState<{ sessionId: string; fromSessionId: string } | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [loading, setLoading] = useState(() => !rosterSummary);
  const draftSetterRef = useRef<((value: string) => void) | null>(null);

  // Use wide split layout for standard 1024pt iPad landscape (detailPaneWidth ~956pt after 68pt rail).
  const useWideSplit = adaptive.width >= 900;

  const refreshMetadata = useCallback(async () => {
    if (!projectId) return;
    const cache = getSharedProjectOfflineCache();
    if (cache && cacheFence) {
      const cachedDetail = await cache.readDetail(cacheFence, projectId).catch(() => null);
      if (cachedDetail) {
        setDetail((prev) => prev ?? cachedDetail);
        setActiveEntity((prev) => prev ?? { kind: 'bot', id: cachedDetail.project.leadBotId });
        setLoading(false);
      }
    }
    if (!isOnline) {
      setLoading(false);
      return;
    }
    try {
      const [det, convs, sched, chgs] = await Promise.all([
        getProject(projectId),
        listProjectConversations({ projectId, limit: 40 }),
        listProjectSchedules(projectId),
        listProjectChanges(projectId, 20).catch(() => [] as MobileProjectChangeSummary[]),
      ]);
      setDetail(det);
      setAllConvs(convs);
      setSchedules(sched);
      setChanges(chgs);
      setActiveEntity((prev) => prev ?? { kind: 'bot', id: det.project.leadBotId });
      if (cache && cacheFence) {
        void cache.saveDetail(cacheFence, projectId, det).catch(() => {});
      }
    } catch {
      // Keep cached/existing state on transient offline error.
    } finally {
      setLoading(false);
    }
  }, [cacheFence, getProject, isOnline, listProjectChanges, listProjectConversations, listProjectSchedules, projectId]);

  const refreshDir = useCallback(async () => {
    if (!projectId) return;
    const isDefaultQuery = fileFilter === 'all' && fileSort === 'name';
    const cache = getSharedProjectOfflineCache();
    if (isDefaultQuery && cache && cacheFence) {
      const cachedDir = await cache.readDir(cacheFence, projectId, relDir).catch(() => null);
      if (cachedDir) setDirData(cachedDir);
    }
    if (!isOnline) return;
    try {
      const dir = await listProjectDir({
        projectId,
        relDir,
        filter: fileFilter,
        sort: fileSort,
        includeFrontmatter: true,
      });
      setDirData(dir);
      if (isDefaultQuery && cache && cacheFence) {
        void cache.saveDir(cacheFence, projectId, relDir, dir).catch(() => {});
      }
    } catch {
      // Keep cached/existing directory listing on transient error.
    }
  }, [cacheFence, fileFilter, fileSort, isOnline, listProjectDir, projectId, relDir]);

  useEffect(() => {
    if (!projectId || !supportsV2 || !isOnline || !searchQuery.trim()) {
      setSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchProject({ projectId, query: searchQuery.trim(), limit: 25 })
        .then((res) => {
          if (!cancelled) setSearchHits(res.files ?? []);
        })
        .catch(() => {
          if (!cancelled) setSearchHits([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOnline, projectId, searchProject, searchQuery, supportsV2]);

  useEffect(() => {
    void refreshMetadata();
  }, [refreshMetadata]);

  useEffect(() => {
    void refreshDir();
  }, [refreshDir]);

  const effectiveSessionId = useMemo(
    () => activeSessionId ?? allConvs.find((c) => c.entityId === activeEntity?.id)?.sessionId,
    [activeEntity?.id, activeSessionId, allConvs],
  );

  const currentConvMeta = useMemo(
    () => allConvs.find((c) => c.sessionId === effectiveSessionId),
    [allConvs, effectiveSessionId],
  );

  // Evaluate cross-directory topic-shift nudge whenever opened file or conversation changes.
  useEffect(() => {
    if (!openedFile || !currentConvMeta) {
      setNudge(null);
      return;
    }
    let cancelled = false;
    void evaluateProjectCrossTopicNudge({
      sessionReferencedRelPaths: currentConvMeta.referencedRelPaths,
      turnCount: Math.floor(currentConvMeta.messageCount / 2),
      openedFileRelPath: openedFile.relPath,
    })
      .then((res) => {
        if (!cancelled) setNudge(res.shouldNudge ? res : null);
      })
      .catch(() => {
        if (!cancelled) setNudge(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentConvMeta, evaluateProjectCrossTopicNudge, openedFile]);

  const openFileRelPath = useCallback(
    async (relPath: string, createNotesIfMissing = false) => {
      if (!projectId) return;
      const cache = getSharedProjectOfflineCache();
      if (!isOnline) {
        const cachedFile = createNotesIfMissing
          ? null
          : await readFencedOfflineProjectFile({ cache, fence: cacheFence, projectId, relPath });
        if (cachedFile) {
          setOpenedFile(cachedFile);
          setOpenedOffline(true);
          setRelatedConvs([]);
          setBacklinks([]);
        } else {
          mobileToast.info(tMobile(language, 'mobile.projects.offlineUnavailable'));
        }
        return;
      }
      try {
        if (createNotesIfMissing) {
          const base =
            relPath
              .split('/')
              .pop()
              ?.replace(/\.notes\.md$/i, '') ?? 'Notes';
          await writeProjectFile({ projectId, relPath, content: `# ${base}\n\n- [p.1] `, expectedSha256: '' });
          await refreshDir();
        }
        const [f, rel, bl] = await Promise.all([
          readProjectFile(projectId, relPath),
          listProjectConversations({ projectId, relPath }),
          supportsV2
            ? listProjectBacklinks(projectId, relPath).catch(() => [] as MobileProjectBacklinkEntry[])
            : Promise.resolve([] as MobileProjectBacklinkEntry[]),
        ]);
        setOpenedFile(f);
        setOpenedOffline(false);
        setRelatedConvs(rel);
        setBacklinks(bl);
        if (cache && cacheFence) {
          void cache.saveFile(cacheFence, projectId, f).catch(() => {});
          if (detail?.manifest?.pinnedFiles?.includes(relPath)) cachePinnedProjectFile(cacheFence.hostId, projectId, f);
        }
      } catch (err) {
        const outcome = await resolveProjectFileReadError({
          err,
          allowCacheFallback: !createNotesIfMissing,
          cache,
          fence: cacheFence,
          hostId: activeHostId,
          projectId,
          relPath,
        });
        if (outcome.action === 'fallback') {
          setOpenedFile(outcome.file);
          setOpenedOffline(true);
          setRelatedConvs([]);
          setBacklinks([]);
          return;
        }
        if (outcome.action === 'clear_and_alert') {
          setOpenedFile(null);
          setOpenedOffline(false);
          setRelatedConvs([]);
          setBacklinks([]);
        }
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [
      activeHostId,
      cacheFence,
      detail?.manifest?.pinnedFiles,
      isOnline,
      language,
      listProjectBacklinks,
      listProjectConversations,
      projectId,
      readProjectFile,
      refreshDir,
      supportsV2,
      writeProjectFile,
    ],
  );

  const handleViewerPatchFrontmatter = useCallback(
    async (patch: Record<string, MobileProjectFrontmatterValue | null>) => {
      if (!projectId || !openedFile) return;
      try {
        if (supportsV2) {
          await updateProjectFrontmatter({
            projectId,
            relPath: openedFile.relPath,
            patch,
            expectedSha256: openedFile.sha256,
          });
        } else {
          await patchProjectFrontmatter({
            projectId,
            relPath: openedFile.relPath,
            patch,
            expectedSha256: openedFile.sha256,
          });
        }
        const reloaded = await readProjectFile(projectId, openedFile.relPath);
        setOpenedFile(reloaded);
        const cache = getSharedProjectOfflineCache();
        if (cache && cacheFence) {
          void cache.saveFile(cacheFence, projectId, reloaded).catch(() => {});
        }
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [
      cacheFence,
      language,
      openedFile,
      patchProjectFrontmatter,
      projectId,
      readProjectFile,
      supportsV2,
      updateProjectFrontmatter,
    ],
  );

  const handleTablePatchFrontmatter = useCallback(
    (entry: MobileProjectFileEntry, key: string, value: MobileProjectFrontmatterValue | null) =>
      applyMobileFrontmatterPatch({
        projectId,
        entry,
        key,
        value,
        language,
        patchProjectFrontmatter,
        refreshDir,
      }),
    [language, patchProjectFrontmatter, projectId, refreshDir],
  );

  const openSettingsSheet = useCallback(async () => {
    if (!projectId || !detail) return;
    setSettingsName(detail.project.name);
    setSettingsOpen(true);
    if (!isOnline) return;
    try {
      const mem = await readProjectMemory(projectId);
      setSettingsMemory(mem.content ?? '');
      setSettingsMemSha(mem.sha256 ?? '');
    } catch {
      setSettingsMemory('');
      setSettingsMemSha('');
    }
  }, [detail, isOnline, projectId, readProjectMemory]);

  const submitEntryDialog = useCallback(async () => {
    if (!projectId || !entryDialog) return;
    const val = entryDialog.value.trim();
    if (entryDialog.mode !== 'move' && !val) return;
    const cur = entryDialog;
    setEntryDialog(null);
    try {
      if (cur.mode === 'create') {
        await createProjectEntry({ projectId, parentRelDir: relDir, name: val, kind: cur.kind });
      } else if (cur.mode === 'rename') {
        await renameProjectEntry({ projectId, relPath: cur.entry.relPath, newName: val });
      } else {
        await moveProjectEntry({ projectId, relPath: cur.entry.relPath, targetParentRelDir: val });
      }
      await refreshDir();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [createProjectEntry, entryDialog, language, moveProjectEntry, projectId, refreshDir, relDir, renameProjectEntry]);

  const handleSelectFile = useCallback(
    (entry: MobileProjectFileEntry) => {
      void openFileRelPath(entry.relPath, false);
    },
    [openFileRelPath],
  );

  const {
    pdfJump,
    handleDownloadProjectPdf,
    handleReadCompanionNotes,
    handleSaveCompanionNotes,
    handleOpenPdfCitation,
  } = useProjectPdfCitations({
    projectId,
    hostId: activeHostId,
    cacheFence,
    language,
    openedFile,
    useWideSplit,
    onSwitchToFilesTab: () => setPhoneTab('files'),
    openFileRelPath,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    downloadProjectFile,
    refreshDir,
  });

  const fileEditing = useMobileProjectFileEditing({
    hostId: activeHostId,
    projectId,
    detail,
    openedFile,
    setOpenedFile,
    setSavingFile,
    supportsV2,
    language,
    cacheFence,
    writeProjectFile,
    readProjectFile,
    downloadProjectFile,
    createProjectEntry,
    saveProjectAsset,
    refreshDir,
    openFileRelPath,
  });

  const boundMembers = useMemo(() => {
    if (!detail) return [] as Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
    const botIds = new Set([detail.project.leadBotId, ...(detail.project.memberBotIds ?? [])]);
    const list: Array<{ kind: 'bot' | 'group'; id: string; name: string }> = [];
    for (const bot of bots) {
      if (botIds.has(bot.id)) list.push({ kind: 'bot', id: bot.id, name: bot.name });
    }
    for (const gc of groupChats) {
      if (detail.project.groupChatIds?.includes(gc.id)) list.push({ kind: 'group', id: gc.id, name: gc.name });
    }
    return list;
  }, [bots, detail, groupChats]);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeBot = activeEntity?.kind === 'bot' ? botsById.get(activeEntity.id) : undefined;
  const activeGroup = activeEntity?.kind === 'group' ? groupChats.find((g) => g.id === activeEntity.id) : undefined;
  const activeGroupMembers = useMemo(
    () =>
      (activeGroup?.memberBotIds ?? [])
        .map((id) => botsById.get(id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [activeGroup?.memberBotIds, botsById],
  );

  const activeName =
    boundMembers.find((m) => m.kind === activeEntity?.kind && m.id === activeEntity?.id)?.name ??
    detail?.project.name ??
    '';

  const activeFocusRelPath = openedFile && focusDismissedFor !== openedFile.relPath ? openedFile.relPath : undefined;

  const extraContextRefs = useMemo<StructuredContextRef[]>(
    () =>
      activeFocusRelPath
        ? [{ kind: 'file', id: activeFocusRelPath, label: activeFocusRelPath.split('/').pop() ?? activeFocusRelPath }]
        : [],
    [activeFocusRelPath],
  );

  const rolloverFromSessionId = useMemo(() => {
    if (!effectiveSessionId) return undefined;
    if (rolledOverHint && rolledOverHint.sessionId === effectiveSessionId) return rolledOverHint.fromSessionId;
    return currentConvMeta?.rolloverFromSessionId;
  }, [currentConvMeta?.rolloverFromSessionId, effectiveSessionId, rolledOverHint]);

  const showRolloverNotice = Boolean(rolloverFromSessionId || currentConvMeta?.hasHandoffSummary);

  const handleCreateFreshSession = useCallback(async () => {
    if (!activeEntity) return;
    try {
      if (activeEntity.kind === 'bot') {
        const created = await createBotConversation(activeEntity.id);
        if (created?.id) setActiveSessionId(created.id);
      } else {
        const created = await createGroupSession(activeEntity.id);
        if (created?.id) setActiveSessionId(created.id);
      }
      void refreshMetadata();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [activeEntity, createBotConversation, createGroupSession, language, refreshMetadata]);

  const handleSessionResolved = useCallback(
    (
      sessionId: string,
      meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
    ) => {
      if (meta?.rolledOverFromSessionId) {
        setRolledOverHint({ sessionId, fromSessionId: meta.rolledOverFromSessionId });
      }
      setActiveSessionId(sessionId);
      void refreshMetadata();
    },
    [refreshMetadata],
  );

  const handleQuickAction = useCallback(
    (qa: MobileProjectQuickAction) => {
      if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
        draftSetterRef.current?.(qa.promptTemplate);
        return;
      }
      if (qa.kind === 'capture_modal') {
        setCaptureSheet({
          title: qa.label,
          targetDir: qa.targetDir ?? detail?.manifest?.inboxDir ?? '',
          text: '',
        });
        return;
      }
      if (qa.kind === 'run_automation') {
        if (useWideSplit) setPadRailTab('tasks');
        else setPhoneTab('tasks');
      }
    },
    [detail?.manifest?.inboxDir, useWideSplit],
  );

  const submitCapture = useCallback(async () => {
    if (!projectId || !captureSheet) return;
    const text = captureSheet.text.trim();
    if (!text) return;
    setCaptureSheet(null);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    try {
      await createProjectEntry({
        projectId,
        parentRelDir: captureSheet.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: `# Capture ${stamp}\n\n${text}\n`,
      });
      await refreshDir();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [captureSheet, createProjectEntry, language, projectId, refreshDir]);

  const handleApproveAutomation = useCallback(
    async (key: string, sha256: string) => {
      if (!projectId) return;
      try {
        await approveProjectAutomation({ projectId, key, sha256 });
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [approveProjectAutomation, language, projectId, refreshMetadata],
  );

  const handleRunScheduleNow = useCallback(
    async (scheduleId: string, expectedVersion?: number) => {
      try {
        await runScheduleNow(scheduleId, expectedVersion);
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [language, refreshMetadata, runScheduleNow],
  );

  const canEdit = isOnline && canEditProjectRemotely(effectiveAcl, detail?.remoteGrantMode);
  const actions = (detail?.manifest?.actions ?? []).filter((qa) => canEdit || qa.kind !== 'capture_modal');
  const pendingConsentCount = (schedules?.pendingConsents?.length ?? 0) || (detail?.project.pendingConsentCount ?? 0);

  const { uploadingProgress, handleAddProjectFiles } = useProjectMediaDrop({
    projectId,
    projectName: detail?.project.name,
    targetRelDir: relDir || detail?.manifest?.inboxDir || '',
    canEdit,
    language,
    uploadProjectFile,
    onUploaded: refreshDir,
  });

  const phoneTabOptions = useMemo(
    () => [
      { value: 'chat' as const, label: tMobile(language, 'mobile.projects.tabChat') },
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.tabFiles') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
    [language, pendingConsentCount],
  );

  const padRailOptions = useMemo(
    () => [
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.railFiles') },
      { value: 'history' as const, label: tMobile(language, 'mobile.projects.railConversations') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
    [language, pendingConsentCount],
  );

  const hasNudge = Boolean(nudge?.shouldNudge && nudgeDismissedFor !== nudge.newFileRelPath);

  const quickActionsSlot =
    actions.length > 0 ? (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipsRow}>
        {actions.map((qa) => (
          <Pressable
            key={qa.id}
            onPress={() => handleQuickAction(qa)}
            style={[styles.chipBtn, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
          >
            <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>{qa.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
    ) : null;

  const composerCollarSlot =
    activeFocusRelPath || hasNudge ? (
      <View
        style={[styles.collarCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.fieldBorder }]}
      >
        {activeFocusRelPath ? (
          <View style={styles.collarRow}>
            <Reicon name="fileText" color={theme.colors.muted} size={13} boxSize={16} />
            <Text style={[styles.focusLabel, { color: theme.colors.muted }]} numberOfLines={1}>
              {tMobile(language, 'mobile.projects.readingFocus')}: {activeFocusRelPath}
            </Text>
            <Pressable hitSlop={8} onPress={() => setFocusDismissedFor(activeFocusRelPath)}>
              <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
            </Pressable>
          </View>
        ) : null}
        {hasNudge && nudge ? (
          <View style={styles.nudgeRow}>
            <Text style={[styles.focusLabel, { color: theme.colors.textSecondary }]} numberOfLines={1}>
              {tMobile(language, 'mobile.projects.nudgePrefix', { dir: nudge.currentFocusDir ?? '' })}
            </Text>
            <View style={styles.nudgeActions}>
              <Pressable
                onPress={() => {
                  setNudgeDismissedFor(nudge.newFileRelPath);
                  void handleCreateFreshSession();
                }}
                style={[styles.nudgeBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                <Text style={[styles.nudgeBtnText, { color: theme.colors.text }]} numberOfLines={1}>
                  {tMobile(language, 'mobile.projects.nudgeNewChat', { dir: nudge.newTargetDir ?? '' })}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setNudgeDismissedFor(nudge.newFileRelPath)}
                style={[styles.nudgeBtn, { borderColor: theme.colors.border }]}
              >
                <Text style={[styles.nudgeBtnText, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.projects.nudgeStay')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
    ) : null;

  const rolloverNoticeSlot = showRolloverNotice ? (
    <View style={[styles.rolloverRail, { borderLeftColor: theme.colors.fieldBorder }]}>
      <Text style={[styles.rolloverText, { color: theme.colors.muted }]}>
        {tMobile(language, 'mobile.projects.rolloverShort')}
      </Text>
      {rolloverFromSessionId ? (
        <Pressable hitSlop={6} onPress={() => setActiveSessionId(rolloverFromSessionId)} style={styles.rolloverLink}>
          <Text style={[styles.rolloverLinkText, { color: theme.colors.textSecondary }]}>
            · {tMobile(language, 'mobile.projects.rolloverViewPrev')}
          </Text>
          <Reicon name="chevronRight" color={theme.colors.textSecondary} size={12} boxSize={14} />
        </Pressable>
      ) : null}
    </View>
  ) : null;

  const renderChatPane = () => {
    if (!activeEntity) {
      return (
        <View style={styles.centerWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      );
    }
    if (activeEntity.kind === 'group') {
      return (
        <EmbeddedGroupChatView
          key={`group:${activeEntity.id}`}
          groupId={activeEntity.id}
          sessionId={effectiveSessionId}
          embedded
          projectId={projectId}
          extraContextRefs={extraContextRefs}
          composerCollarSlot={composerCollarSlot}
          quickActionsSlot={quickActionsSlot}
          rolloverNoticeSlot={rolloverNoticeSlot}
          onSessionResolved={handleSessionResolved}
          onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
          onRegisterDraftSetter={(setter) => {
            draftSetterRef.current = setter;
          }}
        />
      );
    }
    return (
      <EmbeddedBotChatView
        key={`bot:${activeEntity.id}`}
        botId={activeEntity.id}
        sessionId={effectiveSessionId}
        embedded
        projectId={projectId}
        extraContextRefs={extraContextRefs}
        composerCollarSlot={composerCollarSlot}
        quickActionsSlot={quickActionsSlot}
        rolloverNoticeSlot={rolloverNoticeSlot}
        onSessionResolved={handleSessionResolved}
        onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
        onRegisterDraftSetter={(setter) => {
          draftSetterRef.current = setter;
        }}
      />
    );
  };

  const renderFileBrowser = (selectedPath?: string) => (
    <MobileProjectFileBrowser
      theme={theme}
      language={language}
      relDir={relDir}
      dirData={dirData}
      selectedRelPath={selectedPath}
      filter={fileFilter}
      sort={fileSort}
      searchQuery={searchQuery}
      searchHits={searchHits}
      supportsSearch={supportsV2}
      canEdit={canEdit}
      canAddFiles={canEdit}
      isOwner={Boolean(effectiveAcl?.isOwner)}
      uploadingProgress={uploadingProgress}
      onFilterChange={setFileFilter}
      onSortToggle={() => setFileSort((s) => (s === 'name' ? 'recent' : 'name'))}
      onSearchChange={setSearchQuery}
      onOpenCreate={() => setEntryDialog({ mode: 'create', kind: 'md', value: 'note.md' })}
      onAddFiles={(src) => void handleAddProjectFiles(src)}
      onPatchFrontmatter={handleTablePatchFrontmatter}
      onNavigateDir={setRelDir}
      onSelectFile={(entry) => fileEditing.confirmLeaveIfDirty(() => void handleSelectFile(entry))}
      onOpenSearchHit={(rel) => fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(rel, false))}
      onEntryMenu={setEntryMenuTarget}
    />
  );

  const renderFileViewer = (wide: boolean) =>
    openedFile ? (
      <MobileProjectFileViewer
        key={openedFile.relPath}
        theme={theme}
        language={language}
        hostId={activeHostId}
        projectId={projectId}
        file={openedFile}
        schemaFields={fileEditing.activeFileSchemaFields}
        backlinks={backlinks}
        offlineCached={openedOffline}
        relatedConversations={relatedConvs}
        canEdit={canEdit}
        canInsertImage={canEdit && supportsV2}
        uploadingImage={fileEditing.uploadingEditorImage}
        isOwner={Boolean(effectiveAcl?.isOwner)}
        isWide={wide}
        saving={savingFile}
        resetEditSeq={fileEditing.resetEditSeq}
        targetPage={pdfJump?.page}
        targetPageSeq={pdfJump?.seq}
        splitToggleLabel={
          wide
            ? tMobile(language, padShowSplitChat ? 'mobile.projects.hideSplitChat' : 'mobile.projects.showSplitChat')
            : undefined
        }
        onToggleSplit={wide ? () => setPadShowSplitChat((v) => !v) : undefined}
        onBack={() => setOpenedFile(null)}
        onSaveContent={(content) => fileEditing.handleSaveFile(content)}
        onPatchFrontmatter={handleViewerPatchFrontmatter}
        onPickInsertImage={fileEditing.handlePickInsertMarkdownImage}
        onResolveLocalImage={fileEditing.handleResolveLocalImage}
        onOpenDraftConflict={fileEditing.handleOpenDraftConflict}
        onDirtyChange={fileEditing.setEditorDirty}
        onToggleTaskCheckbox={fileEditing.handleToggleReadCheckbox}
        onOpenLinkedFile={(rel) => fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(rel, false))}
        onOpenCompanionNotes={(rel, exists) =>
          fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(rel, !exists))
        }
        onDownloadProjectPdf={handleDownloadProjectPdf}
        onReadCompanionNotes={handleReadCompanionNotes}
        onSaveCompanionNotes={handleSaveCompanionNotes}
        onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
        onSelectConversation={(conv) => {
          setActiveEntity({ kind: conv.kind, id: conv.entityId });
          setActiveSessionId(conv.sessionId);
          if (wide) setPadShowSplitChat(true);
          else setPhoneTab('chat');
        }}
      />
    ) : null;

  const renderTasksView = () => (
    <MobileProjectTasksView
      theme={theme}
      language={language}
      summary={schedules}
      changes={changes}
      isOwner={Boolean(effectiveAcl?.isOwner)}
      canEdit={canEdit}
      onApprove={handleApproveAutomation}
      onRunNow={handleRunScheduleNow}
      onLoadChangeDetail={(changeSetId) => getProjectChange(projectId!, changeSetId)}
      onUndoChangeSet={async (changeSetId) => {
        await undoProjectChange(projectId!, changeSetId);
        mobileToast.success(tMobile(language, 'mobile.projects.changeUndoneToast'));
        await refreshMetadata();
        await refreshDir();
      }}
      onReapplyChangeSet={async (changeSetId) => {
        await reapplyProjectChange(projectId!, changeSetId);
        mobileToast.success(tMobile(language, 'mobile.projects.changeReappliedToast'));
        await refreshMetadata();
        await refreshDir();
      }}
    />
  );

  const projectFlows = useMemo(
    () => flows.filter((f) => detail?.project.flowIds?.includes(f.id)),
    [detail?.project.flowIds, flows],
  );

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => fileEditing.confirmLeaveIfDirty(() => router.back())}
          hitSlop={8}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="back" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>

        {detail ? (
          <MobileProjectIdentityBadge
            theme={theme}
            projectId={detail.project.id}
            icon={detail.project.icon}
            color={detail.project.color}
            templateId={detail.project.templateId}
            pending={pendingConsentCount > 0}
            size="sm"
          />
        ) : null}

        <View style={styles.headerTitleBox}>
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {detail?.project.name ?? tMobile(language, 'mobile.projects.title')}
          </Text>
          {detail?.folderLabel && detail.folderLabel !== detail.project.name ? (
            <Text style={[styles.subTitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {detail.folderLabel}
            </Text>
          ) : null}
        </View>

        <Pressable
          onPress={() => void handleCreateFreshSession()}
          hitSlop={8}
          accessibilityLabel={tMobile(language, 'mobile.projects.newChat')}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="plus" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>

        <Pressable
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            setSwitcherOpen(true);
          }}
          style={[styles.memberPill, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        >
          {activeBot ? (
            <MobileBotAvatar bot={activeBot} size={18} />
          ) : activeGroup && activeGroupMembers.length > 0 ? (
            <MobileGroupAvatar
              members={activeGroupMembers}
              fallbackId={activeGroup.id}
              fallbackName={activeGroup.name}
              size={18}
            />
          ) : null}
          <Text style={[styles.memberPillText, { color: theme.colors.text }]} numberOfLines={1}>
            {activeName || 'BOT'}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
        </Pressable>

        <Pressable
          onPress={() => void openSettingsSheet()}
          hitSlop={8}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="moreHorizontal" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>
      </View>

      {!isOnline ? (
        <View style={[styles.offlineBanner, { borderBottomColor: theme.colors.border }]}>
          <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
            <Text style={[styles.offlineText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.offlineReadOnlyBanner')}
            </Text>
          </View>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.centerWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : useWideSplit ? (
        <View style={styles.padBody}>
          <View
            style={[styles.padRail, { backgroundColor: theme.colors.surface, borderRightColor: theme.colors.border }]}
          >
            <View style={styles.padSegMargin}>
              <MobileSlidingSegmentedControl
                theme={theme}
                options={padRailOptions}
                value={padRailTab}
                onChange={setPadRailTab}
              />
            </View>
            {padRailTab === 'files' ? (
              renderFileBrowser(openedFile?.relPath)
            ) : padRailTab === 'history' ? (
              <ScrollView contentContainerStyle={styles.historyList}>
                {allConvs.map((conv) => (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => {
                      setActiveEntity({ kind: conv.kind, id: conv.entityId });
                      setActiveSessionId(conv.sessionId);
                    }}
                    style={[
                      styles.historyRow,
                      {
                        backgroundColor:
                          effectiveSessionId === conv.sessionId ? theme.colors.selected : theme.colors.surfaceL2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.historyTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      {conv.title}
                    </Text>
                    <Text style={[styles.subTitle, { color: theme.colors.muted }]}>{conv.entityName}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : padRailTab === 'flows' ? (
              <MobileProjectFlowsView
                theme={theme}
                language={language}
                flows={projectFlows}
                onRunFlow={async (fid) => {
                  await startFlow(fid, {});
                }}
              />
            ) : (
              renderTasksView()
            )}
          </View>

          <View style={styles.padStage}>
            {openedFile ? (
              <View style={[styles.padDocPane, { borderRightColor: theme.colors.border }]}>
                {renderFileViewer(true)}
              </View>
            ) : null}
            {!openedFile || padShowSplitChat ? (
              <View style={openedFile ? styles.padChatSplit : styles.padChatFull}>{renderChatPane()}</View>
            ) : null}
          </View>
        </View>
      ) : (
        <View style={styles.root}>
          <View style={[styles.phoneSegBar, { borderBottomColor: theme.colors.border }]}>
            <MobileSlidingSegmentedControl
              theme={theme}
              options={phoneTabOptions}
              value={phoneTab}
              onChange={(nextTab) => fileEditing.confirmLeaveIfDirty(() => setPhoneTab(nextTab))}
            />
          </View>

          {phoneTab === 'chat' ? renderChatPane() : null}
          {phoneTab === 'files' ? (openedFile ? renderFileViewer(false) : renderFileBrowser()) : null}
          {phoneTab === 'flows' ? (
            <MobileProjectFlowsView
              theme={theme}
              language={language}
              flows={projectFlows}
              onRunFlow={async (fid) => {
                await startFlow(fid, {});
              }}
            />
          ) : null}
          {phoneTab === 'tasks' ? renderTasksView() : null}
        </View>
      )}

      <MobileProjectModals
        theme={theme}
        language={language}
        isOwner={Boolean(effectiveAcl?.isOwner) && isOnline}
        supportsV2={supportsV2}
        switcherOpen={switcherOpen}
        onCloseSwitcher={() => setSwitcherOpen(false)}
        boundMembers={boundMembers}
        activeEntity={activeEntity}
        onSelectMember={(member) => {
          setActiveEntity({ kind: member.kind, id: member.id });
          setActiveSessionId(undefined);
          setSwitcherOpen(false);
        }}
        captureSheet={captureSheet}
        onChangeCaptureText={(text) => setCaptureSheet((cur) => (cur ? { ...cur, text } : null))}
        onCloseCapture={() => setCaptureSheet(null)}
        onSubmitCapture={() => void submitCapture()}
        entryMenuTarget={entryMenuTarget}
        onCloseEntryMenu={() => setEntryMenuTarget(null)}
        onPinToggle={(target) => {
          if (projectId) void togglePinProjectFile({ projectId, relPath: target.relPath }).then(() => refreshDir());
        }}
        onStartRename={(target) => setEntryDialog({ mode: 'rename', entry: target, value: target.name })}
        onStartMove={(target) => {
          const parent = target.relPath.includes('/') ? target.relPath.slice(0, target.relPath.lastIndexOf('/')) : '';
          setEntryDialog({ mode: 'move', entry: target, value: parent });
        }}
        onDeleteEntry={(target) => {
          if (!projectId) return;
          void trashProjectEntry({ projectId, relPath: target.relPath }).then(() => {
            if (openedFile?.relPath === target.relPath) setOpenedFile(null);
            return refreshDir();
          });
        }}
        entryDialog={entryDialog}
        onChangeEntryDialog={setEntryDialog}
        onSubmitEntryDialog={() => void submitEntryDialog()}
        settingsOpen={settingsOpen}
        onCloseSettings={() => setSettingsOpen(false)}
        settingsName={settingsName}
        onChangeSettingsName={setSettingsName}
        settingsMemory={settingsMemory}
        onChangeSettingsMemory={setSettingsMemory}
        onSaveSettings={() => {
          if (!projectId || !detail) return;
          void (async () => {
            try {
              if (settingsName.trim() && settingsName.trim() !== detail.project.name) {
                await updateProject({
                  projectId,
                  expectedVersion: detail.project.version,
                  name: settingsName.trim(),
                });
              }
              await writeProjectMemory({
                projectId,
                content: settingsMemory,
                expectedSha256: settingsMemSha || undefined,
              });
              setSettingsOpen(false);
              await refreshMetadata();
            } catch (err) {
              Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
            }
          })();
        }}
      />

      <MobileConflictSheet theme={theme} language={language} busy={savingFile} {...fileEditing.conflictSheetProps} />
    </SafeAreaView>
  );
}
