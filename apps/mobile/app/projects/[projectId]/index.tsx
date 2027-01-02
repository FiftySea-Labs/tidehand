import { canWriteOffline } from '../../../src/features/projects/projectWriteAccess';
import { ProjectSyncAction } from '../../../src/features/projects/quick-capture/OfflineProjectItems';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import { useProjectTopic } from '../../../src/features/projects/useProjectTopic';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSplitDetailRoot } from '../../../src/components/AdaptiveTabletShell';
import { useSafeBack } from '../../../src/features/navigation/safeNavigation';
import { buildProjectStudioScopeKey } from '../../../src/features/projects/projectStudioStore';
import {
  useProjectPhoneFileBridge,
  useWideProjectPreventRemove,
} from '../../../src/features/projects/useProjectPhoneFileBridge';
import { useMobileProjectLocalLinkPreview } from '../../../src/features/projects/MobileProjectLocalPreviewHost';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type { MobileFlowSummary } from '../../../src/features/flows/flowStore';
import { useProjectScreenKeyboardShortcuts } from '../../../src/features/projects/useProjectScreenKeyboardShortcuts';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import {
  buildMobileProjectHostPrincipalScope,
  suppressMobileProjectAutoResume,
} from '../../../src/features/projects/layout/projectPadLayoutStore';
import { useProjectPadWorkbench } from '../../../src/features/projects/layout/useProjectPadWorkbench';
import { useMobileProjectTreeAndTabsSync } from '../../../src/features/projects/navigation/useMobileProjectTreeAndTabsSync';
import type {
  MobileProjectPadRailTab as PadRailTab,
  MobileProjectPhoneTab as PhoneTab,
} from '../../../src/features/projects/MobileProjectNavigationStage';
import { useProjectConversationActions } from '../../../src/features/projects/useProjectConversationActions';
import { applyMobileFrontmatterPatch } from '../../../src/features/projects/MobileProjectFolderTable';
import { MobileProjectStudioOverlays } from '../../../src/features/projects/MobileProjectStudioOverlays';
import type { MobileStructuredCaptureState } from '../../../src/features/projects/MobileProjectStructuredCaptureModal';
import { MobileProjectStudioChatStage } from '../../../src/features/projects/MobileProjectStudioStages';
import {
  buildInitialMobileProjectDetail,
  buildMobileProjectTabOptions,
  dispatchMobileProjectQuickAction,
  isMobileProjectJournalVisible,
} from '../../../src/features/projects/useMobileProjectV10';
import { useProjectBatchOcrHandler } from '../../../src/features/projects/useProjectBatchOcrHandler';
import { useProjectV6Features } from '../../../src/features/projects/useProjectV6Features';
import {
  filterProjectQuickActionsByAcl,
  resolvePadProjectGeometry,
} from '../../../src/features/projects/projectLayoutAndAcl';
import { useProjectDetailContext } from '../../../src/features/projects/useProjectDetailContext';
import type { MobileProjectEntryDialogState } from '../../../src/features/projects/MobileProjectSheets';
import { MobileProjectFileBrowser } from '../../../src/features/projects/ProjectMobileViews';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectQuickAction,
  MobileProjectSchedulesSummary,
} from '../../../src/features/projects/projectClient';
import { projectDetailStyles as styles } from '../../../src/features/projects/projectDetailStyles';
import {
  useProjectFileOpener,
  useProjectSearchAndTags,
  useProjectStudioLoaders,
  useProjectViewerFrontmatterPatch,
} from '../../../src/features/projects/useProjectFileOpening';
import { useProjectLiveWatch } from '../../../src/features/projects/useProjectLiveWatch';
import { useProjectMediaDrop } from '../../../src/features/projects/useProjectMediaDrop';
import { MobileProjectSecondaryLockScreen } from '../../../src/features/projects/MobileProjectLockGate';
import { MobileProjectPrimaryStageDispatcher } from '../../../src/features/projects/workbench/MobileProjectPadStageSlots';
import { MobileProjectWorkbenchLayoutView } from '../../../src/features/projects/workbench/MobileProjectWorkbenchLayoutView';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { useProjectEntrySubmit } from '../../../src/features/projects/useProjectEntrySubmit';
import { useProjectDetailOperations } from '../../../src/features/projects/useProjectDetailOperations';
import { useProjectWikiResolver } from '../../../src/features/projects/useProjectWikiResolver';
import { useHostSessionStore, useRosterStore } from '../../../src/stores/remoteStores';
import { useProjectInitialSessionSync } from '../../../src/features/projects/useProjectInitialSessionSync';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

