import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Share, View } from 'react-native';
import type { MobileTextSelectionRequest } from '../../components/selection/MobileTextSelectionSheet';
import { mobileToast } from '../../components/toast';
import { hasActiveModalKeyScope } from '../keyboard/keyCommands';
import { useKeyCommand } from '../keyboard/useKeyCommand';
import {
  isMobileSpeechTtsSupported,
  speakMobileProjectFile,
  stopMobileSpeechTts,
  useMobileSpeechTtsStore,
} from '../media/mobileSpeechTts';
import { buildMobileSelectionActionPlan } from '../selection/selectionActionPlan';
import type { MobileInlineSelectionContextValue } from '../selection/selectionContext';
import { createModalTransitionController, type ModalTransitionController } from '../ui/modalTransition';
import { translateForMobile } from '../../i18n';
import { isMobileAutoSaveEligibleFile, useMobileProjectAutoSavePref } from './editor/mobileAutoSavePref';
import { resolveInitialMobileMarkdownDocMode, writeMobileDefaultMarkdownDocMode } from './editor/mobileDocModePref';
import {
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  persistMobileProjectEdit,
  refreshedDraftBase,
  showMobileUnsavedAlert,
} from './editor/mobileDraftStore';
import { reconcileInPlaceSaveBaseline } from './editor/mobileEditorDomainHelpers';
import { MobileFrontmatterEditor } from './editor/MobileFrontmatterEditor';
import type { MobileEditorSelectionSnapshot } from './editor/MobileMarkdownEditor';
import { MobileProjectDocStageSplitBody } from './MobileProjectDocStageSplitBody';
import { MobileProjectPrimaryStageContent } from './MobileProjectPrimaryStageContent';
import { MobileProjectViewerOverlays } from './MobileProjectViewerOverlays';
import type { MobilePdfViewMode } from './mobilePdfLayoutHelpers';
import type { MobileProjectFileViewerProps } from './mobileProjectFileViewerTypes';
import {
  MobileProjectBreadcrumbHeader,
  type MobileAutoSaveVisualState,
  type MobileDocViewMode,
} from './navigation/MobileProjectBreadcrumbHeader';
import { MobileProjectTabsBar } from './navigation/MobileProjectTabsBar';
import type { MobileProjectFrontmatterValue } from './projectClient';
import {
  formatProjectWikiLinksForPreview,
  joinProjectFrontmatter,
  splitProjectFrontmatter,
  stripProjectFrontmatter,
} from './projectMarkdownHelpers';
import { isProjectAudioExt, isProjectCodeExt, isProjectHtmlExt, isProjectImageExt } from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import type { ExtractSelectionSnapshot } from './selection/MobileProjectDocSelectionSheet';
import {
  copyProjectMarkdownToClipboard,
  exportAndShareProjectHtml,
  exportAndShareProjectMarkdown,
} from './shareProjectDocumentHelper';
import { useProjectReaderViewport } from './useProjectReaderViewport';
import { MobileProjectContextRail } from './workbench/MobileProjectContextRail';
import { MobileProjectDailyNavBar } from './workbench/MobileProjectDailyNavBar';
import * as Clipboard from 'expo-clipboard';
import { Pressable, Text } from 'react-native';
import { Reicon } from '../../components/Reicon';

const AUTO_SAVE_DEBOUNCE_MS = 1500;

