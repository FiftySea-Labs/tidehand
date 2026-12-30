import { ProjectAdaptiveStage } from '../../../src/features/projects/ProjectAdaptiveStage';
import { canWriteOffline } from '../../../src/features/projects/projectWriteAccess';
import { ProjectDraftEditor } from '../../../src/features/projects/quick-capture/ProjectDraftEditor';
import { ProjectSyncAction } from '../../../src/features/projects/quick-capture/OfflineProjectItems';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useMobileProjectLocalLinkPreview } from '../../../src/features/projects/MobileProjectLocalPreviewHost';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { PaneWidthProvider, useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type { MobileFlowSummary } from '../../../src/features/flows/flowStore';
import { useProjectScreenKeyboardShortcuts } from '../../../src/features/projects/useProjectScreenKeyboardShortcuts';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import { MobileProjectConversationsList } from '../../../src/features/projects/MobileProjectConversationsSheet';
import {
  MobileProjectDetailHeader,
  MobileProjectOfflineBanner,
} from '../../../src/features/projects/MobileProjectDetailHeader';
import { useProjectConversationActions } from '../../../src/features/projects/useProjectConversationActions';
import { applyMobileFrontmatterPatch } from '../../../src/features/projects/MobileProjectFolderTable';
import { MobileSlidingSegmentedControl } from '../../../src/features/projects/MobileProjectPrimitives';
import { MobileProjectStudioOverlays } from '../../../src/features/projects/MobileProjectStudioOverlays';
import type { MobileStructuredCaptureState } from '../../../src/features/projects/MobileProjectStructuredCaptureModal';
import {
  MobileProjectStudioChatStage,
  MobileProjectStudioTasksStage,
  MobileProjectStudioViewerStage,
} from '../../../src/features/projects/MobileProjectStudioStages';
import { hostSupportsProjectsV3 } from '../../../src/features/projects/projectV3Client';
import { hostSupportsProjectsV6 } from '../../../src/features/projects/projectV6Client';
import { hasProjectsV10Capability } from '../../../src/features/projects/projectV10Client';
import {
  buildInitialMobileProjectDetail,
  buildMobileProjectTabOptions,
  dispatchMobileProjectQuickAction,
  isMobileProjectJournalVisible,
  runMobileOpenTodayJournal,
} from '../../../src/features/projects/useMobileProjectV10';
import { useProjectBatchOcrHandler } from '../../../src/features/projects/useProjectBatchOcrHandler';
import { useProjectV6Features } from '../../../src/features/projects/useProjectV6Features';
import {
  filterProjectQuickActionsByAcl,
  resolveMobileProjectPermissions,
  resolvePadProjectGeometry,
} from '../../../src/features/projects/projectLayoutAndAcl';
import type { MobileProjectEntryDialogState } from '../../../src/features/projects/MobileProjectSheets';
import { MobileProjectFileBrowser, MobileProjectFlowsView } from '../../../src/features/projects/ProjectMobileViews';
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
} from '../../../src/features/projects/projectClient';
import { projectDetailStyles as styles } from '../../../src/features/projects/projectDetailStyles';
import { resolveProjectCacheFence } from '../../../src/features/projects/projectOfflineCache';
import {
  useProjectFileOpener,
  useProjectSearchAndTags,
  useProjectStudioLoaders,
  useProjectViewerFrontmatterPatch,
} from '../../../src/features/projects/useProjectFileOpening';
import { useProjectLiveWatch } from '../../../src/features/projects/useProjectLiveWatch';
import { useProjectMediaDrop } from '../../../src/features/projects/useProjectMediaDrop';
import { MobileProjectSecondaryLockScreen } from '../../../src/features/projects/MobileProjectLockGate';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { useProjectEntrySubmit } from '../../../src/features/projects/useProjectEntrySubmit';
import { useProjectDetailOperations } from '../../../src/features/projects/useProjectDetailOperations';
import { useProjectWikiResolver } from '../../../src/features/projects/useProjectWikiResolver';
import {
  makeProjectFsEventKey,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../src/stores/remoteStores';
import {
  useProjectActiveGroupMembers,
  useProjectBoundMembers,
  useProjectInitialSessionSync,
} from '../../../src/features/projects/useProjectInitialSessionSync';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type PhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
type PadRailTab = 'files' | 'history' | 'flows' | 'tasks';

export default function ProjectDetailScreen() {
  const {
    projectId,
    file: initialFileParam,
    sessionId: initialSessionIdParam,
  } = useLocalSearchParams<{ projectId: string; file?: string; sessionId?: string }>();
  const router = useRouter();
  const isFocused = useIsFocused();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    getProject,
    getProjectPropertiesSummary,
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
    saveProjectAsset,
    searchProject,
    listProjectBacklinks,
    listProjectConversations,
    listProjectSchedules,
    listProjectChanges,
    getProjectFileThumb,
    analyzeProjectImagesBatch,
    approveProjectAutomation,
    evaluateProjectCrossTopicNudge,
    startProjectWatch,
    getProjectWordCountSummary,
    listProjectTimeline,
    compileProjectExport,
    openOrCreateProjectJournal,
    runScheduleNow,
    startFlow,
  } = useRemoteActions();

  const { language, effectiveAcl, hostCapabilities, activeHost, connectionState, hostOnlineEpoch, demoMode } =
    useHostSessionStore(
      useShallow((s) => ({
        language: s.language,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        activeHost: s.activeHost,
        connectionState: s.connectionState,
        hostOnlineEpoch: s.hostOnlineEpoch,
        demoMode: s.demoMode,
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
  const supportsV6 = hostSupportsProjectsV6(hostCapabilities);
  const supportsV3 = hostSupportsProjectsV3(hostCapabilities);
  const supportsV7 = hostCapabilities.has('projects-v7');
  const supportsV9 = hostCapabilities.has('projects-v9');
  const supportsV10 = hasProjectsV10Capability(hostCapabilities);
  const cacheFence = useMemo(
    () => resolveProjectCacheFence(activeHost?.hostId, effectiveAcl),
    [activeHost?.hostId, effectiveAcl],
  );
  const rosterSummary = useMemo(() => projects.find((p) => p.id === projectId) ?? null, [projectId, projects]);

  const [detail, setDetail] = useState<MobileProjectDetail | null>(() =>
    buildInitialMobileProjectDetail(rosterSummary),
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
  const [historySheetOpen, setHistorySheetOpen] = useState(false);
  const [projectSwitcherOpen, setProjectSwitcherOpen] = useState(false);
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
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(initialSessionIdParam || undefined);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioRecorderOpen, setAudioRecorderOpen] = useState(false);
  const [entryMenuTarget, setEntryMenuTarget] = useState<MobileProjectFileEntry | null>(null);
  const [entryDialog, setEntryDialog] = useState<MobileProjectEntryDialogState>(null);
  const [captureSheet, setCaptureSheet] = useState<{ title: string; targetDir: string; text: string } | null>(null);
  const [structuredCapture, setStructuredCapture] = useState<MobileStructuredCaptureState | null>(null);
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
    setPhoneTab('chat');
    setSchedules(null);
    setChanges([]);
    setRelatedConvs([]);
    setBacklinks([]);
    setActiveSessionId(initialSessionIdParam || undefined);
    setOpenedFile(null);
    setRelDir('');
    setRolledOverHint(null);
    setNudge(null);
    setFocusDismissedFor(undefined);
    setNudgeDismissedFor(undefined);
    setActiveEntity(rosterSummary ? { kind: 'bot', id: rosterSummary.leadBotId } : null);
  }, [initialSessionIdParam, projectId, rosterSummary]);
  useProjectInitialSessionSync({
    initialSessionId: initialSessionIdParam,
    conversations: allConvs,
    onSelectSession: setActiveSessionId,
    onSelectEntity: setActiveEntity,
  });

  useEffect(() => {
    if (useWideSplit && openedFile) setPhoneTab('files');
  }, [openedFile, useWideSplit]);
  const prevWideTierRef = useRef(padGeo.shouldDefaultSplitChat);
  useEffect(() => {
    if (prevWideTierRef.current && !padGeo.shouldDefaultSplitChat && openedFile) setPadShowSplitChat(false);
    prevWideTierRef.current = padGeo.shouldDefaultSplitChat;
  }, [openedFile, padGeo.shouldDefaultSplitChat]);

  const { refreshMetadata, refreshDir, directoryState } = useProjectStudioLoaders({
    projectId,
    cacheFence,
    isOnline,
    relDir,
    fileFilter,
    fileSort,
    metaSeqRef,
    dirSeqRef,
    getProject,
    listProjectDir,
    listProjectConversations,
    listProjectSchedules,
    listProjectChanges,
    setDetail,
    setAllConvs,
    setSchedules,
    setChanges,
    setDirData,
    setActiveEntity,
    setLoading,
  });

  const { searchHits, searchConvs, topTags } = useProjectSearchAndTags({
    projectId,
    supportsV2,
    isOnline,
    searchQuery,
    searchProject,
    getProjectPropertiesSummary,
  });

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

  const focusChatView = useCallback(() => {
    if (useWideSplit) setPadShowSplitChat(true);
    else setPhoneTab('chat');
  }, [useWideSplit]);

  // Auto-close all project modal sheets whenever this screen loses focus.
  useEffect(() => {
    if (isFocused) return;
    setHistorySheetOpen(false);
    setSwitcherOpen(false);
    setProjectSwitcherOpen(false);
    setSettingsOpen(false);
    setAudioRecorderOpen(false);
    setScheduleEditorOpen(false);
    setCaptureSheet(null);
    setEntryMenuTarget(null);
    setEntryDialog(null);
    setRunInputFlow(null);
  }, [isFocused]);

  const openFileRelPath = useProjectFileOpener({
    projectId,
    activeHostId,
    cacheFence,
    detail,
    isOnline,
    supportsV2,
    language,
    readProjectFile,
    writeProjectFile,
    listProjectConversations,
    listProjectBacklinks,
    refreshDir,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
  });

  const openProjectFileFromSheet = useCallback(
    (relPath: string) => {
      setHistorySheetOpen(false);
      if (!useWideSplit) setPhoneTab('files');
      void openFileRelPath(relPath);
    },
    [openFileRelPath, useWideSplit],
  );

  const perms = useMemo(
    () =>
      resolveMobileProjectPermissions({
        projectId,
        isOnline,
        effectiveAcl,
        detailGrantMode: detail?.remoteGrantMode,
        rosterGrantMode: rosterSummary?.remoteGrantMode,
        demoMode,
      }),
    [demoMode, detail?.remoteGrantMode, effectiveAcl, isOnline, projectId, rosterSummary?.remoteGrantMode],
  );
  const { canEdit, canChat: canChatInProject, showSettings, isOwner } = perms;

  const convActions = useProjectConversationActions({
    projectId,
    language,
    allConvs,
    activeEntity,
    activeSessionId,
    canEditFiles: canEdit,
    inboxDir: detail?.manifest?.inboxDir,
    setActiveSessionId,
    onFocusChatView: focusChatView,
    onOpenFile: openProjectFileFromSheet,
    onPushRoute: (href) => router.push(href),
    refreshMetadata,
    refreshDir,
  });
  const { enrichedConvs, effectiveSessionId, currentConvMeta, handleCreateFreshSession } = convActions;

  // Evaluate cross-directory topic-shift nudge whenever opened file or conversation changes.
  useEffect(() => {
    if (!openedFile || !currentConvMeta) return setNudge(null);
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

  const openedInitialFileRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!projectId || !initialFileParam || openedInitialFileRef.current === `${projectId}:${initialFileParam}`) return;
    openedInitialFileRef.current = `${projectId}:${initialFileParam}`;
    void openFileRelPath(initialFileParam, false).then(() => {
      if (!useWideSplit) setPhoneTab('files');
    });
  }, [initialFileParam, openFileRelPath, projectId, useWideSplit]);

  const handleViewerPatchFrontmatter = useProjectViewerFrontmatterPatch({
    projectId,
    openedFile,
    supportsV2,
    cacheFence,
    language,
    updateProjectFrontmatter,
    patchProjectFrontmatter,
    readProjectFile,
    setOpenedFile,
  });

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

  const knownDirectory = !relDir || dirData?.relDir === relDir;
  const { submitEntryDialog, draft, setDraft } = useProjectEntrySubmit({
    offline: !isOnline,
    cacheFence,
    knownDirectory,
    projectId,
    relDir,
    entryDialog,
    setEntryDialog,
    createProjectEntry,
    renameProjectEntry,
    moveProjectEntry,
    language,
    refreshDir,
    openFileRelPath,
  });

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

  const boundMembers = useProjectBoundMembers(detail, bots, groupChats);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeBot = activeEntity?.kind === 'bot' ? botsById.get(activeEntity.id) : undefined;
  const activeGroup = activeEntity?.kind === 'group' ? groupChats.find((g) => g.id === activeEntity.id) : undefined;
  const activeGroupMembers = useProjectActiveGroupMembers(activeGroup, botsById);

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

  const { handleRunProjectFlow, submitCapture, handleApproveAutomation, handleRunScheduleNow } =
    useProjectDetailOperations({
      projectId,
      language,
      projectFlows,
      captureSheet,
      setCaptureSheet,
      setRunInputFlow,
      createProjectEntry,
      approveProjectAutomation,
      runScheduleNow,
      startFlow,
      refreshDir,
      refreshMetadata,
    });

  const handleOpenWikiLink = useProjectWikiResolver({
    projectId,
    openedFile,
    dirData,
    supportsV2,
    isOnline,
    language,
    searchProject,
    readProjectFile,
    confirmLeaveIfDirty: fileEditing.confirmLeaveIfDirty,
    openFileRelPath,
  });

  const handleQuickAction = useCallback(
    (qa: MobileProjectQuickAction) =>
      dispatchMobileProjectQuickAction({
        action: qa,
        projectId,
        detail,
        groupChats,
        projectFlows,
        isOnline,
        useWideSplit,
        language,
        activeEntity,
        setActiveEntity,
        setActiveSessionId,
        setPadShowSplitChat,
        setPhoneTab,
        setPadRailTab,
        setCaptureSheet,
        setStructuredCapture,
        createProjectEntry,
        refreshDir,
        openFileRelPath,
        handleRunProjectFlow,
        onPrefillDraft: (prompt) => draftSetterRef.current?.(prompt),
      }),
    [
      activeEntity,
      createProjectEntry,
      detail,
      groupChats,
      handleRunProjectFlow,
      isOnline,
      language,
      openFileRelPath,
      projectFlows,
      projectId,
      refreshDir,
      useWideSplit,
    ],
  );

  const actions = useMemo(
    () => filterProjectQuickActionsByAcl(detail?.manifest?.actions, perms),
    [detail?.manifest?.actions, perms],
  );
  const pendingConsentCount = (schedules?.pendingConsents?.length ?? 0) || (detail?.project.pendingConsentCount ?? 0);

  const onBatchOcrImages = useProjectBatchOcrHandler({
    projectId,
    isOnline,
    supportsV7,
    canEdit,
    language,
    analyzeProjectImagesBatch,
    refreshDir,
  });

  const { uploadingProgress, handleAddProjectFiles } = useProjectMediaDrop({
    projectId,
    projectName: detail?.project.name,
    targetRelDir: relDir || detail?.manifest?.inboxDir || '',
    canEdit,
    isOnline,
    hostId: activeHostId,
    cacheFence,
    language,
    uploadProjectFile,
    onBatchOcrImages,
    onUploaded: refreshDir,
  });

  const { phoneTabOptions, padRailOptions } = useMemo(
    () => buildMobileProjectTabOptions(language, pendingConsentCount),
    [language, pendingConsentCount],
  );

  const hasNudge = Boolean(nudge?.shouldNudge && nudgeDismissedFor !== nudge.newFileRelPath);

  const {
    handleOpenProjectLocalPath,
    lineJump,
    overlays: projectLocalPreviewOverlays,
  } = useMobileProjectLocalLinkPreview({
    projectId,
    sessionId: effectiveSessionId,
    detail,
    rosterSummary,
    activeEntity,
    cacheFence,
    fileFilter,
    fileSort,
    isOnline,
    supportsV2,
    hostCapabilities,
    useWideSplit,
    language,
    confirmLeaveIfDirty: fileEditing.confirmLeaveIfDirty,
    openFileRelPath,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
    setRelDir,
    setDirData,
    setPhoneTab,
    setPadRailTab,
  });

  const renderChatPane = () => (
    <MobileProjectStudioChatStage
      theme={theme}
      language={language}
      projectId={projectId}
      detail={detail}
      activeEntity={activeEntity}
      effectiveSessionId={effectiveSessionId}
      extraContextRefs={extraContextRefs}
      actions={actions}
      activeFocusRelPath={activeFocusRelPath}
      nudge={hasNudge ? nudge : null}
      showRolloverNotice={showRolloverNotice}
      rolloverFromSessionId={rolloverFromSessionId}
      onTriggerAction={handleQuickAction}
      onDismissFocus={setFocusDismissedFor}
      onAcceptNudge={(newRel) => {
        setNudgeDismissedFor(newRel);
        void handleCreateFreshSession();
      }}
      onDismissNudge={setNudgeDismissedFor}
      onViewPreviousRollover={setActiveSessionId}
      onOpenPinnedFile={(relPath) => {
        void openFileRelPath(relPath, false);
        if (!useWideSplit) setPhoneTab('files');
      }}
      onSessionResolved={handleSessionResolved}
      onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
      onOpenLocalPath={handleOpenProjectLocalPath}
      onRegisterDraftSetter={(setter) => {
        draftSetterRef.current = setter;
      }}
    />
  );

  const handleAskAiPrompt = useCallback(
    (prompt: string) => {
      if (useWideSplit) setPadShowSplitChat(true);
      else setPhoneTab('chat');
      setTimeout(() => draftSetterRef.current?.(prompt), 40);
    },
    [useWideSplit],
  );

  const { wordCountSummary, activeDirDefaultView, handleCompileShare, handleCreateDailyForDate } = useProjectV6Features(
    {
      projectId,
      relDir,
      dirVersionKey: dirData,
      detail,
      isOnline,
      supportsV6,
      supportsV10,
      language,
      getProjectWordCountSummary,
      openOrCreateProjectJournal,
      compileProjectExport,
      createProjectEntry,
      refreshDir,
      openFileRelPath,
    },
  );

  const openConversationTarget = (kind: 'bot' | 'group', entityId: string, sessionId: string) => {
    setActiveEntity({ kind, id: entityId });
    setActiveSessionId(sessionId);
    if (useWideSplit) setPadShowSplitChat(true);
    else setPhoneTab('chat');
  };

  const handleLoadProjectThumb = useCallback(
    (rel: string) => getProjectFileThumb(projectId, rel),
    [getProjectFileThumb, projectId],
  );
  const handleLoadProjectTimeline = useCallback(
    (p: Parameters<typeof listProjectTimeline>[0]) => listProjectTimeline(p),
    [listProjectTimeline],
  );

  const canCreateOffline = Boolean(
    !isOnline && knownDirectory && cacheFence && projectId && canWriteOffline(cacheFence, projectId),
  );

  const renderFileBrowser = (selectedPath?: string) => (
    <MobileProjectFileBrowser
      theme={theme}
      language={language}
      projectId={projectId}
      fenceKey={`${activeHost?.hostId || 'default'}:${cacheFence?.principalId ?? 'owner'}:${cacheFence?.aclVersion ?? 0}`}
      relDir={relDir}
      dirData={dirData?.relDir === relDir ? dirData : null}
      directoryState={directoryState}
      onRetryDirectory={refreshDir}
      syncAction={<ProjectSyncAction fence={cacheFence} project={rosterSummary} online={isOnline} />}
      selectedRelPath={selectedPath}
      filter={fileFilter}
      sort={fileSort}
      searchQuery={searchQuery}
      searchHits={searchHits}
      searchConversations={searchConvs}
      topTags={topTags}
      supportsSearch={supportsV2}
      supportsV6={supportsV6 && isOnline}
      wordCountSummary={wordCountSummary}
      defaultFolderView={activeDirDefaultView}
      dailyNotePathTemplate={
        isMobileProjectJournalVisible(detail, rosterSummary?.dailyNoteEnabled)
          ? detail?.manifest?.dailyNote?.pathTemplate
          : undefined
      }
      canEdit={canEdit}
      canAddFiles={canEdit}
      isOwner={isOwner}
      uploadingProgress={uploadingProgress}
      onFilterChange={setFileFilter}
      onSortToggle={() => setFileSort((s) => (s === 'name' ? 'recent' : 'name'))}
      onSearchChange={setSearchQuery}
      canCreateOffline={canCreateOffline}
      onOpenCreate={() => setEntryDialog({ mode: 'create', kind: 'md', value: 'note.md' })}
      onAddFiles={(src) => void handleAddProjectFiles(src)}
      onLoadThumb={projectId && isOnline ? handleLoadProjectThumb : undefined}
      onLoadTimeline={supportsV6 && isOnline ? handleLoadProjectTimeline : undefined}
      onCreateDailyForDate={canEdit ? handleCreateDailyForDate : undefined}
      onCompileShare={supportsV6 && isOnline ? handleCompileShare : undefined}
      onBatchOcrImages={onBatchOcrImages}
      onPatchFrontmatter={handleTablePatchFrontmatter}
      onNavigateDir={setRelDir}
      onSelectFile={(entry) => fileEditing.confirmLeaveIfDirty(() => void handleSelectFile(entry))}
      onOpenSearchHit={(rel) => fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(rel, false))}
      onSelectSearchConversation={(conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
      onEntryMenu={setEntryMenuTarget}
    />
  );

  const renderFileViewer = (wide: boolean) =>
    openedFile ? (
      <MobileProjectStudioViewerStage
        theme={theme}
        language={language}
        activeHostId={activeHostId}
        cacheFence={cacheFence}
        projectId={projectId}
        projectName={detail?.project.name}
        file={openedFile}
        transcribeProgress={projectFsEvent?.transcribeProgress}
        schemaFields={fileEditing.activeFileSchemaFields}
        backlinks={backlinks}
        offlineCached={openedOffline}
        relatedConversations={relatedConvs}
        canEdit={canEdit}
        canChatInProject={canChatInProject}
        supportsV2={supportsV2}
        supportsV7={supportsV7}
        supportsV9={supportsV9}
        isOnline={isOnline}
        uploadingImage={fileEditing.uploadingEditorImage}
        isOwner={isOwner}
        isFocused={isFocused}
        wide={wide}
        saving={savingFile}
        resetEditSeq={fileEditing.resetEditSeq}
        pdfJump={pdfJump}
        lineJump={lineJump}
        padShowSplitChat={padShowSplitChat}
        onToggleSplit={() => setPadShowSplitChat((v) => !v)}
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
        onOpenWikiLink={(target) => void handleOpenWikiLink(target)}
        onAskAiPrompt={handleAskAiPrompt}
        onRefreshDir={refreshDir}
        onSelectConversation={(conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
      />
    ) : null;

  const renderFlowsView = () => (
    <MobileProjectFlowsView
      theme={theme}
      language={language}
      flows={projectFlows}
      canRun={isOnline && canChatInProject}
      isOwner={isOwner && isOnline}
      onOpenFlow={(fid) => router.push(`/flows/${encodeURIComponent(fid)}` as Href)}
      onManageFlows={openSettingsSheet}
      onRunFlow={handleRunProjectFlow}
    />
  );

  const openChangedFile = (relPath: string) =>
    fileEditing.confirmLeaveIfDirty(() => {
      void openFileRelPath(relPath, false);
      if (!useWideSplit) setPhoneTab('files');
    });

  const renderTasksView = () => (
    <MobileProjectStudioTasksStage
      theme={theme}
      language={language}
      projectId={projectId}
      schedules={schedules}
      changes={changes}
      globalSchedules={globalSchedules}
      isOwner={isOwner}
      isFocused={isFocused}
      canEdit={canEdit}
      canRun={isOnline && canChatInProject}
      onApprove={handleApproveAutomation}
      onRunNow={handleRunScheduleNow}
      onNewSchedule={() => setScheduleEditorOpen(true)}
      onPushRoute={(href) => router.push(href)}
      onOpenChangedFile={openChangedFile}
      onOpenChangeConversation={(botId, sessionId) => openConversationTarget('bot', botId, sessionId)}
      onRefreshMetadata={refreshMetadata}
      onRefreshDir={refreshDir}
    />
  );

  useProjectScreenKeyboardShortcuts({
    isFocused,
    canChatInProject,
    useWideSplit,
    hasOpenedFile: Boolean(openedFile),
    onNewSession: () => void handleCreateFreshSession(),
    onFocusFiles: () => (useWideSplit ? setPadRailTab('files') : setPhoneTab('files')),
    onCloseOpenedFile: () => fileEditing.confirmLeaveIfDirty(() => setOpenedFile(null)),
  });

  return (
    <MobileProjectSecondaryLockScreen
      projectId={projectId}
      projectName={detail?.project.name ?? rosterSummary?.name ?? ''}
      enabled={Boolean(
        rosterSummary?.secondaryLock || detail?.project.secondaryLock || detail?.manifest?.secondaryLock,
      )}
      theme={theme}
      language={language}
      onBack={() => router.back()}
    >
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
        <MobileProjectDetailHeader
          theme={theme}
          language={language}
          detail={detail}
          pendingConsentCount={pendingConsentCount}
          useWideSplit={useWideSplit}
          showNewChat={canChatInProject && (useWideSplit || phoneTab === 'chat')}
          showTodayJournal={
            canEdit && isOnline && isMobileProjectJournalVisible(detail, rosterSummary?.dailyNoteEnabled)
          }
          showHistory={!useWideSplit && boundMembers.length > 0}
          showSettings={showSettings}
          hasMembers={boundMembers.length > 0}
          activeBot={activeBot}
          activeGroup={activeGroup}
          activeGroupMembers={activeGroupMembers}
          activeName={activeName}
          onBack={() => fileEditing.confirmLeaveIfDirty(() => router.back())}
          onSwitchProject={projects.length > 1 ? () => setProjectSwitcherOpen(true) : undefined}
          onOpenTodayJournal={() =>
            void runMobileOpenTodayJournal({
              projectId,
              detail,
              supportsV10,
              language,
              openOrCreateProjectJournal,
              createProjectEntry,
              refreshDir,
              openFileRelPath,
              onAfterOpen: () => {
                if (!useWideSplit) setPhoneTab('files');
              },
            })
          }
          onCreateFreshSession={() => void handleCreateFreshSession()}
          onOpenHistory={() => {
            setHistorySheetOpen(true);
            void refreshMetadata();
          }}
          onOpenSwitcher={() => setSwitcherOpen(true)}
          onOpenSettings={openSettingsSheet}
        />

        <MobileProjectOfflineBanner theme={theme} language={language} visible={!isOnline} />
        {draft && draft.projectId === projectId && canWriteOffline(draft, draft.projectId) && (
          <ProjectDraftEditor draft={draft} onClose={() => setDraft(undefined)} />
        )}

        {loading ? (
          <View style={styles.centerWrap}>
            <ActivityIndicator color={theme.colors.accent} />
          </View>
        ) : (
          <ProjectAdaptiveStage
            wide={useWideSplit}
            split={!!openedFile}
            chatWidth={padChatWidth}
            border={theme.colors.border}
            navigation={
              useWideSplit ? (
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
                  <PaneWidthProvider width={padRailWidth}>
                    <View style={styles.padSegMargin}>
                      <MobileSlidingSegmentedControl
                        theme={theme}
                        options={padRailOptions}
                        value={padRailTab}
                        onChange={(nextTab) => {
                          setPadRailTab(nextTab);
                          if (nextTab === 'files') void refreshDir();
                          else if (nextTab === 'history') void refreshMetadata();
                        }}
                      />
                    </View>
                    {padRailTab === 'files' ? (
                      renderFileBrowser(openedFile?.relPath)
                    ) : padRailTab === 'history' ? (
                      <MobileProjectConversationsList
                        theme={theme}
                        language={language}
                        conversations={enrichedConvs}
                        boundMembers={boundMembers}
                        activeSessionId={effectiveSessionId}
                        openedFileRelPath={openedFile?.relPath}
                        canManageSessions={canChatInProject}
                        canExportSessions={isOnline}
                        canSaveToNote={canEdit && isOnline}
                        onSelectConversation={(conv) =>
                          openConversationTarget(conv.kind, conv.entityId, conv.sessionId)
                        }
                        onSearchConversations={convActions.handleSearchProjectConversations}
                        onStop={convActions.handleStopConversation}
                        onTogglePin={convActions.handleTogglePinConversation}
                        onRename={convActions.handleRenameConversation}
                        onMarkRead={convActions.handleMarkConversationRead}
                        onCompact={convActions.handleCompactConversation}
                        onExport={convActions.handleExportConversation}
                        onSaveToNote={convActions.handleSaveConversationToNote}
                        onOpenInFullPage={convActions.handleOpenInFullPage}
                        onOpenRefFile={openProjectFileFromSheet}
                        onArchive={convActions.handleArchiveConversation}
                        onRestore={convActions.handleRestoreConversation}
                        onDelete={convActions.handleDeleteConversation}
                        onCleanupEmpty={convActions.handleCleanupEmptyConversations}
                      />
                    ) : padRailTab === 'flows' ? (
                      renderFlowsView()
                    ) : (
                      renderTasksView()
                    )}
                  </PaneWidthProvider>
                </View>
              ) : (
                <View style={[styles.phoneSegBar, { borderBottomColor: theme.colors.border }]}>
                  <MobileSlidingSegmentedControl
                    theme={theme}
                    options={phoneTabOptions}
                    value={phoneTab}
                    onChange={(nextTab) =>
                      fileEditing.confirmLeaveIfDirty(() => {
                        setPhoneTab(nextTab);
                        if (nextTab === 'files') void refreshDir();
                      })
                    }
                  />
                </View>
              )
            }
            viewer={openedFile && (useWideSplit || phoneTab === 'files') ? renderFileViewer(useWideSplit) : null}
            chat={(useWideSplit ? !openedFile || padShowSplitChat : phoneTab === 'chat') ? renderChatPane() : null}
            other={
              useWideSplit
                ? null
                : phoneTab === 'files' && !openedFile
                  ? renderFileBrowser()
                  : phoneTab === 'flows'
                    ? renderFlowsView()
                    : phoneTab === 'tasks'
                      ? renderTasksView()
                      : null
            }
          />
        )}

        <MobileProjectStudioOverlays
          theme={theme}
          language={language}
          activeHostId={activeHostId}
          cacheFence={cacheFence}
          relDir={relDir}
          projectId={projectId}
          detail={detail}
          isOwner={isOwner}
          isOnline={isOnline}
          supportsV2={supportsV2}
          supportsV3={supportsV3}
          canChatInProject={canChatInProject}
          savingFile={savingFile}
          bots={bots}
          groupChats={groupChats}
          flows={flows}
          projects={projects}
          boundMembers={boundMembers}
          activeEntity={activeEntity}
          allConvs={enrichedConvs}
          effectiveSessionId={effectiveSessionId}
          openedFile={openedFile}
          switcherOpen={switcherOpen}
          projectSwitcherOpen={projectSwitcherOpen}
          settingsOpen={settingsOpen}
          historySheetOpen={historySheetOpen}
          scheduleEditorOpen={scheduleEditorOpen}
          runInputFlow={runInputFlow}
          captureSheet={captureSheet}
          structuredCapture={structuredCapture}
          onCloseStructuredCapture={() => setStructuredCapture(null)}
          onStructuredCaptureSaved={(relPath) => {
            if (!useWideSplit) setPhoneTab('files');
            void openFileRelPath(relPath, false);
          }}
          entryMenuTarget={entryMenuTarget}
          entryDialog={entryDialog}
          conflictSheetProps={fileEditing.conflictSheetProps}
          onCloseSwitcher={() => setSwitcherOpen(false)}
          onSelectMember={(m) => {
            setActiveEntity({ kind: m.kind, id: m.id });
            setActiveSessionId(undefined);
            setSwitcherOpen(false);
          }}
          onCloseProjectSwitcher={() => setProjectSwitcherOpen(false)}
          onSelectProject={(nextId) =>
            fileEditing.confirmLeaveIfDirty(() => router.replace(`/projects/${encodeURIComponent(nextId)}` as Href))
          }
          onChangeCaptureText={(text) => setCaptureSheet((cur) => (cur ? { ...cur, text } : null))}
          onCloseCapture={() => setCaptureSheet(null)}
          onSubmitCapture={() => void submitCapture()}
          onCloseEntryMenu={() => setEntryMenuTarget(null)}
          onStartRename={(target) => setEntryDialog({ mode: 'rename', entry: target, value: target.name })}
          onStartMove={(target) =>
            setEntryDialog({
              mode: 'move',
              entry: target,
              value: target.relPath.includes('/') ? target.relPath.slice(0, target.relPath.lastIndexOf('/')) : '',
            })
          }
          onClearOpenedFile={() => setOpenedFile(null)}
          onChangeEntryDialog={setEntryDialog}
          onSubmitEntryDialog={submitEntryDialog}
          onCloseSettings={() => setSettingsOpen(false)}
          onCloseRunInputFlow={() => setRunInputFlow(null)}
          onCloseScheduleEditor={() => setScheduleEditorOpen(false)}
          onCloseHistorySheet={() => setHistorySheetOpen(false)}
          onSelectHistoryConversation={(conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
          onCreateFreshSession={() => void handleCreateFreshSession()}
          canEditFiles={canEdit}
          onAddFiles={canEdit ? handleAddProjectFiles : undefined}
          audioRecorderOpen={audioRecorderOpen}
          onOpenAudioRecorder={() => setAudioRecorderOpen(true)}
          onCloseAudioRecorder={() => setAudioRecorderOpen(false)}
          uploadingFiles={Boolean(uploadingProgress)}
          convActions={convActions}
          onOpenRefFile={openProjectFileFromSheet}
          onRefreshMetadata={refreshMetadata}
          onRefreshDir={refreshDir}
          onNavigateBack={() => router.back()}
          onPushRoute={(href) => router.push(href)}
        />
        {projectLocalPreviewOverlays}
      </SafeAreaView>
    </MobileProjectSecondaryLockScreen>
  );
}
