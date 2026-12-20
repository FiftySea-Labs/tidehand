import { resolveProjectRelativeHref, type StructuredContextRef } from '@tidehand/composer-kit';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { FlowRunInputSheet } from '../../../src/components/FlowRunInputSheet';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { ScheduleEditorModal } from '../../../src/components/ScheduleEditorModal';
import { mobileToast } from '../../../src/components/toast';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { EmbeddedBotChatView } from '../../../src/features/bots/EmbeddedBotChatView';
import type { MobileFlowSummary } from '../../../src/features/flows/flowStore';
import { EmbeddedGroupChatView } from '../../../src/features/groups/EmbeddedGroupChatView';
import { MobileConflictSheet } from '../../../src/features/projects/editor/MobileConflictSheet';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import { MobileProjectConversationsSheet } from '../../../src/features/projects/MobileProjectConversationsSheet';
import { MobileProjectDirectoryPickerSheet } from '../../../src/features/projects/MobileProjectDirectoryPickerSheet';
import {
  MobileProjectComposerCollar,
  MobileProjectDetailHeader,
  MobileProjectRolloverNotice,
} from '../../../src/features/projects/MobileProjectDetailHeader';
import { applyMobileFrontmatterPatch } from '../../../src/features/projects/MobileProjectFolderTable';
import {
  MobileProjectStudioLanding,
  MobileSlidingSegmentedControl,
} from '../../../src/features/projects/MobileProjectPrimitives';
import { hasActiveModalKeyScope } from '../../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
import { MobileProjectSharingPanel } from '../../../src/features/projects/MobileProjectSharingSheet';
import { hostSupportsProjectsV3 } from '../../../src/features/projects/projectV3Client';
import { MobileProjectSettingsSheet } from '../../../src/features/projects/MobileProjectSettingsSheet';
import {
  filterProjectQuickActionsByAcl,
  resolveMobileProjectPermissions,
  resolvePadProjectGeometry,
} from '../../../src/features/projects/projectLayoutAndAcl';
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
import { persistFencedProjectMediaBytes } from '../../../src/features/projects/projectMediaClient';
import {
  matchProjectWikiCandidate,
  normalizeProjectWikiTarget,
} from '../../../src/features/projects/projectMarkdownHelpers';
import { resolveProjectQuickActionDispatch } from '../../../src/features/projects/useProjectQuickActions';
import { useProjectLiveWatch } from '../../../src/features/projects/useProjectLiveWatch';
import { useProjectMediaDrop } from '../../../src/features/projects/useProjectMediaDrop';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { tMobile } from '../../../src/i18n';
import {
  makeProjectFsEventKey,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type PhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
type PadRailTab = 'files' | 'history' | 'flows' | 'tasks';

export default function ProjectDetailScreen() {
  const { projectId, file: initialFileParam } = useLocalSearchParams<{ projectId: string; file?: string }>();
  const router = useRouter();
  const isFocused = useIsFocused();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    getProject,
    updateProject,
    archiveProject,
    deleteProject,
    linkProjectEntity,
    unlinkProjectEntity,
    listProjectMemoryFiles,
    deleteProjectMemoryFile,
    listProjectMemoryProposals,
    applyProjectMemoryProposal,
    rejectProjectMemoryProposal,
    exportProjectConfigBundle,
    importProjectConfigBundle,
    rebuildProjectIndex,
    getProjectPropertiesSummary,
    listProjectSharing,
    updateProjectSharing,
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
    revertProjectChangeHunk,
    getProjectFileThumb,
    analyzeProjectImage,
    transcribeProjectAudio,
    previewProjectFile,
    getProjectPdfInfo,
    runProjectAiInlineEdit,
    cancelProjectAiInlineEdit,
    approveProjectAutomation,
    evaluateProjectCrossTopicNudge,
    startProjectWatch,
    createBotConversation,
    createGroupSession,
    listBotConversations,
    uploadAttachment,
    runScheduleNow,
    toggleSchedule,
    previewSchedule,
    saveSchedule,
    startFlow,
  } = useRemoteActions();

  const { language, effectiveAcl, hostCapabilities, activeHost, connectionState, hostOnlineEpoch } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        activeHost: s.activeHost,
        connectionState: s.connectionState,
        hostOnlineEpoch: s.hostOnlineEpoch,
      })),
    );
  const activeHostId = activeHost?.hostId ?? 'default';
  const fsEventKey = projectId ? makeProjectFsEventKey(activeHostId, projectId) : '';
  const { bots, groupChats, projects, projectFsEvent } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      groupChats: s.groupChats,
      projects: s.projects,
      projectFsEvent: fsEventKey ? s.projectFsEventsByKey[fsEventKey] : undefined,
    })),
  );
  const { flows, schedules: globalSchedules } = useFlowStore(
    useShallow((s) => ({ flows: s.flows, schedules: s.schedules })),
  );
  const isOnline = connectionState.kind === 'online';
  const supportsV2 = hostSupportsProjectsV2(hostCapabilities);
  const supportsV3 = hostSupportsProjectsV3(hostCapabilities);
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
  const padGeo = resolvePadProjectGeometry(adaptive.width);
  const { useWideSplit, padRailWidth, padChatWidth } = padGeo;
  const [phoneTab, setPhoneTab] = useState<PhoneTab>('chat');
  const [padRailTab, setPadRailTab] = useState<PadRailTab>('files');
  const [padShowSplitChat, setPadShowSplitChat] = useState(() => padGeo.shouldDefaultSplitChat);
  const [relDir, setRelDir] = useState('');
  const [fileFilter, setFileFilter] = useState<'all' | 'md' | 'pdf' | 'media' | 'sheet'>('all');
  const [fileSort, setFileSort] = useState<'name' | 'recent'>('name');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MobileProjectSearchFileHit[]>([]);
  const [searchConvs, setSearchConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [topTags, setTopTags] = useState<Array<{ tag: string; count: number }>>([]);
  const [historySheetOpen, setHistorySheetOpen] = useState(false);
  const [projectSwitcherOpen, setProjectSwitcherOpen] = useState(false);
  const [movePickerOpen, setMovePickerOpen] = useState(false);
  const [runInputFlow, setRunInputFlow] = useState<MobileFlowSummary | null>(null);
  const [scheduleEditorOpen, setScheduleEditorOpen] = useState(false);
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
  const prevProjectIdRef = useRef(projectId);
  const metaSeqRef = useRef(0);
  const dirSeqRef = useRef(0);

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    metaSeqRef.current += 1;
    dirSeqRef.current += 1;
    setDetail(null);
    setAllConvs([]);
    setDirData(null);
    setSchedules(null);
    setChanges([]);
    setRelatedConvs([]);
    setBacklinks([]);
    setActiveSessionId(undefined);
    setOpenedFile(null);
    setRelDir('');
    setRolledOverHint(null);
    setNudge(null);
    setFocusDismissedFor(undefined);
    setNudgeDismissedFor(undefined);
    setActiveEntity(rosterSummary ? { kind: 'bot', id: rosterSummary.leadBotId } : null);
  }, [projectId, rosterSummary]);

  const prevWideTierRef = useRef(padGeo.shouldDefaultSplitChat);
  useEffect(() => {
    if (prevWideTierRef.current && !padGeo.shouldDefaultSplitChat && openedFile) setPadShowSplitChat(false);
    prevWideTierRef.current = padGeo.shouldDefaultSplitChat;
  }, [openedFile, padGeo.shouldDefaultSplitChat]);

  const refreshMetadata = useCallback(async () => {
    if (!projectId) return;
    const seq = ++metaSeqRef.current;
    const cache = getSharedProjectOfflineCache();
    if (cache && cacheFence) {
      const cachedDetail = await cache.readDetail(cacheFence, projectId).catch(() => null);
      if (seq !== metaSeqRef.current) return;
      if (cachedDetail) {
        setDetail((prev) => prev ?? cachedDetail);
        setActiveEntity((prev) => prev ?? { kind: 'bot', id: cachedDetail.project.leadBotId });
        setLoading(false);
      }
    }
    if (!isOnline) {
      if (seq === metaSeqRef.current) setLoading(false);
      return;
    }
    try {
      const [det, convs, sched, chgs] = await Promise.all([
        getProject(projectId),
        listProjectConversations({ projectId, limit: 40 }),
        listProjectSchedules(projectId),
        listProjectChanges(projectId, 20).catch(() => [] as MobileProjectChangeSummary[]),
      ]);
      if (seq !== metaSeqRef.current) return;
      setDetail(det);
      setAllConvs(convs);
      setSchedules(sched);
      setChanges(chgs);
      setActiveEntity((prev) => prev ?? { kind: 'bot', id: det.project.leadBotId });
      if (cache && cacheFence) void cache.saveDetail(cacheFence, projectId, det).catch(() => {});
    } catch {
      // Keep cached/existing state on transient offline error.
    } finally {
      if (seq === metaSeqRef.current) setLoading(false);
    }
  }, [cacheFence, getProject, isOnline, listProjectChanges, listProjectConversations, listProjectSchedules, projectId]);

  const refreshDir = useCallback(async () => {
    if (!projectId) return;
    const seq = ++dirSeqRef.current;
    const isDefaultQuery = fileFilter === 'all' && fileSort === 'name';
    const cache = getSharedProjectOfflineCache();
    if (isDefaultQuery && cache && cacheFence) {
      const cachedDir = await cache.readDir(cacheFence, projectId, relDir).catch(() => null);
      if (seq !== dirSeqRef.current) return;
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
      if (seq !== dirSeqRef.current) return;
      setDirData(dir);
      if (isDefaultQuery && cache && cacheFence) void cache.saveDir(cacheFence, projectId, relDir, dir).catch(() => {});
    } catch {
      // Keep cached/existing directory listing on transient error.
    }
  }, [cacheFence, fileFilter, fileSort, isOnline, listProjectDir, projectId, relDir]);

  useEffect(() => {
    if (!projectId || !supportsV2 || !isOnline || !searchQuery.trim()) {
      setSearchHits([]);
      setSearchConvs([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchProject({ projectId, query: searchQuery.trim(), limit: 25 })
        .then((res) => {
          if (cancelled) return;
          setSearchHits(res.files ?? []);
          setSearchConvs(res.conversations ?? []);
        })
        .catch(() => {
          if (cancelled) return;
          setSearchHits([]);
          setSearchConvs([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOnline, projectId, searchProject, searchQuery, supportsV2]);

  useEffect(() => void refreshMetadata(), [refreshMetadata]);
  useEffect(() => void refreshDir(), [refreshDir]);

  useEffect(() => {
    if (!projectId || !supportsV2 || !isOnline) {
      setTopTags([]);
      return;
    }
    let cancelled = false;
    void getProjectPropertiesSummary(projectId)
      .then((res) => {
        if (!cancelled) setTopTags(res.tags ?? []);
      })
      .catch(() => {
        if (!cancelled) setTopTags([]);
      });
    return () => {
      cancelled = true;
    };
  }, [getProjectPropertiesSummary, isOnline, projectId, supportsV2]);

  const handleReloadOpenedFile = useCallback(
    (relPath: string) => {
      if (!projectId) return;
      void readProjectFile(projectId, relPath)
        .then((fresh) => setOpenedFile((cur) => (cur?.relPath === fresh.relPath ? fresh : cur)))
        .catch(() => {});
    },
    [projectId, readProjectFile],
  );

  useProjectLiveWatch({
    projectId,
    activeHostId,
    hostOnlineEpoch,
    isOnline,
    isFocused,
    supportsV2,
    fsEventKey,
    projectFsEvent,
    openedFileRelPath: openedFile?.relPath,
    openedOffline,
    startProjectWatch,
    refreshDir,
    refreshMetadata,
    onReloadOpenedFile: handleReloadOpenedFile,
  });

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

  const openedInitialFileRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!projectId || !initialFileParam || openedInitialFileRef.current === `${projectId}:${initialFileParam}`) return;
    openedInitialFileRef.current = `${projectId}:${initialFileParam}`;
    void openFileRelPath(initialFileParam, false).then(() => {
      if (!useWideSplit) setPhoneTab('files');
    });
  }, [initialFileParam, openFileRelPath, projectId, useWideSplit]);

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
        patchProjectFrontmatter: supportsV2 ? updateProjectFrontmatter : patchProjectFrontmatter,
        refreshDir,
      }),
    [language, patchProjectFrontmatter, projectId, refreshDir, supportsV2, updateProjectFrontmatter],
  );

  const openSettingsSheet = useCallback(() => {
    if (!projectId || !detail) return;
    setSettingsOpen(true);
  }, [detail, projectId]);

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

  const activeName = boundMembers.find((m) => m.kind === activeEntity?.kind && m.id === activeEntity?.id)?.name ?? '';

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
      const created =
        activeEntity.kind === 'bot'
          ? await createBotConversation(activeEntity.id, undefined, projectId ? { projectId } : undefined)
          : await createGroupSession(activeEntity.id, undefined, projectId ? { projectId } : undefined);
      if (created?.id) setActiveSessionId(created.id);
      void refreshMetadata();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [activeEntity, createBotConversation, createGroupSession, language, projectId, refreshMetadata]);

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

  const projectFlows = useMemo(
    () => flows.filter((f) => detail?.project.flowIds?.includes(f.id)),
    [detail?.project.flowIds, flows],
  );

  const handleOpenWikiLink = useCallback(
    async (rawTarget: string) => {
      if (!projectId) return;
      const { pathTarget } = normalizeProjectWikiTarget(rawTarget);
      if (!pathTarget) return;

      const dirFilePaths = [
        ...(dirData?.entries ?? []).filter((e) => e.kind === 'file').map((e) => e.relPath),
        ...(dirData?.pinnedEntries ?? []).filter((e) => e.kind === 'file').map((e) => e.relPath),
      ];
      const directRel = openedFile ? resolveProjectRelativeHref(openedFile.relPath, pathTarget) : pathTarget;
      const localMatch =
        (directRel ? matchProjectWikiCandidate(directRel, dirFilePaths) : null) ??
        matchProjectWikiCandidate(pathTarget, dirFilePaths);
      if (localMatch) {
        fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(localMatch, false));
        return;
      }

      if (supportsV2 && isOnline) {
        try {
          const res = await searchProject({ projectId, query: pathTarget, limit: 15 });
          const searchPaths = (res.files ?? []).map((f) => f.relPath);
          const matched = matchProjectWikiCandidate(pathTarget, searchPaths) ?? res.files?.[0]?.relPath ?? null;
          if (matched) {
            fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(matched, false));
            return;
          }
        } catch {
          // Fall through to direct candidate probe below.
        }
      }

      const fallbackRel = directRel ?? pathTarget;
      const withExt = /\.[a-z0-9]{1,8}$/i.test(fallbackRel) ? fallbackRel : `${fallbackRel}.md`;
      try {
        await readProjectFile(projectId, withExt);
        fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(withExt, false));
        return;
      } catch {
        mobileToast.info(tMobile(language, 'mobile.projects.wikiLinkNotFound', { target: rawTarget }));
      }
    },
    [
      dirData?.entries,
      dirData?.pinnedEntries,
      fileEditing,
      isOnline,
      language,
      openFileRelPath,
      openedFile,
      projectId,
      readProjectFile,
      searchProject,
      supportsV2,
    ],
  );

  const handleQuickAction = useCallback(
    (qa: MobileProjectQuickAction) => {
      const boundGroupChats = groupChats
        .filter((g) => detail?.project.groupChatIds?.includes(g.id))
        .map((g) => ({ id: g.id, name: g.name }));
      const dispatch = resolveProjectQuickActionDispatch({
        action: qa,
        inboxDir: detail?.manifest?.inboxDir,
        leadBotId: detail?.project.leadBotId,
        boundGroupChats,
        boundFlows: projectFlows.map((f) => ({ id: f.id, name: f.name })),
      });
      if (dispatch.type === 'open_capture') {
        setCaptureSheet({ title: dispatch.title, targetDir: dispatch.targetDir, text: '' });
        return;
      }
      if (dispatch.type === 'open_tasks') {
        if (useWideSplit) setPadRailTab('tasks');
        else setPhoneTab('tasks');
        return;
      }
      if (dispatch.type === 'open_flows') {
        if (useWideSplit) setPadRailTab('flows');
        else setPhoneTab('flows');
        return;
      }
      if (dispatch.targetEntity) {
        const switchingEntity =
          activeEntity?.kind !== dispatch.targetEntity.kind || activeEntity?.id !== dispatch.targetEntity.id;
        if (switchingEntity) {
          setActiveEntity(dispatch.targetEntity);
          setActiveSessionId(undefined);
        }
      }
      if (useWideSplit) setPadShowSplitChat(true);
      else setPhoneTab('chat');
      setTimeout(() => draftSetterRef.current?.(dispatch.prompt), 40);
    },
    [
      activeEntity?.id,
      activeEntity?.kind,
      detail?.manifest?.inboxDir,
      detail?.project.groupChatIds,
      detail?.project.leadBotId,
      groupChats,
      projectFlows,
      useWideSplit,
    ],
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

  const perms = useMemo(
    () =>
      resolveMobileProjectPermissions({
        projectId,
        isOnline,
        effectiveAcl,
        detailGrantMode: detail?.remoteGrantMode,
        rosterGrantMode: rosterSummary?.remoteGrantMode,
      }),
    [detail?.remoteGrantMode, effectiveAcl, isOnline, projectId, rosterSummary?.remoteGrantMode],
  );
  const { canEdit, canChat: canChatInProject, showSettings } = perms;
  const actions = useMemo(
    () => filterProjectQuickActionsByAcl(detail?.manifest?.actions, perms),
    [detail?.manifest?.actions, perms],
  );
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
      <MobileProjectComposerCollar
        theme={theme}
        language={language}
        activeFocusRelPath={activeFocusRelPath}
        nudge={hasNudge ? nudge : null}
        onDismissFocus={setFocusDismissedFor}
        onAcceptNudge={(newRel) => {
          setNudgeDismissedFor(newRel);
          void handleCreateFreshSession();
        }}
        onDismissNudge={setNudgeDismissedFor}
      />
    ) : null;

  const rolloverNoticeSlot = showRolloverNotice ? (
    <MobileProjectRolloverNotice
      theme={theme}
      language={language}
      rolloverFromSessionId={rolloverFromSessionId}
      onViewPrevious={setActiveSessionId}
    />
  ) : null;

  const studioLandingSlot = useMemo(() => {
    if (!detail) return null;
    return (
      <MobileProjectStudioLanding
        theme={theme}
        language={language}
        detail={detail}
        actions={actions}
        onTriggerAction={handleQuickAction}
        onOpenPinnedFile={(relPath) => {
          void openFileRelPath(relPath, false);
          if (!useWideSplit) setPhoneTab('files');
        }}
      />
    );
  }, [actions, detail, handleQuickAction, language, openFileRelPath, theme, useWideSplit]);

  const renderChatPane = () => {
    if (!activeEntity)
      return (
        <View style={styles.centerWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      );
    const shared = {
      sessionId: effectiveSessionId,
      embedded: true,
      projectId,
      extraContextRefs,
      composerCollarSlot,
      quickActionsSlot,
      rolloverNoticeSlot,
      emptyStateSlot: studioLandingSlot,
      onSessionResolved: handleSessionResolved,
      onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) =>
        void handleOpenPdfCitation(cite),
      onRegisterDraftSetter: (setter: (value: string) => void) => {
        draftSetterRef.current = setter;
      },
    };
    return activeEntity.kind === 'group' ? (
      <EmbeddedGroupChatView
        key={`${projectId ?? ''}:group:${activeEntity.id}`}
        groupId={activeEntity.id}
        {...shared}
      />
    ) : (
      <EmbeddedBotChatView key={`${projectId ?? ''}:bot:${activeEntity.id}`} botId={activeEntity.id} {...shared} />
    );
  };

  const handleDownloadProjectMedia = useCallback(
    async (relPath: string, onProgress: (pct: number) => void): Promise<{ localUri: string }> => {
      if (!projectId) throw new Error('Missing projectId');
      const downloaded = await downloadProjectFile({ projectId, relPath, onProgress });
      const localUri = await persistFencedProjectMediaBytes({
        hostId: activeHostId,
        principalId: cacheFence?.principalId,
        aclVersion: cacheFence?.aclVersion,
        sha256: downloaded.sha256,
        fileName: downloaded.name,
        bytes: downloaded.bytes,
      });
      return { localUri };
    },
    [activeHostId, cacheFence?.aclVersion, cacheFence?.principalId, downloadProjectFile, projectId],
  );

  const handleAskAiPrompt = useCallback(
    (prompt: string) => {
      if (useWideSplit) setPadShowSplitChat(true);
      else setPhoneTab('chat');
      setTimeout(() => draftSetterRef.current?.(prompt), 40);
    },
    [useWideSplit],
  );

  const renderFileBrowser = (selectedPath?: string) => (
    <MobileProjectFileBrowser
      theme={theme}
      language={language}
      projectId={projectId}
      fenceKey={`${activeHostId}:${cacheFence?.principalId ?? 'owner'}:${cacheFence?.aclVersion ?? 0}`}
      relDir={relDir}
      dirData={dirData}
      selectedRelPath={selectedPath}
      filter={fileFilter}
      sort={fileSort}
      searchQuery={searchQuery}
      searchHits={searchHits}
      searchConversations={searchConvs}
      topTags={topTags}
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
      onLoadThumb={
        projectId && isOnline
          ? (rel) => getProjectFileThumb(projectId, rel)
          : undefined
      }
      onPatchFrontmatter={handleTablePatchFrontmatter}
      onNavigateDir={setRelDir}
      onSelectFile={(entry) => fileEditing.confirmLeaveIfDirty(() => void handleSelectFile(entry))}
      onOpenSearchHit={(rel) => fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(rel, false))}
      onSelectSearchConversation={(conv) => {
        setActiveEntity({ kind: conv.kind, id: conv.entityId });
        setActiveSessionId(conv.sessionId);
        if (useWideSplit) setPadShowSplitChat(true);
        else setPhoneTab('chat');
      }}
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
        supportsV2={supportsV2}
        isOnline={isOnline}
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
        onDownloadProjectMedia={handleDownloadProjectMedia}
        onLoadPdfInfo={projectId && isOnline ? (rel) => getProjectPdfInfo(projectId, rel) : undefined}
        onExtractPdfTableWithAi={
          canChatInProject
            ? (rel, page) => {
                const name = rel.split('/').pop() ?? rel;
                handleAskAiPrompt(
                  `Extract all structured tables from [${name} p.${page}] (${rel}, renderPages: [${page}]) into clean Markdown tables.`,
                );
              }
            : undefined
        }
        onAnalyzeImage={
          projectId
            ? async (rel) => {
                const res = await analyzeProjectImage({ projectId, relPath: rel, language });
                await refreshDir();
                return res;
              }
            : undefined
        }
        onTranscribeAudio={
          projectId
            ? async (rel) => {
                const res = await transcribeProjectAudio({ projectId, relPath: rel });
                await refreshDir();
                return res;
              }
            : undefined
        }
        onLoadRichPreview={
          projectId && supportsV2 && isOnline
            ? (rel, sheet) => previewProjectFile({ projectId, relPath: rel, sheet })
            : undefined
        }
        onSearchWikiTargets={
          projectId && supportsV2 && isOnline
            ? async (q) => {
                const res = await searchProject({ projectId, query: q || '.md', limit: 10 });
                return (res.files ?? []).map((f) => ({ relPath: f.relPath, title: f.title }));
              }
            : undefined
        }
        onRunAiInlineEdit={
          projectId && supportsV2 && isOnline
            ? (p) => runProjectAiInlineEdit({ projectId, ...p, language })
            : undefined
        }
        onCancelAiInlineEdit={
          projectId && supportsV2
            ? async (requestId) => {
                await cancelProjectAiInlineEdit({ projectId, requestId });
              }
            : undefined
        }
        onAskAiSelection={
          canChatInProject
            ? (sel) => {
                const quoted = sel.length > 800 ? `${sel.slice(0, 800)}…` : sel;
                handleAskAiPrompt(`Regarding this excerpt from \`${openedFile.relPath}\`:\n> ${quoted.replace(/\n/g, '\n> ')}\n\n`);
              }
            : undefined
        }
        onReadCompanionNotes={handleReadCompanionNotes}
        onSaveCompanionNotes={handleSaveCompanionNotes}
        onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
        onOpenWikiLink={(target) => void handleOpenWikiLink(target)}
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
      canRun={isOnline && canChatInProject}
      onApprove={handleApproveAutomation}
      onRunNow={handleRunScheduleNow}
      onToggleScheduleEnabled={async (scheduleId) => {
        const rule = globalSchedules.find((s) => s.id === scheduleId);
        if (!rule) return;
        await toggleSchedule(rule);
        await refreshMetadata();
      }}
      onOpenScheduleDetail={(scheduleId) => {
        router.push(`/schedules/${encodeURIComponent(scheduleId)}` as Href);
      }}
      onNewSchedule={() => setScheduleEditorOpen(true)}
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
      onRevertChangeHunk={async (changeSetId, path, hunkIndex) => {
        const updated = await revertProjectChangeHunk({ projectId: projectId!, changeSetId, path, hunkIndex });
        mobileToast.success(tMobile(language, 'mobile.projects.hunkRevertedToast'));
        await refreshMetadata();
        await refreshDir();
        return updated;
      }}
      onOpenChangedFile={(relPath) => {
        fileEditing.confirmLeaveIfDirty(() => {
          void openFileRelPath(relPath, false);
          if (!useWideSplit) setPhoneTab('files');
        });
      }}
      onOpenChangeConversation={(botId, sessionId) => {
        setActiveEntity({ kind: 'bot', id: botId });
        setActiveSessionId(sessionId);
        if (useWideSplit) setPadShowSplitChat(true);
        else setPhoneTab('chat');
      }}
    />
  );

  useKeyCommand(
    'newSession',
    () => {
      if (hasActiveModalKeyScope() || !canChatInProject) return false;
      void handleCreateFreshSession();
      return true;
    },
    isFocused,
  );

  useKeyCommand(
    'toggleSidebar',
    () => {
      if (hasActiveModalKeyScope() || !useWideSplit || !openedFile) return false;
      setPadShowSplitChat((v) => !v);
      return true;
    },
    isFocused && useWideSplit,
  );

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      if (useWideSplit) setPadRailTab('files');
      else setPhoneTab('files');
      return true;
    },
    isFocused,
  );

  useKeyCommand(
    'escape',
    () => {
      if (hasActiveModalKeyScope()) return false;
      if (openedFile) {
        fileEditing.confirmLeaveIfDirty(() => setOpenedFile(null));
        return true;
      }
      return false;
    },
    isFocused && Boolean(openedFile),
  );

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <MobileProjectDetailHeader
        theme={theme}
        language={language}
        detail={detail}
        pendingConsentCount={pendingConsentCount}
        useWideSplit={useWideSplit}
        showNewChat={canChatInProject && (useWideSplit || phoneTab === 'chat')}
        showHistory={!useWideSplit && boundMembers.length > 0}
        showSettings={showSettings}
        hasMembers={boundMembers.length > 0}
        activeBot={activeBot}
        activeGroup={activeGroup}
        activeGroupMembers={activeGroupMembers}
        activeName={activeName}
        onBack={() => fileEditing.confirmLeaveIfDirty(() => router.back())}
        onSwitchProject={projects.length > 1 ? () => setProjectSwitcherOpen(true) : undefined}
        onCreateFreshSession={() => void handleCreateFreshSession()}
        onOpenHistory={() => setHistorySheetOpen(true)}
        onOpenSwitcher={() => setSwitcherOpen(true)}
        onOpenSettings={openSettingsSheet}
      />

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
            style={[
              styles.padRail,
              {
                width: padRailWidth,
                backgroundColor: theme.colors.surface,
                borderRightColor: theme.colors.border,
              },
            ]}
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
                canRun={isOnline && canChatInProject}
                isOwner={Boolean(effectiveAcl?.isOwner) && isOnline}
                onOpenFlow={(fid) => router.push(`/flows/${encodeURIComponent(fid)}` as Href)}
                onManageFlows={openSettingsSheet}
                onRunFlow={async (fid) => {
                  const targetFlow = projectFlows.find((f) => f.id === fid);
                  if (targetFlow && ((targetFlow.inputFields?.length ?? 0) > 0 || targetFlow.cachedHasInputs)) {
                    setRunInputFlow(targetFlow);
                    return;
                  }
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
              <View style={openedFile ? [styles.padChatSplit, { width: padChatWidth }] : styles.padChatFull}>
                {renderChatPane()}
              </View>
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
              canRun={isOnline && canChatInProject}
              isOwner={Boolean(effectiveAcl?.isOwner) && isOnline}
              onOpenFlow={(fid) => router.push(`/flows/${encodeURIComponent(fid)}` as Href)}
              onManageFlows={openSettingsSheet}
              onRunFlow={async (fid) => {
                const targetFlow = projectFlows.find((f) => f.id === fid);
                if (targetFlow && ((targetFlow.inputFields?.length ?? 0) > 0 || targetFlow.cachedHasInputs)) {
                  setRunInputFlow(targetFlow);
                  return;
                }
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
        projectSwitcherOpen={projectSwitcherOpen}
        onCloseProjectSwitcher={() => setProjectSwitcherOpen(false)}
        allProjects={projects}
        currentProjectId={projectId}
        onSelectProject={(nextId) =>
          fileEditing.confirmLeaveIfDirty(() => router.replace(`/projects/${encodeURIComponent(nextId)}` as Href))
        }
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
        onBrowseMoveDir={() => setMovePickerOpen(true)}
        onDeleteEntry={(target) => {
          if (!projectId) return;
          Alert.alert(
            tMobile(language, 'mobile.projects.deleteConfirmTitle'),
            tMobile(language, 'mobile.projects.deleteConfirmDesc', { name: target.name }),
            [
              { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.projects.delete'),
                style: 'destructive',
                onPress: () => {
                  void trashProjectEntry({ projectId, relPath: target.relPath }).then(() => {
                    if (openedFile?.relPath === target.relPath) setOpenedFile(null);
                    return refreshDir();
                  });
                },
              },
            ],
          );
        }}
        entryDialog={entryDialog}
        onChangeEntryDialog={setEntryDialog}
        onSubmitEntryDialog={() => void submitEntryDialog()}
      />

      <MobileProjectSettingsSheet
        visible={settingsOpen}
        theme={theme}
        language={language}
        detail={detail}
        supportsV2={supportsV2}
        supportsV3={supportsV3}
        allBots={bots}
        allGroups={groupChats}
        allFlows={flows}
        sharingSlot={
          projectId && supportsV3 && effectiveAcl?.isOwner && isOnline ? (
            <MobileProjectSharingPanel
              theme={theme}
              language={language}
              projectId={projectId}
              onListDir={(d) => listProjectDir({ projectId, relDir: d })}
              onListSharing={() => listProjectSharing(projectId)}
              onUpdateSharing={(params) => updateProjectSharing({ projectId, ...params })}
            />
          ) : undefined
        }
        onListDir={(d) => listProjectDir({ projectId: projectId!, relDir: d })}
        onUpdateProject={async (patch) => {
          if (!projectId || !detail) return;
          await updateProject({ projectId, expectedVersion: detail.project.version, ...patch });
          await refreshMetadata();
        }}
        onLinkEntity={async (kind, entityId) => {
          if (!projectId) return;
          await linkProjectEntity({ projectId, kind, entityId });
          await refreshMetadata();
        }}
        onUnlinkEntity={async (kind, entityId) => {
          if (!projectId) return;
          await unlinkProjectEntity({ projectId, kind, entityId });
          await refreshMetadata();
        }}
        onReadMemory={(fileName) => readProjectMemory(projectId!, fileName)}
        onWriteMemory={async (content, expectedSha256, fileName) => {
          await writeProjectMemory({ projectId: projectId!, content, expectedSha256, fileName });
        }}
        onListMemoryFiles={() => listProjectMemoryFiles(projectId!)}
        onDeleteMemoryFile={async (fileName) => {
          await deleteProjectMemoryFile(projectId!, fileName);
        }}
        onListProposals={() => listProjectMemoryProposals(projectId!, 'pending')}
        onApplyProposal={async (proposalId, forceOverwrite) => {
          await applyProjectMemoryProposal({ projectId: projectId!, proposalId, forceOverwrite });
          await refreshMetadata();
        }}
        onRejectProposal={async (proposalId) => {
          await rejectProjectMemoryProposal({ projectId: projectId!, proposalId });
          await refreshMetadata();
        }}
        onRebuildIndex={supportsV2 ? () => rebuildProjectIndex(projectId!) : undefined}
        onExportBundle={() => exportProjectConfigBundle(projectId!)}
        onImportBundle={async (bundle) => {
          await importProjectConfigBundle({ projectId: projectId!, bundle });
          await refreshMetadata();
        }}
        onArchiveProject={async (archived) => {
          await archiveProject({ projectId: projectId!, archived });
          router.back();
        }}
        onDeleteProject={async (removeMetadataDir) => {
          await deleteProject({ projectId: projectId!, removeMetadataDir });
          router.back();
        }}
        onClose={() => setSettingsOpen(false)}
      />

      <MobileProjectDirectoryPickerSheet
        visible={movePickerOpen}
        theme={theme}
        language={language}
        title={tMobile(language, 'mobile.projects.move')}
        initialDir={entryDialog?.mode === 'move' ? entryDialog.value : ''}
        onListDir={(d) => listProjectDir({ projectId: projectId!, relDir: d })}
        onSelectSingle={(dir) => {
          setEntryDialog((cur) => (cur?.mode === 'move' ? { ...cur, value: dir } : cur));
        }}
        onClose={() => setMovePickerOpen(false)}
      />

      <FlowRunInputSheet
        visible={Boolean(runInputFlow)}
        language={language}
        flow={runInputFlow}
        onUploadAttachment={uploadAttachment}
        onStartFlow={(flowId, payload, fields, opts) => startFlow(flowId, payload, fields, opts)}
        onStarted={(runId) => {
          setRunInputFlow(null);
          router.push(`/runs/${encodeURIComponent(runId)}` as Href);
        }}
        onClose={() => setRunInputFlow(null)}
      />

      <ScheduleEditorModal
        visible={scheduleEditorOpen}
        language={language}
        bots={bots}
        flows={flows}
        sessions={[]}
        onLoadBotSessions={listBotConversations}
        defaultTarget={detail?.project.leadBotId ? { mode: 'bot', targetId: detail.project.leadBotId } : undefined}
        onPreview={previewSchedule}
        onSave={async (input) => {
          const saved = await saveSchedule({ ...input, ...(projectId ? { projectId } : {}) });
          await refreshMetadata();
          return saved;
        }}
        onClose={() => setScheduleEditorOpen(false)}
      />

      <MobileProjectConversationsSheet
        visible={historySheetOpen}
        theme={theme}
        language={language}
        conversations={allConvs}
        activeSessionId={effectiveSessionId}
        canCreateNewChat={canChatInProject}
        onSelectConversation={(conv) => {
          setActiveEntity({ kind: conv.kind, id: conv.entityId });
          setActiveSessionId(conv.sessionId);
          setPhoneTab('chat');
        }}
        onCreateNewChat={() => void handleCreateFreshSession()}
        onClose={() => setHistorySheetOpen(false)}
      />

      <MobileConflictSheet theme={theme} language={language} busy={savingFile} {...fileEditing.conflictSheetProps} />
    </SafeAreaView>
  );
}
