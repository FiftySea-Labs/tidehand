import type { StructuredContextRef } from '@tidehand/composer-kit';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { PaneWidthProvider, useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type { MobileFlowSummary } from '../../../src/features/flows/flowStore';
import { useProjectScreenKeyboardShortcuts } from '../../../src/features/projects/useProjectScreenKeyboardShortcuts';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import { MobileProjectConversationsList } from '../../../src/features/projects/MobileProjectConversationsSheet';
import { MobileProjectDetailHeader } from '../../../src/features/projects/MobileProjectDetailHeader';
import { useProjectConversationActions } from '../../../src/features/projects/useProjectConversationActions';
import { applyMobileFrontmatterPatch } from '../../../src/features/projects/MobileProjectFolderTable';
import { MobileSlidingSegmentedControl } from '../../../src/features/projects/MobileProjectPrimitives';
import { MobileProjectStudioOverlays } from '../../../src/features/projects/MobileProjectStudioOverlays';
import {
  MobileProjectStudioChatStage,
  MobileProjectStudioTasksStage,
  MobileProjectStudioViewerStage,
} from '../../../src/features/projects/MobileProjectStudioStages';
import { hostSupportsProjectsV3 } from '../../../src/features/projects/projectV3Client';
import { hostSupportsProjectsV6 } from '../../../src/features/projects/projectV6Client';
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
import { resolveProjectQuickActionDispatch } from '../../../src/features/projects/useProjectQuickActions';
import { useProjectLiveWatch } from '../../../src/features/projects/useProjectLiveWatch';
import { useProjectMediaDrop } from '../../../src/features/projects/useProjectMediaDrop';
import { MobileProjectSecondaryLockScreen } from '../../../src/features/projects/MobileProjectLockGate';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { executeMobileProjectEntryDialog } from '../../../src/features/projects/projectEntrySubmit';
import { useProjectDetailOperations } from '../../../src/features/projects/useProjectDetailOperations';
import { useProjectWikiResolver } from '../../../src/features/projects/useProjectWikiResolver';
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
    runScheduleNow,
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
  const supportsV6 = hostSupportsProjectsV6(hostCapabilities);
  const supportsV3 = hostSupportsProjectsV3(hostCapabilities);
  const supportsV7 = hostCapabilities.has('projects-v7');
  const supportsV9 = hostCapabilities.has('projects-v9');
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
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioRecorderOpen, setAudioRecorderOpen] = useState(false);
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
  const pendingGroupDispatchRef = useRef<
    { mode: 'parallel' | 'sequential'; groupId?: string; armedAtSessionId?: string } | undefined
  >(undefined);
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
    pendingGroupDispatchRef.current = undefined;
    setActiveEntity(rosterSummary ? { kind: 'bot', id: rosterSummary.leadBotId } : null);
  }, [projectId, rosterSummary]);

  const prevWideTierRef = useRef(padGeo.shouldDefaultSplitChat);
  useEffect(() => {
    if (prevWideTierRef.current && !padGeo.shouldDefaultSplitChat && openedFile) setPadShowSplitChat(false);
    prevWideTierRef.current = padGeo.shouldDefaultSplitChat;
  }, [openedFile, padGeo.shouldDefaultSplitChat]);

  const { refreshMetadata, refreshDir } = useProjectStudioLoaders({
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

  useEffect(() => void refreshMetadata(), [refreshMetadata]);
  useEffect(() => void refreshDir(), [refreshDir]);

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
      }),
    [detail?.remoteGrantMode, effectiveAcl, isOnline, projectId, rosterSummary?.remoteGrantMode],
  );
  const { canEdit, canChat: canChatInProject, showSettings } = perms;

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

  const submitEntryDialog = useCallback(async () => {
    if (!projectId || !entryDialog) return;
    const cur = entryDialog;
    if (cur.mode !== 'move' && !(cur.mode === 'create' && cur.templateId) && !cur.value.trim()) return;
    setEntryDialog(null);
    try {
      const outcome = await executeMobileProjectEntryDialog({
        projectId,
        relDir,
        dialog: cur,
        createProjectEntry,
        renameProjectEntry,
        moveProjectEntry,
      });
      await refreshDir();
      if (outcome?.createdRelPath && outcome.createdKind === 'file')
        void openFileRelPath(outcome.createdRelPath, false);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [
    createProjectEntry,
    entryDialog,
    language,
    moveProjectEntry,
    openFileRelPath,
    projectId,
    refreshDir,
    relDir,
    renameProjectEntry,
  ]);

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
        if (dispatch.flowId && isOnline) {
          void handleRunProjectFlow(dispatch.flowId);
          return;
        }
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
      const targetGroupId =
        dispatch.targetEntity?.kind === 'group'
          ? dispatch.targetEntity.id
          : activeEntity?.kind === 'group'
            ? activeEntity.id
            : undefined;
      pendingGroupDispatchRef.current = dispatch.dispatchMode
        ? { mode: dispatch.dispatchMode, groupId: targetGroupId }
        : undefined;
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
      handleRunProjectFlow,
      isOnline,
      projectFlows,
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

  useEffect(() => {
    const pending = pendingGroupDispatchRef.current;
    if (!pending) return;
    if (
      activeEntity?.kind !== 'group' ||
      (pending.groupId && activeEntity.id !== pending.groupId) ||
      (effectiveSessionId && pending.armedAtSessionId && effectiveSessionId !== pending.armedAtSessionId)
    ) {
      pendingGroupDispatchRef.current = undefined;
    } else if (effectiveSessionId && !pending.armedAtSessionId) {
      pendingGroupDispatchRef.current = { ...pending, armedAtSessionId: effectiveSessionId };
    }
  }, [activeEntity?.id, activeEntity?.kind, effectiveSessionId]);

  const handleGroupDraftCleared = useCallback(() => {
    pendingGroupDispatchRef.current = undefined;
  }, []);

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
      onRegisterDraftSetter={(setter) => {
        draftSetterRef.current = setter;
      }}
      consumeDispatchModeOverride={() => {
        const next = pendingGroupDispatchRef.current?.mode;
        pendingGroupDispatchRef.current = undefined;
        return next;
      }}
      onDraftCleared={handleGroupDraftCleared}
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
      language,
      getProjectWordCountSummary,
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

  const renderFileBrowser = (selectedPath?: string) => (
    <MobileProjectFileBrowser
      theme={theme}
      language={language}
      projectId={projectId}
      fenceKey={`${activeHost?.hostId || 'default'}:${cacheFence?.principalId ?? 'owner'}:${cacheFence?.aclVersion ?? 0}`}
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
      supportsV6={supportsV6 && isOnline}
      wordCountSummary={wordCountSummary}
      defaultFolderView={activeDirDefaultView}
      dailyNotePathTemplate={detail?.manifest?.dailyNote?.pathTemplate}
      canEdit={canEdit}
      canAddFiles={canEdit}
      isOwner={Boolean(effectiveAcl?.isOwner)}
      uploadingProgress={uploadingProgress}
      onFilterChange={setFileFilter}
      onSortToggle={() => setFileSort((s) => (s === 'name' ? 'recent' : 'name'))}
      onSearchChange={setSearchQuery}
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
        isOwner={Boolean(effectiveAcl?.isOwner)}
        isFocused={isFocused}
        wide={wide}
        saving={savingFile}
        resetEditSeq={fileEditing.resetEditSeq}
        pdfJump={pdfJump}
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
      isOwner={Boolean(effectiveAcl?.isOwner) && isOnline}
      onOpenFlow={(fid) => router.push(`/flows/${encodeURIComponent(fid)}` as Href)}
      onManageFlows={openSettingsSheet}
      onRunFlow={handleRunProjectFlow}
    />
  );

  const renderTasksView = () => (
    <MobileProjectStudioTasksStage
      theme={theme}
      language={language}
      projectId={projectId}
      schedules={schedules}
      changes={changes}
      globalSchedules={globalSchedules}
      isOwner={Boolean(effectiveAcl?.isOwner)}
      isFocused={isFocused}
      canEdit={canEdit}
      canRun={isOnline && canChatInProject}
      onApprove={handleApproveAutomation}
      onRunNow={handleRunScheduleNow}
      onNewSchedule={() => setScheduleEditorOpen(true)}
      onPushRoute={(href) => router.push(href)}
      onOpenChangedFile={(relPath) => {
        fileEditing.confirmLeaveIfDirty(() => {
          void openFileRelPath(relPath, false);
          if (!useWideSplit) setPhoneTab('files');
        });
      }}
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

  const rosterProject = projects.find((p) => p.id === projectId);

  return (
    <MobileProjectSecondaryLockScreen
      projectId={projectId}
      projectName={detail?.project.name ?? rosterProject?.name ?? ''}
      enabled={Boolean(
        rosterProject?.secondaryLock || detail?.project.secondaryLock || detail?.manifest?.secondaryLock,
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
          onOpenHistory={() => {
            setHistorySheetOpen(true);
            void refreshMetadata();
          }}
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
              <PaneWidthProvider width={padRailWidth}>
                <View style={styles.padSegMargin}>
                  <MobileSlidingSegmentedControl
                    theme={theme}
                    options={padRailOptions}
                    value={padRailTab}
                    onChange={(nextTab) => {
                      setPadRailTab(nextTab);
                      if (nextTab === 'history') void refreshMetadata();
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
                    onSelectConversation={(conv) => openConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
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
            {phoneTab === 'flows' ? renderFlowsView() : null}
            {phoneTab === 'tasks' ? renderTasksView() : null}
          </View>
        )}

        <MobileProjectStudioOverlays
          theme={theme}
          language={language}
          activeHostId={activeHostId}
          cacheFence={cacheFence}
          relDir={relDir}
          projectId={projectId}
          detail={detail}
          isOwner={Boolean(effectiveAcl?.isOwner)}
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
          onSubmitEntryDialog={() => void submitEntryDialog()}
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
      </SafeAreaView>
    </MobileProjectSecondaryLockScreen>
  );
}