export default function ProjectDetailScreen() {
  useSplitDetailRoot();
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  // Revoke all local results synchronously, including open sheets and pending requests.
  const scopeKey = useHostSessionStore((s) =>
    buildProjectStudioScopeKey({
      demoMode: s.demoMode,
      hostId: s.activeHost?.hostId,
      principalId: s.effectiveAcl?.principalId,
      aclVersion: s.effectiveAcl?.aclVersion,
      projectId,
    }),
  );
  return <ProjectVisit key={scopeKey} scopeKey={scopeKey} />;
}

function ProjectVisit(props: { scopeKey: string }) {
  const { scopeKey } = props;
  const {
    projectId,
    file: initialFileParam,
    sessionId: initialSessionIdParam,
  } = useLocalSearchParams<{ projectId: string; file?: string; sessionId?: string }>();
  const router = useRouter();
  const safeBack = useSafeBack('/(tabs)/projects' as Href);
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
    startProjectWatch,
    getProjectWordCountSummary,
    listProjectTimeline,
    compileProjectExport,
    openOrCreateProjectJournal,
    runScheduleNow,
    startFlow,
  } = useRemoteActions();

  const [detail, setDetail] = useState<MobileProjectDetail | null>(() =>
    buildInitialMobileProjectDetail(useRosterStore.getState().projects.find((p) => p.id === projectId) ?? null),
  );
  const [activeEntity, setActiveEntity] = useState<{ kind: 'bot' | 'group'; id: string } | null>(() => {
    const initial = useRosterStore.getState().projects.find((p) => p.id === projectId);
    return initial ? { kind: 'bot', id: initial.leadBotId } : null;
  });
  const {
    language,
    effectiveAcl,
    hostCapabilities,
    activeHostId,
    hostOnlineEpoch,
    fsEventKey,
    bots,
    groupChats,
    projects,
    projectFsEvent,
    flows,
    projectFlows,
    canSwitchProject,
    globalSchedules,
    isOnline,
    canLoadProject,
    supportsV2,
    supportsV3,
    supportsV6,
    supportsV7,
    supportsV9,
    supportsV10,
    cacheFence,
    fenceKey,
    rosterSummary,
    perms,
    boundMembers,
    activeBot,
    activeGroup,
    activeGroupMembers,
    activeName,
  } = useProjectDetailContext(projectId, detail, activeEntity);
  const { canEdit, canChat: canChatInProject, showSettings, isOwner } = perms;
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const hostPrincipalScope = useMemo(
    () =>
      buildMobileProjectHostPrincipalScope({
        demoMode,
        hostId: activeHostId,
        principalId: effectiveAcl?.principalId,
      }),
    [activeHostId, demoMode, effectiveAcl?.principalId],
  );
  const { useWideSplit } = resolvePadProjectGeometry(adaptive.width);
  const [phoneTab, setPhoneTab] = useState<PhoneTab>('chat');
  const [padRailTab, setPadRailTab] = useState<PadRailTab>('files');
  const expandPadChatRef = useRef<() => void>(() => {});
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
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(initialSessionIdParam || undefined);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioRecorderOpen, setAudioRecorderOpen] = useState(false);
  const [entryMenuTarget, setEntryMenuTarget] = useState<MobileProjectFileEntry | null>(null);
  const [entryDialog, setEntryDialog] = useState<MobileProjectEntryDialogState>(null);
  const [captureSheet, setCaptureSheet] = useState<{ title: string; targetDir: string; text: string } | null>(null);
  const [structuredCapture, setStructuredCapture] = useState<MobileStructuredCaptureState | null>(null);
  const [focusDismissedFor, setFocusDismissedFor] = useState<string | undefined>();
  const [rolledOverHint, setRolledOverHint] = useState<{ sessionId: string; fromSessionId: string } | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [wideDocDirty, setWideDocDirty] = useState(false);
  const [loading, setLoading] = useState(() => !rosterSummary);
  const draftSetterRef = useRef<((value: string) => void) | null>(null);
  const metaSeqRef = useRef(0);
  const dirSeqRef = useRef(0);

  useProjectInitialSessionSync({
    initialSessionId: initialSessionIdParam,
    conversations: allConvs,
    onSelectSession: setActiveSessionId,
    onSelectEntity: setActiveEntity,
  });

  useEffect(() => {
    if (useWideSplit && openedFile) setPhoneTab('files');
  }, [openedFile, useWideSplit]);

  const { refreshMetadata, refreshDir, directoryState } = useProjectStudioLoaders({
    projectId,
    cacheFence,
    isOnline: canLoadProject,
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

  const searchResults = useProjectSearchAndTags({
    accessKey: JSON.stringify([activeHostId, effectiveAcl?.principalId, effectiveAcl?.aclVersion]),
    projectId,
    supportsV2,
    isOnline: canLoadProject,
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
    if (useWideSplit) expandPadChatRef.current();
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

  const rawOpenFileRelPath = useProjectFileOpener({
    projectId,
    activeHostId,
    cacheFence,
    detail,
    isOnline: canLoadProject,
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
  const handleAskAiPrompt = useCallback(
    (prompt: string) => {
      if (useWideSplit) expandPadChatRef.current();
      else setPhoneTab('chat');
      setTimeout(() => draftSetterRef.current?.(prompt), 40);
    },
    [useWideSplit],
  );
  const openConversationTarget = useCallback(
    (kind: 'bot' | 'group', entityId: string, sessionId: string) => {
      setActiveEntity({ kind, id: entityId });
      setActiveSessionId(sessionId);
      if (useWideSplit) expandPadChatRef.current();
      else setPhoneTab('chat');
    },
    [useWideSplit],
  );
  const fileBridgeCallbacksRef = useRef({
    refreshDirAndTree: async () => {},
    handleEntryRelocated: (_o: string, _n: string) => {},
    handleEntryDeleted: (_r: string) => {},
  });
  const phoneFileBridge = useProjectPhoneFileBridge({
    scopeKey,
    projectId,
    useWideSplit,
    isFocused,
    detail,
    activeEntity,
    openedFile,
    openedOffline,
    relatedConvs,
    backlinks,
    rawOpenFileRelPath,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
    setRelDir,
    setPhoneTab,
    onAskAiFromFile: handleAskAiPrompt,
    onSelectConversationFromFile: (conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId),
    onRefreshDirFromFile: () => fileBridgeCallbacksRef.current.refreshDirAndTree(),
    onEntryRelocatedFromFile: (oldRel, newRel) => fileBridgeCallbacksRef.current.handleEntryRelocated(oldRel, newRel),
    onEntryDeletedFromFile: (rel) => fileBridgeCallbacksRef.current.handleEntryDeleted(rel),
  });
  const openFileRelPath = phoneFileBridge.openFileForViewport;
  const fileEditingRef = useRef<{ confirmLeaveIfDirty: (proceed: () => void) => void }>({
    confirmLeaveIfDirty: (fn) => fn(),
  });
  const openProjectFileFromSheet = useCallback(
    (relPath: string) => {
      setHistorySheetOpen(false);
      fileEditingRef.current.confirmLeaveIfDirty(() => {
        void openFileRelPath(relPath);
      });
    },
    [openFileRelPath],
  );

  const convActions = useProjectConversationActions({
    projectId,
    interaction: JSON.stringify([openedFile?.relPath, phoneTab, padRailTab, isFocused, isOnline, focusDismissedFor]),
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
  const { effectiveSessionId, currentConvMeta, handleCreateFreshSession } = convActions;

  const openedInitialFileRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!projectId || !initialFileParam || openedInitialFileRef.current === `${projectId}:${initialFileParam}`) return;
    openedInitialFileRef.current = `${projectId}:${initialFileParam}`;
    void openFileRelPath(initialFileParam, false);
  }, [initialFileParam, openFileRelPath, projectId]);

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
    if (projectId && detail) setSettingsOpen(true);
  }, [detail, projectId]);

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
  fileEditingRef.current = fileEditing;

  const markBypassWidePreventRemove = useWideProjectPreventRemove({
    enabled: useWideSplit && wideDocDirty,
    confirmLeaveIfDirty: fileEditing.confirmLeaveIfDirty,
  });

  const treeSync = useMobileProjectTreeAndTabsSync({
    useWideSplit,
    canLoadProject,
    activeHostId,
    fenceKey,
    projectId,
    fileFilter,
    fileSort,
    dirData,
    openedFile,
    entryMenuTarget,
    projectFsEvent,
    listProjectDir,
    refreshDir,
    openFileRelPath,
    setOpenedFile,
    setPadRailTab,
    setPhoneTab,
    setRelDir,
    setEntryDialog,
    setEditorDirty: fileEditing.setEditorDirty,
    confirmLeaveIfDirty: fileEditing.confirmLeaveIfDirty,
  });
  fileBridgeCallbacksRef.current = {
    refreshDirAndTree: treeSync.refreshDirAndTree,
    handleEntryRelocated: treeSync.handleEntryRelocated,
    handleEntryDeleted: treeSync.handleEntryDeleted,
  };

  const hasActiveStageTarget = Boolean(openedFile || (useWideSplit && treeSync.stageFolderRelDir !== null));
  const padWorkbench = useProjectPadWorkbench({
    pinScopeKey: treeSync.pinScopeKey,
    hostPrincipalScope,
    projectId,
    isProjectUnarchived: Boolean(detail ? !detail.project.archived : rosterSummary ? !rosterSummary.archived : false),
    isFocused,
    viewportWidth: adaptive.width,
    canChatInProject,
    hasActiveStageTarget,
    hasSecondaryDoc: Boolean(treeSync.tabsCtrl.secondaryRelPath),
    enrichedConvs: convActions.enrichedConvs,
    activeEntity,
    effectiveSessionId,
  });
  expandPadChatRef.current = padWorkbench.expandChat;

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
    refreshDir: treeSync.refreshDirAndTree,
    openFileRelPath,
    onEntryRelocated: treeSync.handleEntryRelocated,
  });

  const handleSelectFile = useCallback(
    (entry: MobileProjectFileEntry) => {
      padWorkbench.closeRailDrawer();
      treeSync.setStageFolderRelDir(null);
      void openFileRelPath(entry.relPath, false);
    },
    [openFileRelPath, padWorkbench, treeSync],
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
    onSwitchToFilesTab: () => {},
    onOpenPhonePdf: (targetRel, page) => {
      phoneFileBridge.pushPhoneProjectFile(targetRel, { targetPage: page });
    },
    openFileRelPath,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    downloadProjectFile,
    refreshDir: treeSync.refreshDirAndTree,
  });

  const focusCandidateRelPath =
    openedFile?.relPath ?? (!useWideSplit ? phoneFileBridge.phoneChatFocusRelPath : undefined);
  const activeFocusRelPath =
    focusCandidateRelPath && focusDismissedFor !== focusCandidateRelPath ? focusCandidateRelPath : undefined;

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
        onExpandPadChat: padWorkbench.expandChat,
        setPhoneTab,
        setPadRailTab,
        setPadTopTab: padWorkbench.setPadTopTab,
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
      padWorkbench.expandChat,
      padWorkbench.setPadTopTab,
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

  const { phoneTabOptions, padTopTabOptions, padRailOptions } = useMemo(
    () => buildMobileProjectTabOptions(language, pendingConsentCount, supportsV10),
    [language, pendingConsentCount, supportsV10],
  );

  const { nudge, dismissTopic } = useProjectTopic(
    currentConvMeta,
    isOnline && canChatInProject ? activeFocusRelPath : undefined,
  );

  const {
    handleOpenProjectLocalPath,
    lineJump,
    triggerLineJump,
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
    onOpenPhoneFile: ({ file, relatedConvs: relConvs, backlinks: links, offline, lineStart, lineEnd }) => {
      phoneFileBridge.pushPhoneProjectFile(file.relPath, {
        targetLine: lineStart,
        targetLineEnd: lineEnd,
        preloaded: { file, relatedConvs: relConvs, backlinks: links, offline },
      });
    },
    onOpenAmbiguousPhoneFile: (relPath, lineStart, lineEnd) => {
      phoneFileBridge.pushPhoneProjectFile(relPath, { targetLine: lineStart, targetLineEnd: lineEnd });
    },
  });

  const handleOpenFileAtLine = useCallback(
    (relPath: string, lineNumber?: number) => {
      padWorkbench.closeRailDrawer();
      treeSync.setStageFolderRelDir(null);
      fileEditing.confirmLeaveIfDirty(() => {
        void openFileRelPath(relPath, false).then((ok) => {
          if (ok && lineNumber && lineNumber >= 1) {
            triggerLineJump(relPath, lineNumber);
          }
        });
      });
    },
    [fileEditing, openFileRelPath, padWorkbench, treeSync, triggerLineJump],
  );

  const renderChatPaneWithHeader = (headerSlot?: ReactNode) => (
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
      nudge={nudge}
      showRolloverNotice={showRolloverNotice}
      rolloverFromSessionId={rolloverFromSessionId}
      headerSlot={headerSlot}
      onTriggerAction={handleQuickAction}
      onDismissFocus={(relPath) => {
        setFocusDismissedFor(relPath);
        phoneFileBridge.clearPhoneChatFocus();
      }}
      onAcceptNudge={async () => {
        if (await handleCreateFreshSession()) dismissTopic();
      }}
      onDismissNudge={dismissTopic}
      onViewPreviousRollover={setActiveSessionId}
      onOpenPinnedFile={(relPath) =>
        fileEditing.confirmLeaveIfDirty(() => {
          void openFileRelPath(relPath, false);
        })
      }
      onSessionResolved={handleSessionResolved}
      onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
      onOpenLocalPath={handleOpenProjectLocalPath}
      onRegisterDraftSetter={(setter) => {
        draftSetterRef.current = setter;
      }}
    />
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
      fenceKey={fenceKey}
      useTree={useWideSplit}
      tree={treeSync.tree}
      pinnedDirs={treeSync.verifiedPinnedDirs}
      rootPinnedFiles={treeSync.rootPinnedFiles}
      immutableDirs={detail?.manifest?.immutableDirs}
      relDir={relDir}
      dirData={dirData?.relDir === relDir ? dirData : null}
      directoryState={directoryState}
      onRetryDirectory={refreshDir}
      syncAction={<ProjectSyncAction fence={cacheFence} project={rosterSummary} online={isOnline} />}
      selectedRelPath={selectedPath}
      filter={fileFilter}
      sort={fileSort}
      searchQuery={searchQuery}
      {...searchResults}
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

  const dailyJournalVisible = isMobileProjectJournalVisible(detail, rosterSummary?.dailyNoteEnabled);

  const renderStagePrimary = (wide: boolean) => (
    <MobileProjectPrimaryStageDispatcher
      wide={wide}
      theme={theme}
      language={language}
      activeHostId={activeHostId}
      fenceKey={fenceKey}
      cacheFence={cacheFence}
      projectId={projectId}
      detail={detail}
      openedFile={openedFile}
      openedOffline={openedOffline}
      dailyJournalVisible={dailyJournalVisible}
      activeName={activeName}
      activeBot={activeBot}
      activeGroup={activeGroup}
      activeGroupMembers={activeGroupMembers}
      projectFsEvent={projectFsEvent}
      backlinks={backlinks}
      relatedConvs={relatedConvs}
      perms={{ canEdit, canChatInProject, isOwner, isOnline, isFocused }}
      caps={{ supportsV2, supportsV6, supportsV7, supportsV9, supportsV10 }}
      savingFile={savingFile}
      pdfJump={pdfJump}
      lineJump={lineJump}
      padWorkbench={padWorkbench}
      treeSync={treeSync}
      fileEditing={fileEditing}
      listProjectDir={listProjectDir}
      openFileRelPath={openFileRelPath}
      setOpenedFile={setOpenedFile}
      setWideDocDirty={setWideDocDirty}
      onSelectFile={handleSelectFile}
      onOpenFileAtLine={handleOpenFileAtLine}
      onReloadOpenedFile={handleReloadOpenedFile}
      onAskAiPrompt={handleAskAiPrompt}
      onViewerPatchFrontmatter={handleViewerPatchFrontmatter}
      onTablePatchFrontmatter={handleTablePatchFrontmatter}
      onCompileShare={handleCompileShare}
      onLoadThumb={handleLoadProjectThumb}
      onLoadTimeline={handleLoadProjectTimeline}
      onCreateDailyForDate={handleCreateDailyForDate}
      onBatchOcrImages={onBatchOcrImages}
      onDownloadProjectPdf={handleDownloadProjectPdf}
      onReadCompanionNotes={handleReadCompanionNotes}
      onSaveCompanionNotes={handleSaveCompanionNotes}
      onOpenPdfCitation={handleOpenPdfCitation}
      onOpenWikiLink={handleOpenWikiLink}
      onOpenConversationTarget={openConversationTarget}
    />
  );

  useProjectScreenKeyboardShortcuts({
    isFocused,
    canChatInProject,
    useWideSplit,
    hasOpenedFile: Boolean(openedFile),
    canHistoryBack: treeSync.tabsCtrl.canGoBack,
    canHistoryForward: treeSync.tabsCtrl.canGoForward,
    onNewSession: () => void handleCreateFreshSession(),
    onFocusFiles: () => (useWideSplit ? setPadRailTab('files') : setPhoneTab('files')),
    onOpenQuickSearch: () => padWorkbench.openQuickSearch(),
    onToggleLeftRail: padWorkbench.toggleLeftRail,
    onCloseOpenedFile: treeSync.handleCloseActiveDoc,
    onHistoryBack: treeSync.handleHistoryBack,
    onHistoryForward: treeSync.handleHistoryForward,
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
      onBack={() => {
        if (useWideSplit) suppressMobileProjectAutoResume(hostPrincipalScope);
        safeBack();
      }}
    >
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
        <MobileProjectWorkbenchLayoutView
          loading={loading}
          theme={theme}
          language={language}
          projectId={projectId}
          hostPrincipalScope={hostPrincipalScope}
          detail={detail}
          pendingConsentCount={pendingConsentCount}
          useWideSplit={useWideSplit}
          viewportWidth={adaptive.width}
          hasActiveStageTarget={hasActiveStageTarget}
          dailyJournalVisible={dailyJournalVisible}
          canLoadProject={canLoadProject}
          canEdit={canEdit}
          canChatInProject={canChatInProject}
          canSwitchProject={canSwitchProject}
          showSettings={showSettings}
          isOwner={isOwner}
          isFocused={isFocused}
          isOnline={isOnline}
          supportsV2={supportsV2}
          supportsV10={supportsV10}
          relDir={relDir}
          openedFile={openedFile}
          projectFlows={projectFlows}
          schedules={schedules}
          changes={changes}
          globalSchedules={globalSchedules}
          projectFsRevision={projectFsEvent?.revision}
          topTags={searchResults.topTags}
          draft={draft}
          setDraft={setDraft}
          phoneTab={phoneTab}
          padRailTab={padRailTab}
          phoneTabOptions={phoneTabOptions}
          padTopTabOptions={padTopTabOptions}
          padRailOptions={padRailOptions}
          allConvs={allConvs}
          bots={bots}
          groupChats={groupChats}
          boundMembers={boundMembers}
          activeEntity={activeEntity}
          activeBot={activeBot}
          activeGroup={activeGroup}
          activeGroupMembers={activeGroupMembers}
          activeName={activeName}
          effectiveSessionId={effectiveSessionId}
          padWorkbench={padWorkbench}
          treeSync={treeSync}
          fileEditing={fileEditing}
          convActions={convActions}
          openOrCreateProjectJournal={openOrCreateProjectJournal}
          createProjectEntry={createProjectEntry}
          openFileRelPath={openFileRelPath}
          onChangePadRailTab={(nextTab) => {
            setPadRailTab(nextTab);
            if (nextTab === 'files') void treeSync.refreshDirAndTree();
            else if (nextTab === 'history') void refreshMetadata();
          }}
          onChangePhoneTab={(nextTab) =>
            fileEditing.confirmLeaveIfDirty(() => {
              setPhoneTab(nextTab);
              if (nextTab === 'files') void treeSync.refreshDirAndTree();
            })
          }
          onSelectMember={(m) => {
            setActiveEntity({ kind: m.kind, id: m.id });
            setActiveSessionId(undefined);
          }}
          onSelectSession={setActiveSessionId}
          onCreateFreshSession={() => void handleCreateFreshSession()}
          onOpenHistorySheet={() => {
            setHistorySheetOpen(true);
            void refreshMetadata();
          }}
          onOpenMemberSwitcher={() => setSwitcherOpen(true)}
          onOpenProjectSwitcher={() => setProjectSwitcherOpen(true)}
          onOpenSettings={openSettingsSheet}
          onNavigateBack={() => {
            markBypassWidePreventRemove();
            safeBack();
          }}
          onOpenFileAtLine={handleOpenFileAtLine}
          onOpenRefFile={openProjectFileFromSheet}
          onSelectConversation={(conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
          onRunProjectFlow={handleRunProjectFlow}
          onApproveAutomation={handleApproveAutomation}
          onRunScheduleNow={handleRunScheduleNow}
          onOpenNewSchedule={() => setScheduleEditorOpen(true)}
          onPushRoute={(href) => router.push(href)}
          onRefreshMetadata={refreshMetadata}
          onRefreshDir={refreshDir}
          renderFileBrowser={renderFileBrowser}
          renderStagePrimary={renderStagePrimary}
          renderChatPaneWithHeader={renderChatPaneWithHeader}
        />

        <MobileProjectStudioOverlays
          theme={theme}
          language={language}
          activeHostId={activeHostId}
          hostPrincipalScope={hostPrincipalScope}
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
          allConvs={allConvs}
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
          onStructuredCaptureSaved={(relPath) =>
            fileEditing.confirmLeaveIfDirty(() => void openFileRelPath(relPath, false))
          }
          entryMenuTarget={entryMenuTarget}
          isEntryMenuTargetPinned={treeSync.isEntryMenuTargetPinned}
          useWideSplit={useWideSplit}
          onTogglePinDir={treeSync.toggleDirPin}
          onOpenFolderView={treeSync.handleOpenEntryFolderView}
          onCreateInFolder={treeSync.handleCreateInFolder}
          onEntryDeleted={treeSync.handleEntryDeleted}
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
            fileEditing.confirmLeaveIfDirty(() => {
              markBypassWidePreventRemove();
              router.replace(`/projects/${encodeURIComponent(nextId)}` as Href);
            })
          }
          onOpenAllProjectsOverview={() => {
            setProjectSwitcherOpen(false);
            fileEditing.confirmLeaveIfDirty(() => {
              suppressMobileProjectAutoResume(hostPrincipalScope);
              markBypassWidePreventRemove();
              router.replace('/(tabs)/projects' as Href);
            });
          }}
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
          onRefreshDir={treeSync.refreshDirAndTree}
          onNavigateBack={() => {
            if (useWideSplit) suppressMobileProjectAutoResume(hostPrincipalScope);
            markBypassWidePreventRemove();
            safeBack();
          }}
          onPushRoute={(href) => router.push(href)}
        />
        {projectLocalPreviewOverlays}
      </SafeAreaView>
    </MobileProjectSecondaryLockScreen>
  );
}