export function MobileProjectFileViewer(props: MobileProjectFileViewerProps) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const isMarkdown = file.ext === '.md' || file.ext === '.markdown';
  const isHtml = isProjectHtmlExt(file.ext);
  const isPdf = file.ext.toLowerCase() === '.pdf';
  const isCsv = Boolean(file.csvPreview);
  const isAudio = isProjectAudioExt(file.ext);
  const isImage = Boolean(file.dataUrl) || isProjectImageExt(file.ext);
  const isCode = !isMarkdown && !file.csvPreview && isProjectCodeExt(file.ext);
  const isOnline = props.isOnline ?? !props.offlineCached;
  const csvTruncated = Boolean(file.csvPreview?.truncated);

  const editable =
    !props.offlineCached &&
    props.canEdit &&
    file.capability.editable &&
    file.capability.tier === 'editable' &&
    !csvTruncated &&
    (props.isOwner === true || !file.capability.aiReadOnly);

  const computeDefaultMode = useCallback(
    () =>
      resolveInitialMobileMarkdownDocMode({
        isPadWorkbench: Boolean(props.isWide),
        isMarkdown,
        editable,
        canSplitEditor: Boolean(props.isWide && !props.padShowSplitChat && !props.secondaryRelPath),
      }),
    [editable, isMarkdown, props.isWide, props.padShowSplitChat, props.secondaryRelPath],
  );

  const [docMode, setDocMode] = useState<MobileDocViewMode>(() => computeDefaultMode());
  const [pdfHeaderMode, setPdfHeaderMode] = useState<MobilePdfViewMode>('source');
  const [htmlSourceMode, setHtmlSourceMode] = useState(false);
  const bundledHtmlRef = useRef<string | null>(null);
  const [draft, setDraft] = useState(file.content ?? '');
  const [confirmedDiskContent, setConfirmedDiskContent] = useState(file.content ?? '');
  const [showRelated, setShowRelated] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [selectionSheetRequest, setSelectionSheetRequest] = useState<MobileTextSelectionRequest | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [jumpToOffset, setJumpToOffset] = useState<{ offset: number; length?: number; seq: number } | null>(null);
  const [aiSelection, setAiSelection] = useState<MobileEditorSelectionSnapshot | null>(null);
  const [editorSelectionMenu, setEditorSelectionMenu] = useState<MobileEditorSelectionSnapshot | null>(null);
  const [extractSnapshot, setExtractSnapshot] = useState<ExtractSelectionSnapshot | null>(null);
  const [forceAddPropertySeq, setForceAddPropertySeq] = useState(0);
  const [backlinksExpanded, setBacklinksExpanded] = useState(false);
  const [pdfNotesDirty, setPdfNotesDirty] = useState(false);
  const [conflictPaused, setConflictPaused] = useState(false);
  const [hasAutoSavedOnce, setHasAutoSavedOnce] = useState(false);

  const [autoSavePrefEnabled, setAutoSavePrefEnabled] = useMobileProjectAutoSavePref();

  const editing = docMode !== 'read';
  const prevRelPathRef = useRef(file.relPath);
  const prevResetSeqRef = useRef(props.resetEditSeq ?? 0);
  const base = useRef({ content: file.content ?? '', sha256: file.sha256 ?? '' });
  const userTypedSinceBeginEditRef = useRef(false);
  const mountedRef = useRef(true);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const fileRelPathRef = useRef(file.relPath);
  fileRelPathRef.current = file.relPath;
  const onPatchFrontmatterRef = useRef(props.onPatchFrontmatter);
  onPatchFrontmatterRef.current = props.onPatchFrontmatter;
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moreModalTransitionRef = useRef<ModalTransitionController | null>(null);
  if (!moreModalTransitionRef.current) moreModalTransitionRef.current = createModalTransitionController();

  const hostScope = props.hostId ?? 'default';
  const effectiveScopeKey = props.scopeKey ?? `${hostScope}::${props.projectId ?? ''}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      moreModalTransitionRef.current?.cancel();
      props.onDirtyChange?.(false);
    };
  }, []);

  useEffect(() => {
    if (props.isFocused === false) {
      moreModalTransitionRef.current?.cancel();
      setMoreSheetOpen(false);
      setOutlineOpen(false);
      setSelectionSheetRequest(null);
      setEditorSelectionMenu(null);
    }
  }, [props.isFocused]);

  // Smoothly converge `split` mode to `live` if iPad shrinks to compact, opens right-hand split chat, or opens dual-doc comparison.
  useEffect(() => {
    if (docMode === 'split' && (!props.isWide || props.padShowSplitChat || Boolean(props.secondaryRelPath))) {
      setDocMode('live');
    }
  }, [docMode, props.isWide, props.padShowSplitChat, props.secondaryRelPath]);

  const runAfterMoreSheetDismiss = (action: () => void) => {
    moreModalTransitionRef.current?.scheduleAfterDismiss(action);
    setMoreSheetOpen(false);
  };

  useEffect(() => {
    const fileChanged = prevRelPathRef.current !== file.relPath;
    const resetTriggered = prevResetSeqRef.current !== (props.resetEditSeq ?? 0);
    const disk = { content: file.content ?? '', sha256: file.sha256 ?? '' };
    const nextBase = refreshedDraftBase(
      base.current,
      disk,
      draftRef.current,
      !editing || fileChanged || resetTriggered,
    );
    base.current = nextBase;
    setConfirmedDiskContent(nextBase.content);
    prevRelPathRef.current = file.relPath;
    prevResetSeqRef.current = props.resetEditSeq ?? 0;
    if (fileChanged || resetTriggered) {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      setDocMode(computeDefaultMode());
      setPdfHeaderMode('source');
      setHtmlSourceMode(false);
      bundledHtmlRef.current = null;
      draftRef.current = disk.content;
      setDraft(disk.content);
      setConfirmedDiskContent(disk.content);
      setShowRelated(false);
      setConflictPaused(false);
      setHasAutoSavedOnce(false);
      setBacklinksExpanded(false);
      setEditorSelectionMenu(null);
      setExtractSnapshot(null);
      moreModalTransitionRef.current?.cancel();
      setMoreSheetOpen(false);
      setOutlineOpen(false);
      setSelectionSheetRequest(null);
    } else if (nextBase === disk) {
      draftRef.current = disk.content;
      setDraft(disk.content);
    }
  }, [file.relPath, file.sha256, file.content, props.resetEditSeq, editing]);

  // If permissions are dynamically downgraded (`editable` becomes false), return cleanly to `read`.
  useEffect(() => {
    if (!editable && docMode !== 'read') {
      setDocMode('read');
    }
  }, [docMode, editable]);

  const dirty = (editing && draft !== confirmedDiskContent) || pdfNotesDirty;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    props.onDirtyChange?.(dirty);
  }, [dirty, props.onDirtyChange]);

  const autoSaveSupported = isMobileAutoSaveEligibleFile(file.ext, Boolean(file.csvPreview));
  const autoSaveActive = editable && isOnline && autoSaveSupported && autoSavePrefEnabled && !conflictPaused;
  const autoSaveActiveRef = useRef(autoSaveActive);
  autoSaveActiveRef.current = autoSaveActive;
  const pdfNotesDirtyRef = useRef(pdfNotesDirty);
  pdfNotesDirtyRef.current = pdfNotesDirty;

  // In-place save (NEVER kicks user out of edit mode or dismisses keyboard!)
  const saveDraftInPlace = useCallback(
    async (isAuto: boolean): Promise<boolean> => {
      if (!editable || props.saving) return false;
      const snapshotDraft = draftRef.current;
      const snapshotRelPath = fileRelPathRef.current;
      const res = await props.onSaveContent(snapshotDraft, base.current.sha256);
      const savedOk = typeof res === 'object' ? res.ok : Boolean(res);
      if (!mountedRef.current || fileRelPathRef.current !== snapshotRelPath) return false;
      if (savedOk) {
        const savedContent = typeof res === 'object' && res.ok ? res.content : snapshotDraft;
        const savedSha256 = typeof res === 'object' && res.ok ? res.sha256 : (file.sha256 ?? base.current.sha256);
        const reconciled = reconcileInPlaceSaveBaseline({
          snapshotDraft,
          currentDraft: draftRef.current,
          savedContent,
          savedSha256,
        });
        base.current = reconciled.nextBase;
        setConfirmedDiskContent(reconciled.nextBase.content);
        if (reconciled.nextDraft !== draftRef.current) {
          draftRef.current = reconciled.nextDraft;
          setDraft(reconciled.nextDraft);
        }
        if (props.projectId) {
          if (!reconciled.stillDirty) {
            void deleteMobileProjectDraft(hostScope, props.projectId, snapshotRelPath);
          } else {
            void persistMobileProjectEdit(
              hostScope,
              props.projectId,
              snapshotRelPath,
              reconciled.nextDraft,
              reconciled.nextBase.content,
              reconciled.nextBase.sha256,
            );
          }
        }
        const nextDirty = reconciled.stillDirty || pdfNotesDirtyRef.current;
        dirtyRef.current = nextDirty;
        props.onDirtyChange?.(nextDirty);
        setConflictPaused(false);
        setHasAutoSavedOnce(true);
        if (!isAuto) {
          mobileToast.success(t('mobile.projects.saved'));
        }
        return true;
      }
      if (isOnline) {
        setConflictPaused(true);
      }
      return false;
    },
    [editable, file.sha256, hostScope, isOnline, props, t],
  );

  // Debounced 1500ms Auto-Save for Markdown and HTML
  useEffect(() => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (!editing || !dirty || !autoSaveActive || props.saving || pdfNotesDirty) return;
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      void saveDraftInPlace(true);
    }, AUTO_SAVE_DEBOUNCE_MS);
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [autoSaveActive, dirty, draft, editing, pdfNotesDirty, props.saving, saveDraftInPlace]);

  const autoSaveVisualState: MobileAutoSaveVisualState =
    !autoSaveSupported || !autoSavePrefEnabled
      ? 'off'
      : conflictPaused
        ? 'conflict_paused'
        : props.saving
          ? 'saving'
          : dirty
            ? 'pending'
            : hasAutoSavedOnce || editing
              ? 'saved'
              : 'clean';

  const canReadDocAloud =
    isMobileSpeechTtsSupported() &&
    Boolean(props.projectId) &&
    file.capability.tier === 'editable' &&
    !file.csvPreview &&
    !isHtml &&
    !isCode &&
    (editing ? draft : (file.content ?? '')).trim().length > 0;

  const isReadingThisDoc = useMobileSpeechTtsStore(
    (s) =>
      s.status !== 'idle' &&
      s.targetKind === 'project_file' &&
      s.projectId === props.projectId &&
      s.relPath === file.relPath,
  );

  const handleToggleReadDocAloud = () => {
    if (!props.projectId) return;
    if (isReadingThisDoc) {
      stopMobileSpeechTts();
      return;
    }
    const content = editing ? draft : (file.content ?? '');
    const ok = speakMobileProjectFile(
      {
        projectId: props.projectId,
        projectName: props.projectName,
        relPath: file.relPath,
        title: file.name,
      },
      content,
    );
    if (!ok) {
      mobileToast.warning(t('mobile.bots.readAloudUnavailable'));
    }
  };

  const handleBundledHtmlChange = useRef((bundled: string | null) => {
    bundledHtmlRef.current = bundled;
  }).current;

  const handleShareHtmlDoc = () => {
    if (!isHtml) return;
    const rawContent = editing ? draft : (bundledHtmlRef.current ?? file.content ?? '');
    void exportAndShareProjectHtml({
      rawContent,
      fileName: file.name,
      fallbackErrorLabel: t('mobile.projects.exportShare'),
    });
  };

  const shareMarkdownFormat = (format: 'md' | 'html') =>
    isMarkdown
      ? exportAndShareProjectMarkdown({
          rawContent: editing ? draft : (file.content ?? ''),
          fileName: file.name,
          format,
          colors: { text: c.text, background: c.background },
          fallbackErrorLabel: t('mobile.projects.exportShare'),
        })
      : Promise.resolve();

  const handleCopyMarkdownDoc = () => {
    copyProjectMarkdownToClipboard(editing ? draft : (file.content ?? ''), t('mobile.projects.copiedMarkdownToast'));
  };

  const effectiveFrontmatter = editing && isMarkdown && dirty ? parseMobileDraftFrontmatter(draft) : file.frontmatter;
  const rawDisplayProse =
    isMarkdown && effectiveFrontmatter
      ? stripProjectFrontmatter(editing ? draft : (file.content ?? ''))
      : editing
        ? draft
        : (file.content ?? '');
  const displayProse = isMarkdown ? formatProjectWikiLinksForPreview(rawDisplayProse) : rawDisplayProse;
  const viewport = useProjectReaderViewport(file, language, displayProse, editing);
  const autoStart = useRef(file.focusNewMarkdown === true);
  const snippetTarget =
    props.hostId && props.projectId && props.isFocused !== false
      ? { hostId: props.hostId, projectId: props.projectId, relPath: file.relPath }
      : undefined;

  const handleDraftChange = useCallback(
    (next: string) => {
      userTypedSinceBeginEditRef.current = true;
      draftRef.current = next;
      setDraft(next);
      if (props.projectId) {
        if (next === base.current.content) {
          void deleteMobileProjectDraft(hostScope, props.projectId, file.relPath);
        } else {
          void persistMobileProjectEdit(
            hostScope,
            props.projectId,
            file.relPath,
            next,
            base.current.content,
            base.current.sha256,
          );
        }
      }
    },
    [file.content, file.relPath, file.sha256, hostScope, props.projectId],
  );
  const handleDraftChangeRef = useRef(handleDraftChange);
  handleDraftChangeRef.current = handleDraftChange;

  const handleFrontmatterPatch = useCallback(
    async (patch: Record<string, MobileProjectFrontmatterValue | null>): Promise<boolean> => {
      if (editingRef.current && isMarkdown) {
        const nextDraft = patchMobileDraftFrontmatter(draftRef.current, patch);
        draftRef.current = nextDraft;
        handleDraftChangeRef.current(nextDraft);
        return true;
      }
      const patcher = onPatchFrontmatterRef.current;
      if (!patcher) return false;
      const ok = await patcher(patch, fileRelPathRef.current);
      return ok !== false;
    },
    [isMarkdown],
  );

  const enterEditMode = useCallback(
    (targetMode: Exclude<MobileDocViewMode, 'read'>) => {
      if (!editable) return;
      if (!editingRef.current) {
        const initial = file.content ?? '';
        const openRelPath = file.relPath;
        const openSha = file.sha256 ?? '';
        base.current = { content: initial, sha256: openSha };
        setConfirmedDiskContent(initial);
        userTypedSinceBeginEditRef.current = false;
        draftRef.current = initial;
        setDraft(initial);
        if (props.projectId) {
          void loadMobileProjectDraft(hostScope, props.projectId, openRelPath).then((stored) => {
            if (!mountedRef.current || prevRelPathRef.current !== openRelPath || userTypedSinceBeginEditRef.current) {
              return;
            }
            if (!stored || stored.draft === initial) return;
            if (base.current.sha256 !== openSha) return;
            base.current = { content: initial, sha256: stored.baseSha256 };
            draftRef.current = stored.draft;
            setDraft(stored.draft);
            if (stored.baseSha256 !== openSha) props.onOpenDraftConflict?.(stored.draft);
          });
        }
      }
      setDocMode(targetMode);
    },
    [editable, file.content, file.relPath, file.sha256, hostScope, props],
  );

  const confirmLeaveOrAction = useCallback(
    (onProceedDiscard: () => void, onSaveAndProceed?: () => void) => {
      if (!dirtyRef.current) {
        onProceedDiscard();
        return;
      }
      if (autoSaveActiveRef.current && !pdfNotesDirtyRef.current && onSaveAndProceed) {
        void saveDraftInPlace(true).then((ok) => {
          if (ok && mountedRef.current) {
            dirtyRef.current = false;
            props.onDirtyChange?.(false);
            onSaveAndProceed();
          }
        });
        return;
      }
      showMobileUnsavedAlert({
        Alert,
        title: t('mobile.projects.unsavedTitle'),
        message: t('mobile.projects.unsavedDesc'),
        stayLabel: t('mobile.projects.unsavedStay'),
        discardLabel: t('mobile.projects.unsavedDiscard'),
        saveAndLeaveLabel: t('mobile.projects.unsavedSaveAndLeave'),
        onDiscard: () => {
          if (props.projectId) void deleteMobileProjectDraft(hostScope, props.projectId, fileRelPathRef.current);
          dirtyRef.current = false;
          setPdfNotesDirty(false);
          props.onDirtyChange?.(false);
          onProceedDiscard();
        },
        onSaveAndLeave:
          onSaveAndProceed && !isPdf
            ? () =>
                void saveDraftInPlace(false).then((ok) => {
                  if (ok && mountedRef.current) {
                    dirtyRef.current = false;
                    props.onDirtyChange?.(false);
                    onSaveAndProceed();
                  }
                })
            : undefined,
      });
    },
    [hostScope, isPdf, props, saveDraftInPlace, t],
  );

  useEffect(() => {
    const reg = props.onRegisterLeaveGuard;
    if (!reg) return;
    reg((proceed) => confirmLeaveOrAction(proceed, proceed));
    return () => reg(null);
  }, [confirmLeaveOrAction, props.onRegisterLeaveGuard]);

  const handleChangeDocMode = useCallback(
    (nextMode: MobileDocViewMode) => {
      if (nextMode === docMode) return;
      if (props.isWide && isMarkdown) {
        writeMobileDefaultMarkdownDocMode(nextMode);
      }
      if (nextMode === 'read') {
        if (!dirtyRef.current) {
          setDocMode('read');
          return;
        }
        if (autoSaveActiveRef.current && !pdfNotesDirtyRef.current) {
          if (props.saving) return;
          void saveDraftInPlace(true).then((ok) => {
            if (ok && mountedRef.current) setDocMode('read');
          });
          return;
        }
        confirmLeaveOrAction(
          () => {
            const restored = base.current.content;
            draftRef.current = restored;
            setDraft(restored);
            setConflictPaused(false);
            setDocMode('read');
          },
          () => {
            setDocMode('read');
          },
        );
        return;
      }
      if (nextMode === 'split' && props.isWide && props.padShowSplitChat && props.onToggleSplit) {
        props.onToggleSplit();
      }
      enterEditMode(nextMode);
    },
    [confirmLeaveOrAction, docMode, enterEditMode, props, saveDraftInPlace],
  );

  const [firstInput, setFirstInput] = useState(false);
  useEffect(() => {
    if (!autoStart.current || !editable || !isMarkdown) return;
    autoStart.current = false;
    setFirstInput(true);
    enterEditMode('live');
  }, [editable, enterEditMode, isMarkdown]);

  // Document-level hardware keyboard shortcuts (`⌘S` save, `⌘E` toggle Read/Edit, `⌘F` Outline/Find)
  const docShortcutsActive = props.isFocused !== false && !isPdf;
  useKeyCommand(
    'saveDoc',
    () => {
      if (hasActiveModalKeyScope() || !editable || !editing) return false;
      void saveDraftInPlace(false);
      return true;
    },
    docShortcutsActive && editable && editing,
  );
  useKeyCommand(
    'toggleEditMode',
    () => {
      if (hasActiveModalKeyScope() || !editable) return false;
      if (docMode === 'read') {
        handleChangeDocMode(isMarkdown ? 'live' : 'source');
      } else {
        handleChangeDocMode('read');
      }
      return true;
    },
    docShortcutsActive && editable,
  );
  useKeyCommand(
    'findInDoc',
    () => {
      if (hasActiveModalKeyScope() || !isMarkdown) return false;
      setOutlineOpen(true);
      return true;
    },
    docShortcutsActive && isMarkdown,
  );
  useKeyCommand(
    'toggleOutline',
    () => {
      if (hasActiveModalKeyScope() || !props.isWide || !props.onToggleContextRail) return false;
      props.onToggleContextRail();
      return true;
    },
    Boolean(props.isFocused !== false && props.isWide && props.onToggleContextRail),
  );

  const parentRelDir = useMemo(() => {
    const slash = file.relPath.lastIndexOf('/');
    return slash > 0 ? file.relPath.slice(0, slash) : '';
  }, [file.relPath]);

  const openExtractModal = useCallback(
    (selectedText: string, replaceRange?: { start: number; end: number }) => {
      if (!props.projectId || !editable || !isOnline || !props.onExtractSelectionToNewNote) return;
      setExtractSnapshot({
        scopeKey: effectiveScopeKey,
        projectId: props.projectId,
        sourceRelPath: file.relPath,
        parentRelDir,
        text: selectedText,
        canReplaceSource: Boolean(editing && isMarkdown && replaceRange),
        replaceStart: replaceRange?.start,
        replaceEnd: replaceRange?.end,
      });
    },
    [editable, editing, effectiveScopeKey, file.relPath, isMarkdown, isOnline, parentRelDir, props],
  );

  // Reading Mode native inline text selection context (`UIEditMenuInteraction` / Android `ActionMode`)
  const canAskInChat = Boolean(props.onAskAiSelection && isOnline);
  const canExtract = Boolean(editable && isOnline && props.onExtractSelectionToNewNote);
  const canAppendDaily = Boolean(editable && isOnline && props.dailyNoteEnabled && props.onAppendSelectionToDaily);

  const readingSelectionCtx = useMemo<MobileInlineSelectionContextValue | null>(() => {
    const plan = buildMobileSelectionActionPlan(
      {
        surface: 'project_file',
        canAskAi: canAskInChat,
        canFactCheck: Boolean(props.onFactCheckSelection && isOnline),
        canExtractNote: canExtract,
        canAppendDaily,
        canCopyMarkdown: false,
      },
      language,
    );
    return {
      menuActions: plan.nativeMenuActions,
      onSelectionAction: (actionId, excerpt) => {
        if (actionId === 'ask_ai') {
          props.onAskAiSelection?.(excerpt);
        } else if (actionId === 'fact_check') {
          props.onFactCheckSelection?.(excerpt);
        } else if (actionId === 'extract_note') {
          openExtractModal(excerpt);
        } else if (actionId === 'append_daily') {
          void props.onAppendSelectionToDaily?.(excerpt);
        } else if (actionId === 'copy_markdown') {
          void Clipboard.setStringAsync(excerpt).then(() => {
            mobileToast.success(t('mobile.projects.copiedMarkdownToast'));
          });
        } else if (actionId === 'share') {
          void Share.share({ message: excerpt, title: file.name }).catch(() => {});
        }
      },
    };
  }, [canAppendDaily, canAskInChat, canExtract, file.name, isMarkdown, isOnline, language, openExtractModal, props, t]);

  const dailyNavNode =
    isMarkdown && props.dailyNoteEnabled && props.supportsV10 ? (
      <MobileProjectDailyNavBar
        theme={theme}
        language={language}
        projectId={props.projectId}
        relPath={file.relPath}
        dailyEnabled={props.dailyNoteEnabled}
        supportsV10={props.supportsV10}
        isOnline={isOnline}
        canEdit={editable}
        onOpenRelPath={(rel) => props.onOpenLinkedFile?.(rel)}
        onMutatedAndReload={() => {
          void props.onRefreshDir?.();
          props.onReloadCurrentFile?.();
        }}
      />
    ) : null;

  const frontmatterNode =
    isMarkdown && props.onPatchFrontmatter ? (
      <MobileFrontmatterEditor
        theme={theme}
        language={language}
        fileKey={file.relPath}
        forceAddSeq={forceAddPropertySeq}
        frontmatter={effectiveFrontmatter}
        schemaFields={props.schemaFields}
        editable={editable}
        onPatchFrontmatter={handleFrontmatterPatch}
      />
    ) : null;

  // Omit the bottom backlinks footer on Pad (`isWide`) where the right Document Context Rail owns backlinks/context.
  const backlinksFooterNode =
    !props.isWide && isMarkdown && (props.backlinks?.length ?? 0) > 0 ? (
      <View style={styles.backlinksQuietWrap}>
        <Pressable onPress={() => setBacklinksExpanded((v) => !v)} hitSlop={6} style={styles.backlinksTrigger}>
          <Reicon name={backlinksExpanded ? 'chevronDown' : 'chevronRight'} color={c.muted} size={12} boxSize={14} />
          <Text style={[styles.sectionLabel, { color: c.muted }]}>
            {t('mobile.projects.backlinksTitle', { count: props.backlinks?.length ?? 0 })}
          </Text>
        </Pressable>
        {backlinksExpanded ? (
          <View style={[styles.frontmatterRail, { borderLeftColor: c.border }]}>
            {props.backlinks?.map((bl) => (
              <Pressable
                key={bl.relPath}
                onPress={() => props.onOpenLinkedFile?.(bl.relPath)}
                style={styles.relatedRow}
              >
                <Text style={[styles.fileName, { color: c.text }]}>{bl.title}</Text>
                <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                  {bl.relPath}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    ) : null;

  const bottomSafeClearance = props.floatingChatClearance ? 76 : 36;
  const splitDraft = isMarkdown ? splitProjectFrontmatter(draft) : { frontmatterBlock: '', body: draft };
  const activeMarkdownBody = editing ? splitDraft.body : rawDisplayProse;

  const handleSaveCsvStructure = useCallback(
    async (nextCsvText: string): Promise<boolean> => {
      if (!editable) return false;
      const prevContent = draftRef.current;
      draftRef.current = nextCsvText;
      setDraft(nextCsvText);
      try {
        const res = await props.onSaveContent(nextCsvText, base.current.sha256);
        const ok = typeof res === 'object' ? res.ok : Boolean(res);
        if (ok && mountedRef.current) {
          const savedSha = typeof res === 'object' && res.ok ? res.sha256 : (file.sha256 ?? base.current.sha256);
          base.current = { content: nextCsvText, sha256: savedSha };
          setConfirmedDiskContent(nextCsvText);
          return true;
        }
        if (mountedRef.current) {
          draftRef.current = prevContent;
          setDraft(prevContent);
        }
        return false;
      } catch {
        if (mountedRef.current) {
          draftRef.current = prevContent;
          setDraft(prevContent);
        }
        return false;
      }
    },
    [editable, file.sha256, props],
  );

  const contextRailNode =
    props.isWide && (props.showDockedContextRail || props.showContextAsSheet) ? (
      <MobileProjectContextRail
        theme={theme}
        language={language}
        projectId={props.projectId}
        relPath={file.relPath}
        markdownContent={activeMarkdownBody}
        isMarkdown={isMarkdown}
        supportsV10={Boolean(props.supportsV10)}
        isOnline={isOnline}
        canEdit={editable}
        fsRevision={props.fsRevision}
        width={props.contextRailWidth ?? 224}
        asSheet={Boolean(props.showContextAsSheet)}
        visible
        fallbackBacklinks={props.backlinks}
        onClose={() => props.onToggleContextRail?.()}
        onJumpHeading={(h) => {
          if (editing) {
            setJumpToOffset({ offset: h.offset, length: h.title.length, seq: Date.now() });
          } else {
            const totalLines = Math.max(1, activeMarkdownBody.split('\n').length - 1);
            viewport.scrollToRatio(h.lineIndex / totalLines);
          }
        }}
        onOpenFile={(rel, line) => {
          if (line && props.onOpenFileAtLine) props.onOpenFileAtLine(rel, line);
          else props.onOpenLinkedFile?.(rel);
        }}
        onCreateOrOpenWikiTarget={(target) => props.onOpenWikiLink?.(target)}
        onMutated={() => props.onReloadCurrentFile?.()}
      />
    ) : null;

  const primaryStageBody = (
    <MobileProjectPrimaryStageContent
      theme={theme}
      language={language}
      scopeKey={effectiveScopeKey}
      hostId={props.hostId}
      projectId={props.projectId}
      file={file}
      isWide={props.isWide}
      isOnline={isOnline}
      offlineCached={props.offlineCached}
      editable={editable}
      editing={editing}
      canEdit={props.canEdit}
      isOwner={props.isOwner}
      supportsV2={props.supportsV2}
      supportsV9={props.supportsV9}
      isPdf={isPdf}
      isMarkdown={isMarkdown}
      isHtml={isHtml}
      isCode={isCode}
      isImage={isImage}
      isAudio={isAudio}
      docMode={docMode}
      pdfHeaderMode={pdfHeaderMode}
      onChangePdfHeaderMode={setPdfHeaderMode}
      pdfNotesWidth={props.pdfNotesWidth}
      onChangePdfNotesWidth={props.onChangePdfNotesWidth}
      htmlSourceMode={htmlSourceMode}
      showRelated={showRelated}
      relatedConversations={props.relatedConversations}
      displayProse={displayProse}
      splitDraftBody={splitDraft.body}
      bottomSafeClearance={bottomSafeClearance}
      firstInput={firstInput}
      onClearFirstInput={() => setFirstInput(false)}
      snippetTarget={snippetTarget}
      canInsertImage={props.canInsertImage}
      canAiInlineEdit={Boolean(props.supportsV2 && isOnline && props.onRunAiInlineEdit && isMarkdown)}
      uploadingImage={props.uploadingImage}
      jumpToOffset={jumpToOffset}
      targetPage={props.targetPage}
      targetPageSeq={props.targetPageSeq}
      targetLine={props.targetLine}
      targetLineEnd={props.targetLineEnd}
      targetLineSeq={props.targetLineSeq}
      transcribeProgress={props.transcribeProgress}
      viewport={viewport}
      readingSelectionCtx={readingSelectionCtx}
      dailyNavNode={dailyNavNode}
      frontmatterNode={frontmatterNode}
      backlinksFooterNode={backlinksFooterNode}
      pdfAnnotations={props.pdfAnnotations}
      onConfirmSelectRelatedFromPdf={(conv) =>
        confirmLeaveOrAction(() => {
          setPdfNotesDirty(false);
          props.onSelectConversation(conv);
        })
      }
      onSelectConversation={props.onSelectConversation}
      onEditorBodyChange={(nextBody) =>
        handleDraftChange(isMarkdown ? joinProjectFrontmatter(splitDraft.frontmatterBlock, nextBody) : nextBody)
      }
      onSaveCsvContent={handleSaveCsvStructure}
      onPickInsertImage={props.onPickInsertImage}
      onSearchWikiTargets={props.onSearchWikiTargets}
      onRequestAiInlineEdit={setAiSelection}
      onAskAiSelection={props.onAskAiSelection}
      onOpenSelectionActions={setEditorSelectionMenu}
      onResolveLocalImage={props.onResolveLocalImage}
      onOpenPdfCitation={props.onOpenPdfCitation}
      onOpenWikiLink={props.onOpenWikiLink}
      onToggleTaskCheckbox={props.onToggleTaskCheckbox}
      onDownloadProjectPdf={props.onDownloadProjectPdf}
      onDownloadProjectMedia={props.onDownloadProjectMedia}
      onLoadPdfInfo={props.onLoadPdfInfo}
      onCreatePdfHighlight={props.onCreatePdfHighlight}
      onUpdatePdfHighlight={props.onUpdatePdfHighlight}
      onDeletePdfHighlight={props.onDeletePdfHighlight}
      onOcrPdfPages={props.onOcrPdfPages}
      onExtractPdfTableWithAi={props.onExtractPdfTableWithAi}
      onAskPdfPrompt={props.onAskPdfPrompt}
      onAnalyzeImage={props.onAnalyzeImage}
      onTranscribeAudio={props.onTranscribeAudio}
      onLoadRichPreview={props.onLoadRichPreview}
      onReadSpreadsheetSheet={props.onReadSpreadsheetSheet}
      onReadSpreadsheetCell={props.onReadSpreadsheetCell}
      onEditSpreadsheetCell={props.onEditSpreadsheetCell}
      onRenderHtml={props.onRenderHtml}
      onBundledHtmlChange={handleBundledHtmlChange}
      onShareHtml={handleShareHtmlDoc}
      onOpenCompanionNotes={props.onOpenCompanionNotes}
      onReadCompanionNotes={props.onReadCompanionNotes}
      onSaveCompanionNotes={props.onSaveCompanionNotes}
      onPdfNotesDirtyChange={setPdfNotesDirty}
    />
  );

  return (
    <View style={[styles.viewerRoot, { backgroundColor: c.background }]}>
      {props.isWide &&
      !props.zenMode &&
      props.tabs &&
      props.tabs.length > 0 &&
      props.onSelectTab &&
      props.onCloseTab ? (
        <MobileProjectTabsBar
          theme={theme}
          language={language}
          tabs={props.tabs}
          closedTabs={props.closedTabs}
          activeRelPath={file.relPath}
          secondaryRelPath={props.secondaryRelPath}
          canDualDocSplit={props.canDualDocSplit}
          canGoBack={Boolean(props.canHistoryBack)}
          canGoForward={Boolean(props.canHistoryForward)}
          backTargetName={props.historyBackName}
          forwardTargetName={props.historyForwardName}
          onGoBack={() => props.onHistoryBack?.()}
          onGoForward={() => props.onHistoryForward?.()}
          onSelectTab={(rel) => props.onSelectTab?.(rel)}
          onCloseTab={(rel) => props.onCloseTab?.(rel)}
          onOpenSecondary={props.onOpenSecondary}
          onCloseSecondary={props.onCloseSecondary}
          onCloseOtherTabs={props.onCloseOtherTabs}
          onCloseTabsToRight={props.onCloseTabsToRight}
          onCloseAllTabs={props.onCloseAllTabs}
          onReopenClosedTab={props.onReopenClosedTab}
        />
      ) : null}

      <View style={props.isWide && props.zenMode ? { paddingRight: 104 } : undefined}>
        <MobileProjectBreadcrumbHeader
          theme={theme}
          language={language}
          scopeKey={effectiveScopeKey}
          isWide={Boolean(props.isWide)}
          relPath={file.relPath}
          fileName={file.name}
          isMarkdown={isMarkdown}
          isHtml={isHtml}
          isCsv={isCsv}
          isPdf={isPdf}
          pdfMode={pdfHeaderMode}
          onChangePdfMode={setPdfHeaderMode}
          editable={editable}
          aiReadOnly={file.capability.aiReadOnly}
          offlineCached={props.offlineCached}
          dirty={dirty}
          saving={props.saving}
          docMode={docMode}
          autoSaveState={autoSaveVisualState}
          isSpeaking={isReadingThisDoc}
          canQuoteDoc={Boolean(props.onQuoteCurrentDocInChat && isOnline)}
          padShowSplitChat={props.padShowSplitChat}
          padChatFloating={props.padChatFloating}
          contextRailOpen={props.contextRailOpen}
          onToggleContextRail={props.onToggleContextRail}
          hasRelatedDot={props.relatedConversations.length > 0}
          canManageEntry={Boolean(props.canEdit && isOnline && (props.isOwner || !file.capability.aiReadOnly))}
          onBackToFiles={() => props.onBack()}
          onStopSpeaking={stopMobileSpeechTts}
          onChangeDocMode={handleChangeDocMode}
          onManualSave={() => {
            if (conflictPaused && props.onOpenDraftConflict) {
              props.onOpenDraftConflict(draftRef.current);
              return;
            }
            void saveDraftInPlace(false);
          }}
          onQuoteDocInChat={props.onQuoteCurrentDocInChat}
          onToggleSplitChat={props.onToggleSplit}
          onOpenMore={() => setMoreSheetOpen(true)}
          onListDir={props.onListDir}
          onOpenSiblingFile={(rel) => (props.onOpenSiblingFile ?? props.onOpenLinkedFile)?.(rel)}
          onOpenFolderView={props.onOpenFolderView}
          onRevealInTree={props.onRevealInTree}
          onCreateInDir={props.onCreateInDir}
          onRenameCurrentFile={props.onRenameCurrentFile}
        />
      </View>

      <MobileProjectDocStageSplitBody
        theme={theme}
        language={language}
        projectId={props.projectId}
        cacheFence={props.cacheFence}
        secondaryRelPath={props.secondaryRelPath}
        canDualDocSplit={props.canDualDocSplit}
        dualDocRatio={props.dualDocRatio}
        isOnline={isOnline}
        supportsV2={Boolean(props.supportsV2)}
        supportsV9={Boolean(props.supportsV9)}
        fsRevision={props.fsRevision}
        primaryBody={primaryStageBody}
        contextRailNode={contextRailNode}
        onChangeDualDocRatio={props.onChangeDualDocRatio}
        onFocusSecondaryInMain={(rel) => {
          props.onCloseSecondary?.();
          props.onSelectTab?.(rel);
        }}
        onCloseSecondary={props.onCloseSecondary}
        onOpenWikiLink={props.onOpenWikiLink}
        onOpenPdfCitation={props.onOpenPdfCitation}
        onDownloadProjectPdf={props.onDownloadProjectPdf}
      />

      <MobileProjectViewerOverlays
        theme={theme}
        language={language}
        isWide={props.isWide}
        effectiveScopeKey={effectiveScopeKey}
        projectId={props.projectId}
        file={file}
        isMarkdown={isMarkdown}
        isHtml={isHtml}
        isCode={isCode}
        isPdf={isPdf}
        isImage={isImage}
        isAudio={isAudio}
        editable={editable}
        editing={editing}
        dirty={dirty}
        isOnline={isOnline}
        supportsV2={props.supportsV2}
        offlineCached={props.offlineCached}
        autoSaveSupported={autoSaveSupported}
        autoSavePrefEnabled={autoSavePrefEnabled}
        hasPropertiesSection={Boolean(effectiveFrontmatter && Object.keys(effectiveFrontmatter).length > 0)}
        canAddProperty={Boolean(isMarkdown && editable && props.onPatchFrontmatter)}
        canReadDocAloud={canReadDocAloud}
        isReadingThisDoc={isReadingThisDoc}
        canSelectFullText={
          (isMarkdown || isCode || (file.capability.tier === 'editable' && !file.csvPreview && !isHtml)) &&
          displayProse.trim().length > 0
        }
        htmlSourceMode={htmlSourceMode}
        relatedConversationsCount={props.relatedConversations.length}
        showRelated={showRelated}
        splitToggleLabel={props.splitToggleLabel}
        outlineOpen={outlineOpen}
        outlineContent={editing ? splitDraft.body : rawDisplayProse}
        aiSelection={aiSelection}
        editorSelectionMenu={editorSelectionMenu}
        extractSnapshot={extractSnapshot}
        moreSheetOpen={moreSheetOpen}
        selectionSheetRequest={selectionSheetRequest}
        canAskInChat={canAskInChat}
        canFactCheck={Boolean(props.onFactCheckSelection && isOnline)}
        canExtract={canExtract}
        canAppendDaily={canAppendDaily}
        getLatestDraft={() => draftRef.current}
        isMountedForSource={(src) => mountedRef.current && fileRelPathRef.current === src}
        isStillEditing={() => editingRef.current}
        readingProgress={() => viewport.progress.current}
        onJumpFromOutline={(offset, length) => {
          if (editing) {
            setJumpToOffset({ offset, length, seq: Date.now() });
          } else {
            const totalChars = Math.max(1, activeMarkdownBody.length);
            viewport.scrollToRatio(offset / totalChars);
          }
        }}
        onCloseOutline={() => setOutlineOpen(false)}
        onRunAiInlineEdit={props.onRunAiInlineEdit}
        onCancelAiInlineEdit={props.onCancelAiInlineEdit}
        onApplyDraftChange={handleDraftChange}
        onSetAiSelection={setAiSelection}
        onCloseEditorSelectionMenu={() => setEditorSelectionMenu(null)}
        onAskAiSelection={props.onAskAiSelection}
        onFactCheckSelection={props.onFactCheckSelection}
        onOpenExtractModal={openExtractModal}
        onAppendSelectionToDaily={props.onAppendSelectionToDaily}
        onCloseExtractModal={() => setExtractSnapshot(null)}
        onExtractSelectionToNewNote={props.onExtractSelectionToNewNote}
        onCloseMoreSheet={() => setMoreSheetOpen(false)}
        onMoreModalDismissed={() => moreModalTransitionRef.current?.notifyDismissed()}
        onToggleSplit={props.onToggleSplit}
        onToggleAutoSave={(next) => {
          setAutoSavePrefEnabled(next);
          if (next) setConflictPaused(false);
        }}
        onAddFirstProperty={() => setForceAddPropertySeq((s) => s + 1)}
        onToggleReadAloud={handleToggleReadDocAloud}
        onOpenOutlineFromMore={() => runAfterMoreSheetDismiss(() => setOutlineOpen(true))}
        onOpenFullTextSelectionFromMore={() =>
          runAfterMoreSheetDismiss(() =>
            setSelectionSheetRequest({
              text: isCode ? (file.content ?? displayProse) : displayProse,
              title: file.name,
              mode: isCode ? 'code' : isMarkdown ? 'markdown' : 'plain',
              surface: 'project_file',
              canAskAi: canAskInChat,
              canFactCheck: Boolean(props.onFactCheckSelection && isOnline),
              canExtractNote: canExtract,
              canAppendDaily,
            }),
          )
        }
        onCopyMarkdown={handleCopyMarkdownDoc}
        onShareMarkdownFormat={(fmt) => runAfterMoreSheetDismiss(() => void shareMarkdownFormat(fmt))}
        onToggleHtmlSourceMode={() => setHtmlSourceMode((v) => !v)}
        onShareHtml={() => runAfterMoreSheetDismiss(() => handleShareHtmlDoc())}
        onOpenCompanionNotes={props.onOpenCompanionNotes ? (rel) => props.onOpenCompanionNotes?.(rel, true) : undefined}
        onToggleRelatedConversations={() => setShowRelated((v) => !v)}
        onCloseSelectionSheet={() => setSelectionSheetRequest(null)}
      />
    </View>
  );
}
