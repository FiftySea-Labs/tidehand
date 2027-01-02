import { useFocusEffect, useIsFocused, useNavigation, usePreventRemove } from '@react-navigation/native';
import { type Href, Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import {
  buildProjectFileHref,
  resolveProjectFileNavigationMode,
  useGuardedPush,
  useSafeBack,
} from '../../../src/features/navigation/safeNavigation';
import { MobileConflictSheet } from '../../../src/features/projects/editor/MobileConflictSheet';
import { useMobileProjectFileEditing } from '../../../src/features/projects/editor/useMobileProjectFileEditing';
import { MobileProjectOfflineBanner } from '../../../src/features/projects/MobileProjectDetailHeader';
import { MobileProjectSecondaryLockScreen } from '../../../src/features/projects/MobileProjectLockGate';
import {
  MobileProjectModals,
  type MobileProjectEntryDialogState,
} from '../../../src/features/projects/MobileProjectSheets';
import { MobileProjectStudioViewerStage } from '../../../src/features/projects/MobileProjectStudioStages';
import {
  hostSupportsProjectsV2,
  type MobileProjectBacklinkEntry,
  type MobileProjectConversationSummary,
  type MobileProjectDetail,
  type MobileProjectFileReadResult,
} from '../../../src/features/projects/projectClient';
import {
  resolveMobileProjectPermissions,
  resolvePadProjectGeometry,
} from '../../../src/features/projects/projectLayoutAndAcl';
import { resolveProjectCacheFence } from '../../../src/features/projects/projectOfflineCache';
import { buildProjectStudioScopeKey, useProjectStudioStore } from '../../../src/features/projects/projectStudioStore';
import {
  useProjectFileOpener,
  useProjectViewerFrontmatterPatch,
} from '../../../src/features/projects/useProjectFileOpening';
import { useProjectLiveWatch } from '../../../src/features/projects/useProjectLiveWatch';
import { useProjectPdfCitations } from '../../../src/features/projects/useProjectPdfCitations';
import { useProjectEntrySubmit } from '../../../src/features/projects/useProjectEntrySubmit';
import { useProjectWikiResolver } from '../../../src/features/projects/useProjectWikiResolver';
import {
  useProjectActiveGroupMembers,
  useProjectBoundMembers,
} from '../../../src/features/projects/useProjectInitialSessionSync';
import {
  buildInitialMobileProjectDetail,
  isMobileProjectJournalVisible,
} from '../../../src/features/projects/useMobileProjectV10';
import { tMobile } from '../../../src/i18n';
import { makeProjectFsEventKey, useHostSessionStore, useRosterStore } from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

function parsePositiveIntParam(raw: string | string[] | undefined): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseSingleStringParam(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : '';
}

const FILE_SCREEN_OPTIONS = {
  headerShown: false,
  gestureEnabled: true,
  // Keep left-edge interactive pop active while preventing iOS 26+ full-screen
  // horizontal swipes from colliding with tables, code blocks, PDFs, or text selection.
  fullScreenGestureEnabled: false,
  keyboardHandlingEnabled: true,
} as const;

export default function ProjectFileScreen() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const scopeKey = useHostSessionStore((s) =>
    buildProjectStudioScopeKey({
      demoMode: s.demoMode,
      hostId: s.activeHost?.hostId,
      principalId: s.effectiveAcl?.principalId,
      aclVersion: s.effectiveAcl?.aclVersion,
      projectId,
    }),
  );
  return (
    <>
      <Stack.Screen options={FILE_SCREEN_OPTIONS} />
      <ProjectFileVisit key={scopeKey} scopeKey={scopeKey} />
    </>
  );
}

function ProjectFileVisit(props: { scopeKey: string }) {
  const { scopeKey } = props;
  const params = useLocalSearchParams<{
    projectId: string;
    relPath?: string;
    createNotes?: string;
    focusNew?: string;
    targetPage?: string;
    targetLine?: string;
    targetLineEnd?: string;
    stackDepth?: string;
  }>();
  const projectId = params.projectId;
  const relPath = parseSingleStringParam(params.relPath);
  const createNotes = parseSingleStringParam(params.createNotes) === '1';
  const focusNew = parseSingleStringParam(params.focusNew) === '1';
  const initialTargetPage = parsePositiveIntParam(params.targetPage);
  const initialTargetLine = parsePositiveIntParam(params.targetLine);
  const initialTargetLineEnd = parsePositiveIntParam(params.targetLineEnd);
  const stackDepth = parsePositiveIntParam(params.stackDepth) ?? 1;

  const router = useRouter();
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { useWideSplit } = resolvePadProjectGeometry(adaptive.width);
  const guardedPush = useGuardedPush();
  const projectRootHref = (projectId ? `/projects/${encodeURIComponent(projectId)}` : '/(tabs)/projects') as Href;
  const safeBack = useSafeBack(projectRootHref);

  const {
    getProject,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    patchProjectFrontmatter,
    updateProjectFrontmatter,
    createProjectEntry,
    downloadProjectFile,
    renameProjectEntry,
    moveProjectEntry,
    saveProjectAsset,
    searchProject,
    listProjectBacklinks,
    listProjectConversations,
    startProjectWatch,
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

  const isOnline = connectionState.kind === 'online';
  const canLoadProject = isOnline || demoMode;
  const supportsV2 = hostSupportsProjectsV2(hostCapabilities);
  const supportsV7 = hostCapabilities.has('projects-v7');
  const supportsV9 = hostCapabilities.has('projects-v9');
  const cacheFence = useMemo(
    () => (demoMode ? null : resolveProjectCacheFence(activeHost?.hostId, effectiveAcl)),
    [activeHost?.hostId, effectiveAcl, demoMode],
  );
  const rosterSummary = useMemo(() => projects.find((p) => p.id === projectId) ?? null, [projectId, projects]);

  const acquireScope = useProjectStudioStore((s) => s.acquireScope);
  const releaseScope = useProjectStudioStore((s) => s.releaseScope);
  const cacheFileInStore = useProjectStudioStore((s) => s.cacheFile);
  const setStoreDetail = useProjectStudioStore((s) => s.setDetail);
  const setStoreActiveRelPath = useProjectStudioStore((s) => s.setActiveRelPath);
  const emitIntent = useProjectStudioStore((s) => s.emitIntent);
  const bumpRefreshDir = useProjectStudioStore((s) => s.bumpRefreshDir);
  const bucket = useProjectStudioStore((s) => s.buckets[scopeKey]);

  useEffect(() => {
    acquireScope(scopeKey);
    return () => releaseScope(scopeKey);
  }, [acquireScope, releaseScope, scopeKey]);

  const cachedEntry = relPath ? bucket?.filesByRelPath[relPath] : undefined;
  const [detail, setDetail] = useState<MobileProjectDetail | null>(
    () => bucket?.detail ?? buildInitialMobileProjectDetail(rosterSummary),
  );
  const [openedFile, setOpenedFile] = useState<MobileProjectFileReadResult | null>(() => cachedEntry?.file ?? null);
  const [openedOffline, setOpenedOffline] = useState<boolean>(() => cachedEntry?.offline ?? false);
  const [relatedConvs, setRelatedConvs] = useState<MobileProjectConversationSummary[]>(
    () => cachedEntry?.relatedConvs ?? [],
  );
  const [backlinks, setBacklinks] = useState<MobileProjectBacklinkEntry[]>(() => cachedEntry?.backlinks ?? []);
  const [loadingFile, setLoadingFile] = useState<boolean>(() => !cachedEntry?.file && Boolean(relPath));
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [savingFile, setSavingFile] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [entryDialog, setEntryDialog] = useState<MobileProjectEntryDialogState>(null);
  const [lineJump, setLineJump] = useState<{
    relPath: string;
    lineStart: number;
    lineEnd?: number;
    seq: number;
  } | null>(() =>
    relPath && initialTargetLine
      ? {
          relPath,
          lineStart: initialTargetLine,
          ...(initialTargetLineEnd ? { lineEnd: initialTargetLineEnd } : {}),
          seq: 1,
        }
      : null,
  );
  const [initialPdfJump, setInitialPdfJump] = useState<{ page: number; seq: number } | null>(() =>
    initialTargetPage ? { page: initialTargetPage, seq: 1 } : null,
  );
  const bypassPreventRemoveRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep detail synchronized with the workbench store (or fetch if cold-opened directly).
  useEffect(() => {
    if (bucket?.detail) {
      setDetail(bucket.detail);
      return;
    }
    if (!projectId || !canLoadProject) return;
    let cancelled = false;
    void getProject(projectId)
      .then((det) => {
        if (!cancelled) {
          setDetail(det);
          setStoreDetail(scopeKey, det);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bucket?.detail, canLoadProject, getProject, projectId, scopeKey, setStoreDetail]);

  // Keep store file cache updated whenever the file reloads or saves.
  useEffect(() => {
    if (!openedFile) return;
    cacheFileInStore(scopeKey, {
      file: openedFile,
      offline: openedOffline,
      relatedConvs,
      backlinks,
    });
  }, [backlinks, cacheFileInStore, openedFile, openedOffline, relatedConvs, scopeKey]);

  const refreshDirNoop = useCallback(async () => {
    bumpRefreshDir(scopeKey);
  }, [bumpRefreshDir, scopeKey]);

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
    refreshDir: refreshDirNoop,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
  });

  useFocusEffect(
    useCallback(() => {
      bypassPreventRemoveRef.current = false;
      return () => {};
    }, []),
  );

  useEffect(() => {
    if (!isDirty) {
      bypassPreventRemoveRef.current = false;
    }
  }, [isDirty]);

  // Load (or refresh) the requested `relPath` whenever route params, connectivity, or retry changes.
  const loadedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId || !relPath) return;
    const loadKey = `${relPath}|${createNotes ? '1' : '0'}|${focusNew ? '1' : '0'}|${canLoadProject ? '1' : '0'}|${retrySeq}`;
    if (loadedKeyRef.current === loadKey) return;
    loadedKeyRef.current = loadKey;
    bypassPreventRemoveRef.current = false;
    setIsDirty(false);

    const store = useProjectStudioStore.getState();
    const preloaded = !createNotes ? store.consumePreloadedFile(scopeKey, relPath) : null;
    if (preloaded && !preloaded.offline) {
      setOpenedFile(focusNew ? { ...preloaded.file, focusNewMarkdown: true } : preloaded.file);
      setOpenedOffline(false);
      setRelatedConvs(preloaded.relatedConvs);
      setBacklinks(preloaded.backlinks);
      setLoadingFile(false);
      setLoadFailed(false);
      return;
    }

    // Show optimistic cached snapshot immediately while still refreshing latest disk version.
    const optimistic = preloaded ?? (!createNotes ? store.buckets[scopeKey]?.filesByRelPath[relPath] : undefined);
    if (optimistic) {
      setOpenedFile(focusNew ? { ...optimistic.file, focusNewMarkdown: true } : optimistic.file);
      setOpenedOffline(optimistic.offline);
      setRelatedConvs(optimistic.relatedConvs);
      setBacklinks(optimistic.backlinks);
      setLoadingFile(false);
      setLoadFailed(false);
    } else {
      setLoadingFile(true);
      setLoadFailed(false);
    }

    void rawOpenFileRelPath(relPath, createNotes, focusNew).then((ok) => {
      if (!mountedRef.current || loadedKeyRef.current !== loadKey) return;
      setLoadingFile(false);
      if (!ok) {
        loadedKeyRef.current = null;
        if (!optimistic) setLoadFailed(true);
      } else {
        setLoadFailed(false);
      }
    });
  }, [canLoadProject, createNotes, focusNew, projectId, rawOpenFileRelPath, relPath, retrySeq, scopeKey]);

  // Synchronize line/page jump params when `router.replace` updates params in place.
  useEffect(() => {
    if (relPath && initialTargetLine) {
      setLineJump((prev) => ({
        relPath,
        lineStart: initialTargetLine,
        ...(initialTargetLineEnd ? { lineEnd: initialTargetLineEnd } : {}),
        seq: (prev?.seq ?? 0) + 1,
      }));
    }
  }, [initialTargetLine, initialTargetLineEnd, relPath]);

  useEffect(() => {
    if (initialTargetPage) {
      setInitialPdfJump((prev) => ({ page: initialTargetPage, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, [initialTargetPage]);

  const handleReloadOpenedFile = useCallback(
    (targetRelPath: string) => {
      if (!projectId) return;
      void readProjectFile(projectId, targetRelPath)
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
    refreshDir: refreshDirNoop,
    refreshMetadata: async () => {},
    onReloadOpenedFile: handleReloadOpenedFile,
  });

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
  const { canEdit, canChat: canChatInProject, isOwner } = perms;

  const navigateToProjectFile = useCallback(
    (
      nextRelPath: string,
      options?: {
        source?: 'sibling' | 'link';
        createNotes?: boolean;
        targetPage?: number;
        targetLine?: number;
        targetLineEnd?: number;
      },
    ) => {
      if (!projectId) return;
      const mode = resolveProjectFileNavigationMode({
        currentRelPath: openedFile?.relPath ?? relPath,
        nextRelPath,
        source: options?.source ?? 'link',
        stackDepth,
      });
      if (mode === 'noop') return;
      const href = buildProjectFileHref({
        projectId,
        relPath: nextRelPath,
        createNotes: options?.createNotes,
        targetPage: options?.targetPage,
        targetLine: options?.targetLine,
        targetLineEnd: options?.targetLineEnd,
        stackDepth: mode === 'push' ? stackDepth + 1 : stackDepth,
      });
      if (mode === 'replace') {
        bypassPreventRemoveRef.current = true;
        router.replace(href);
        return;
      }
      guardedPush(href);
    },
    [guardedPush, openedFile?.relPath, projectId, relPath, router, stackDepth],
  );

  const openFileViaRoute = useCallback(
    async (nextRelPath: string, createNotesIfMissing = false): Promise<boolean> => {
      navigateToProjectFile(nextRelPath, {
        source: 'link',
        createNotes: createNotesIfMissing,
      });
      return true;
    },
    [navigateToProjectFile],
  );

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
    refreshDir: refreshDirNoop,
    openFileRelPath: openFileViaRoute,
  });

  // Unify native iOS edge-swipe, Android hardware back, and header `<` unsaved-edit protection.
  // First arg stays strictly reactive (`isDirty`); synchronous bypasses check the ref inside the callback.
  usePreventRemove(isDirty, ({ data }) => {
    if (bypassPreventRemoveRef.current) {
      bypassPreventRemoveRef.current = false;
      navigation.dispatch(data.action);
      return;
    }
    fileEditing.confirmLeaveIfDirty(() => {
      navigation.dispatch(data.action);
    });
  });

  const cachePreloadedFile = useProjectStudioStore((s) => s.cachePreloadedFile);

  // Seamless compact -> wide handoff on iPad rotation / Stage Manager resize without dropping drafts.
  useEffect(() => {
    if (!useWideSplit || !isFocused || !relPath) return;
    if (openedFile) {
      cachePreloadedFile(scopeKey, {
        file: openedFile,
        offline: openedOffline,
        relatedConvs,
        backlinks,
      });
    }
    setStoreActiveRelPath(scopeKey, openedFile?.relPath ?? relPath);
    bypassPreventRemoveRef.current = true;
    if (stackDepth > 1 && router.canDismiss()) {
      router.dismissTo(projectRootHref);
    } else {
      safeBack();
    }
  }, [
    backlinks,
    cachePreloadedFile,
    isFocused,
    openedFile,
    openedOffline,
    projectRootHref,
    relPath,
    relatedConvs,
    router,
    safeBack,
    scopeKey,
    setStoreActiveRelPath,
    stackDepth,
    useWideSplit,
  ]);

  const returnToWorkbench = useCallback(() => {
    bypassPreventRemoveRef.current = true;
    if (stackDepth > 1 && router.canDismiss()) {
      router.dismissTo(projectRootHref);
    } else {
      safeBack();
    }
  }, [projectRootHref, router, safeBack, stackDepth]);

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
    useWideSplit: false,
    onSwitchToFilesTab: () => {},
    onOpenPhonePdf: (targetRel, page) => {
      fileEditing.confirmLeaveIfDirty(() => {
        navigateToProjectFile(targetRel, { source: 'link', targetPage: page });
      });
    },
    openFileRelPath: openFileViaRoute,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    downloadProjectFile,
    refreshDir: refreshDirNoop,
  });

  const handleOpenWikiLink = useProjectWikiResolver({
    projectId,
    openedFile,
    dirData: null,
    supportsV2,
    isOnline,
    language,
    searchProject,
    readProjectFile,
    confirmLeaveIfDirty: fileEditing.confirmLeaveIfDirty,
    openFileRelPath: openFileViaRoute,
  });

  const parentRelDir = useMemo(() => {
    const slash = relPath.lastIndexOf('/');
    return slash > 0 ? relPath.slice(0, slash) : '';
  }, [relPath]);

  const { submitEntryDialog } = useProjectEntrySubmit({
    offline: !isOnline,
    cacheFence,
    knownDirectory: true,
    projectId,
    relDir: parentRelDir,
    entryDialog,
    setEntryDialog,
    createProjectEntry,
    renameProjectEntry,
    moveProjectEntry,
    language,
    refreshDir: refreshDirNoop,
    openFileRelPath: openFileViaRoute,
    onEntryRelocated: (oldRel, newRel) => {
      emitIntent(scopeKey, { kind: 'entry_relocated', oldRelPath: oldRel, newRelPath: newRel });
      if (openedFile?.relPath === oldRel) {
        navigateToProjectFile(newRel, { source: 'sibling' });
      }
    },
  });

  const boundMembers = useProjectBoundMembers(detail, bots, groupChats);
  const activeEntity = bucket?.activeEntity ?? (detail ? { kind: 'bot' as const, id: detail.project.leadBotId } : null);
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeBot = activeEntity?.kind === 'bot' ? botsById.get(activeEntity.id) : undefined;
  const activeGroup = activeEntity?.kind === 'group' ? groupChats.find((g) => g.id === activeEntity.id) : undefined;
  const activeGroupMembers = useProjectActiveGroupMembers(activeGroup, botsById);
  const activeName = boundMembers.find((m) => m.kind === activeEntity?.kind && m.id === activeEntity?.id)?.name ?? '';
  const dailyJournalVisible = isMobileProjectJournalVisible(detail, rosterSummary?.dailyNoteEnabled);
  const effectivePdfJump = pdfJump ?? initialPdfJump;
  const fallbackFileName = relPath.split('/').pop() || tMobile(language, 'mobile.projects.title');

  return (
    <MobileProjectSecondaryLockScreen
      projectId={projectId}
      projectName={detail?.project.name ?? rosterSummary?.name ?? ''}
      enabled={Boolean(
        rosterSummary?.secondaryLock || detail?.project.secondaryLock || detail?.manifest?.secondaryLock,
      )}
      theme={theme}
      language={language}
      onBack={safeBack}
    >
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top']}>
        <MobileProjectOfflineBanner theme={theme} language={language} visible={!canLoadProject} detail={detail} />

        {openedFile ? (
          <MobileProjectStudioViewerStage
            theme={theme}
            language={language}
            scopeKey={scopeKey}
            activeHostId={activeHostId}
            cacheFence={cacheFence}
            projectId={projectId}
            projectName={detail?.project.name}
            file={openedFile}
            dailyNoteEnabled={dailyJournalVisible}
            dailyNotePathTemplate={detail?.manifest?.dailyNote?.pathTemplate}
            activeAssistantName={activeName}
            activeBot={activeBot}
            activeGroup={activeGroup}
            activeGroupMembers={activeGroupMembers}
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
            wide={false}
            saving={savingFile}
            resetEditSeq={fileEditing.resetEditSeq}
            pdfJump={effectivePdfJump}
            lineJump={lineJump}
            padShowSplitChat={false}
            onToggleSplit={() => {}}
            onBack={safeBack}
            onSaveContent={fileEditing.handleSaveFile}
            onRegisterLeaveGuard={fileEditing.registerViewerLeaveGuard}
            onPatchFrontmatter={handleViewerPatchFrontmatter}
            onPickInsertImage={fileEditing.handlePickInsertMarkdownImage}
            onResolveLocalImage={fileEditing.handleResolveLocalImage}
            onOpenDraftConflict={fileEditing.handleOpenDraftConflict}
            onDirtyChange={(dirty) => {
              fileEditing.setEditorDirty(dirty);
              setIsDirty(dirty);
            }}
            onToggleTaskCheckbox={fileEditing.handleToggleReadCheckbox}
            onOpenLinkedFile={(targetRel) =>
              fileEditing.confirmLeaveIfDirty(() => navigateToProjectFile(targetRel, { source: 'link' }))
            }
            onOpenSiblingFile={(targetRel) =>
              fileEditing.confirmLeaveIfDirty(() => navigateToProjectFile(targetRel, { source: 'sibling' }))
            }
            onOpenCompanionNotes={(targetRel, exists) =>
              fileEditing.confirmLeaveIfDirty(() =>
                navigateToProjectFile(targetRel, { source: 'link', createNotes: !exists }),
              )
            }
            onOpenFolderView={(dir) =>
              fileEditing.confirmLeaveIfDirty(() => {
                emitIntent(scopeKey, { kind: 'open_folder', relDir: dir });
                returnToWorkbench();
              })
            }
            onCreateInDir={(targetDir) => setEntryDialog({ mode: 'create', targetDir, kind: 'md', value: 'note.md' })}
            onRenameCurrentFile={() => {
              setEntryDialog({
                mode: 'rename',
                entry: {
                  name: openedFile.name,
                  relPath: openedFile.relPath,
                  kind: 'file',
                  ext: openedFile.ext,
                  size: openedFile.size,
                  mtimeMs: openedFile.mtimeMs,
                  tier: openedFile.capability.tier,
                  editable: openedFile.capability.editable,
                  aiReadOnly: openedFile.capability.aiReadOnly,
                },
                value: openedFile.name,
              });
            }}
            onDownloadProjectPdf={handleDownloadProjectPdf}
            onReadCompanionNotes={handleReadCompanionNotes}
            onSaveCompanionNotes={handleSaveCompanionNotes}
            onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
            onOpenWikiLink={(target) => void handleOpenWikiLink(target)}
            onAskAiPrompt={(prompt) =>
              fileEditing.confirmLeaveIfDirty(() => {
                setStoreActiveRelPath(scopeKey, openedFile.relPath);
                emitIntent(scopeKey, { kind: 'ask_ai', prompt });
                returnToWorkbench();
              })
            }
            onRefreshDir={refreshDirNoop}
            onSelectConversation={(conv) =>
              fileEditing.confirmLeaveIfDirty(() => {
                emitIntent(scopeKey, { kind: 'select_conversation', conv });
                returnToWorkbench();
              })
            }
          />
        ) : (
          <View style={styles.root}>
            <View style={[styles.fallbackHeader, { borderBottomColor: theme.colors.border }]}>
              <Pressable
                onPress={safeBack}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'common.action.back')}
                testID="projectFile.fallbackBack"
                style={styles.backBtn}
              >
                <Reicon name="chevronLeft" color={theme.colors.text} size={18} boxSize={20} />
              </Pressable>
              <Text style={[styles.fallbackTitle, { color: theme.colors.text }]} numberOfLines={1}>
                {fallbackFileName}
              </Text>
            </View>
            <View style={styles.centerWrap}>
              {loadingFile ? (
                <ActivityIndicator color={theme.colors.accent} />
              ) : loadFailed ? (
                <View style={styles.errorWrap}>
                  <Text style={[styles.errorText, { color: theme.colors.muted }]}>
                    {tMobile(language, 'mobile.projects.offlineUnavailable')}
                  </Text>
                  <View style={styles.errorActions}>
                    <Pressable
                      onPress={() => {
                        loadedKeyRef.current = null;
                        setRetrySeq((n) => n + 1);
                      }}
                      style={[
                        styles.retryBtn,
                        { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
                      ]}
                    >
                      <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
                        {tMobile(language, 'common.action.retry')}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={safeBack}
                      style={[
                        styles.retryBtn,
                        { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                        {tMobile(language, 'common.action.back')}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </View>
          </View>
        )}

        <MobileConflictSheet
          theme={theme}
          language={language}
          visible={fileEditing.conflictSheetProps.visible}
          relPath={fileEditing.conflictSheetProps.relPath}
          diskContent={fileEditing.conflictSheetProps.diskContent}
          localContent={fileEditing.conflictSheetProps.localContent}
          onReloadDisk={fileEditing.conflictSheetProps.onReloadDisk}
          onSaveCopy={fileEditing.conflictSheetProps.onSaveCopy}
          onOverwriteDisk={fileEditing.conflictSheetProps.onOverwriteDisk}
          onClose={fileEditing.conflictSheetProps.onClose}
        />

        <MobileProjectModals
          relDir={parentRelDir}
          theme={theme}
          language={language}
          isOwner={isOwner}
          supportsV2={supportsV2}
          switcherOpen={false}
          onCloseSwitcher={() => {}}
          boundMembers={boundMembers}
          activeEntity={activeEntity}
          onSelectMember={() => {}}
          captureSheet={null}
          onChangeCaptureText={() => {}}
          onCloseCapture={() => {}}
          onSubmitCapture={() => {}}
          entryMenuTarget={null}
          onCloseEntryMenu={() => {}}
          onPinToggle={() => {}}
          onStartRename={() => {}}
          onStartMove={() => {}}
          onDeleteEntry={() => {}}
          onListDir={projectId && isOnline ? (d: string) => listProjectDir({ projectId, relDir: d }) : undefined}
          entryDialog={entryDialog}
          documentTemplates={detail?.manifest?.documentTemplates}
          onChangeEntryDialog={setEntryDialog}
          onSubmitEntryDialog={submitEntryDialog}
        />
      </SafeAreaView>
    </MobileProjectSecondaryLockScreen>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  fallbackHeader: {
    minHeight: 42,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 28,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -4,
  },
  fallbackTitle: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  centerWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  errorWrap: {
    alignItems: 'center',
    gap: 12,
  },
  errorActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  errorText: {
    fontSize: 13.5,
    textAlign: 'center',
  },
  retryBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
