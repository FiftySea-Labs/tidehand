import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, Share, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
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
import { shareFileSafely } from '../media/safeSharing';
import { buildMobileSelectionActionPlan } from '../selection/selectionActionPlan';
import type { MobileInlineSelectionContextValue } from '../selection/selectionContext';
import { createModalTransitionController, type ModalTransitionController } from '../ui/modalTransition';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { isMobileAutoSaveEligibleFile, useMobileProjectAutoSavePref } from './editor/mobileAutoSavePref';
import {
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  persistMobileProjectEdit,
  refreshedDraftBase,
  showMobileUnsavedAlert,
} from './editor/mobileDraftStore';
import {
  reconcileInPlaceSaveBaseline,
  sanitizeProjectShareFileStem,
  type MobileProjectSaveResult,
} from './editor/mobileEditorDomainHelpers';
import { MobileFrontmatterEditor, type MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { type MobileEditorSelectionSnapshot, MobileMarkdownEditor } from './editor/MobileMarkdownEditor';
import { MobileProjectPdfView } from './MobileProjectPdfView';
import { MobileProjectReadStageBody } from './MobileProjectReadStageBody';
import { MobileProjectViewerOverlays } from './MobileProjectViewerOverlays';
import {
  MobileProjectBreadcrumbHeader,
  type MobileAutoSaveVisualState,
  type MobileDocViewMode,
} from './navigation/MobileProjectBreadcrumbHeader';
import { MobileProjectTabsBar } from './navigation/MobileProjectTabsBar';
import type { MobileProjectDocTab } from './navigation/useMobileProjectTabs';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
} from './projectClient';
import {
  formatProjectWikiLinksForPreview,
  joinProjectFrontmatter,
  splitProjectFrontmatter,
  stripProjectFrontmatter,
} from './projectMarkdownHelpers';
import {
  buildStandaloneProjectExportHtml,
  isProjectAudioExt,
  isProjectCodeExt,
  isProjectHtmlExt,
  isProjectImageExt,
  type MobileProjectHtmlRenderResult,
  type MobileProjectOcrPdfPagesResult,
  type MobileProjectPdfAnnotation,
  type MobileProjectPdfHighlightColor,
  type MobileProjectPdfHighlightRect,
  type MobileProjectPdfInfoResult,
  type MobileProjectRichPreviewResult,
  type MobileProjectSpreadsheetCellReadResult,
  type MobileProjectSpreadsheetEditCellResult,
  type MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import type { ExtractSelectionSnapshot } from './selection/MobileProjectDocSelectionSheet';
import { useProjectReaderViewport } from './useProjectReaderViewport';

const AUTO_SAVE_DEBOUNCE_MS = 1500;

export function MobileProjectFileViewer(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey?: string;
  hostId?: string;
  projectId?: string;
  projectName?: string;
  file: MobileProjectFileReadResult;
  tabs?: readonly MobileProjectDocTab[];
  canHistoryBack?: boolean;
  canHistoryForward?: boolean;
  historyBackName?: string;
  historyForwardName?: string;
  onHistoryBack?: () => void;
  onHistoryForward?: () => void;
  onSelectTab?: (relPath: string) => void;
  onCloseTab?: (relPath: string) => void;
  onListDir?: (relDir: string) => Promise<MobileProjectDirResponse>;
  onOpenFolderView?: (relDir: string) => void;
  onRevealInTree?: (relPath: string) => void;
  onCreateInDir?: (relDir: string) => void;
  onRenameCurrentFile?: () => void;
  onQuoteCurrentDocInChat?: () => void;
  padShowSplitChat?: boolean;
  floatingChatClearance?: boolean;
  dailyNoteEnabled?: boolean;
  onExtractSelectionToNewNote?: (params: {
    parentRelDir: string;
    fileName: string;
    content: string;
  }) => Promise<{ relPath: string } | null>;
  onAppendSelectionToDaily?: (selectedText: string) => Promise<void>;
  onFactCheckSelection?: (selectedText: string) => void;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached?: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canInsertImage?: boolean;
  supportsV2?: boolean;
  supportsV9?: boolean;
  isOnline?: boolean;
  uploadingImage?: boolean;
  isOwner?: boolean;
  isWide?: boolean;
  isFocused?: boolean;
  saving: boolean;
  resetEditSeq?: number;
  targetPage?: number;
  targetPageSeq?: number;
  targetLine?: number;
  targetLineEnd?: number;
  targetLineSeq?: number;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  onBack: () => void;
  onSaveContent: (content: string, baseSha256: string) => Promise<boolean | MobileProjectSaveResult>;
  onRegisterLeaveGuard?: (guard: ((proceed: () => void) => void) | null) => void;
  onPatchFrontmatter?: (
    patch: Record<string, MobileProjectFrontmatterValue | null>,
    targetRelPath?: string,
  ) => Promise<boolean | undefined>;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict?: (localDraft: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onDownloadProjectMedia?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  pdfAnnotations?: readonly MobileProjectPdfAnnotation[];
  onCreatePdfHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onUpdatePdfHighlight?: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDeletePdfHighlight?: (ann: MobileProjectPdfAnnotation) => Promise<void>;
  onOcrPdfPages?: (relPath: string, pages: number[]) => Promise<MobileProjectOcrPdfPagesResult>;
  onExtractPdfTableWithAi?: (relPath: string, page: number) => void;
  onAskPdfPrompt?: (prompt: string) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onLoadRichPreview?: (relPath: string, sheet?: string, chapter?: number) => Promise<MobileProjectRichPreviewResult>;
  onReadSpreadsheetSheet?: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadSpreadsheetCell?: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditSpreadsheetCell?: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRunAiInlineEdit?: (params: {
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId: string;
  }) => Promise<{ rewrittenText: string }>;
  onCancelAiInlineEdit?: (requestId: string) => Promise<void>;
  onAskAiSelection?: (selectedText: string) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenLinkedFile?: (relPath: string) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const [docMode, setDocMode] = useState<MobileDocViewMode>('read');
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

  // Smoothly converge `split` mode to `live` if iPad shrinks to compact or opens right-hand split chat on 11-inch width.
  useEffect(() => {
    if (docMode === 'split' && (!props.isWide || props.padShowSplitChat)) {
      setDocMode('live');
    }
  }, [docMode, props.isWide, props.padShowSplitChat]);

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
      setDocMode('read');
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

  const isMarkdown = file.ext === '.md' || file.ext === '.markdown';
  const isHtml = isProjectHtmlExt(file.ext);
  const isPdf = file.ext.toLowerCase() === '.pdf';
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
    if (!isHtml || !FileSystem.cacheDirectory) return;
    const rawContent = editing ? draft : (bundledHtmlRef.current ?? file.content ?? '');
    const stem = file.name.replace(/\.html?$/i, '') || 'page';
    const safeStem = sanitizeProjectShareFileStem(stem, 'page');
    void (async () => {
      try {
        const uri = `${FileSystem.cacheDirectory}${safeStem}-${Date.now()}.html`;
        await FileSystem.writeAsStringAsync(uri, rawContent, { encoding: FileSystem.EncodingType.UTF8 });
        const shared = await shareFileSafely(uri, { mimeType: 'text/html', dialogTitle: file.name });
        if (!shared.ok && shared.reason !== 'busy') {
          mobileToast.error(shared.reason || t('mobile.projects.exportShare'));
        }
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  const shareMarkdownFormat = async (format: 'md' | 'html') => {
    if (!isMarkdown || !FileSystem.cacheDirectory) return;
    const rawContent = editing ? draft : (file.content ?? '');
    const stem = file.name.replace(/\.(md|markdown)$/i, '') || 'document';
    try {
      const ext = format === 'html' ? 'html' : 'md';
      const mime = format === 'html' ? 'text/html' : 'text/markdown';
      const body =
        format === 'html'
          ? buildStandaloneProjectExportHtml(stem, rawContent, { text: c.text, background: c.background })
          : rawContent;
      const safeStem = sanitizeProjectShareFileStem(stem, 'document');
      const uri = `${FileSystem.cacheDirectory}${safeStem}-${Date.now()}.${ext}`;
      await FileSystem.writeAsStringAsync(uri, body, { encoding: FileSystem.EncodingType.UTF8 });
      const shared = await shareFileSafely(uri, { mimeType: mime, dialogTitle: `${stem}.${ext}` });
      if (!shared.ok && shared.reason !== 'busy') {
        mobileToast.error(shared.reason || t('mobile.projects.exportShare'));
      }
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyMarkdownDoc = () => {
    const rawContent = editing ? draft : (file.content ?? '');
    void Clipboard.setStringAsync(rawContent)
      .then(() => {
        mobileToast.success(t('mobile.projects.copiedMarkdownToast'));
      })
      .catch((err) => {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      });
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
  const cardL2 = [styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }];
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

  const backlinksFooterNode =
    isMarkdown && (props.backlinks?.length ?? 0) > 0 ? (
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

  return (
    <View style={[styles.viewerRoot, { backgroundColor: c.background }]}>
      {props.isWide && props.tabs && props.tabs.length > 0 && props.onSelectTab && props.onCloseTab ? (
        <MobileProjectTabsBar
          theme={theme}
          language={language}
          tabs={props.tabs}
          activeRelPath={file.relPath}
          canGoBack={Boolean(props.canHistoryBack)}
          canGoForward={Boolean(props.canHistoryForward)}
          backTargetName={props.historyBackName}
          forwardTargetName={props.historyForwardName}
          onGoBack={() => props.onHistoryBack?.()}
          onGoForward={() => props.onHistoryForward?.()}
          onSelectTab={(rel) => props.onSelectTab?.(rel)}
          onCloseTab={(rel) => props.onCloseTab?.(rel)}
        />
      ) : null}

      <MobileProjectBreadcrumbHeader
        theme={theme}
        language={language}
        scopeKey={effectiveScopeKey}
        isWide={Boolean(props.isWide)}
        relPath={file.relPath}
        fileName={file.name}
        isMarkdown={isMarkdown}
        isHtml={isHtml}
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
        onOpenSiblingFile={(rel) => props.onOpenLinkedFile?.(rel)}
        onOpenFolderView={props.onOpenFolderView}
        onRevealInTree={props.onRevealInTree}
        onCreateInDir={props.onCreateInDir}
        onRenameCurrentFile={props.onRenameCurrentFile}
      />

      {isPdf && file.capability.tier !== 'editable' ? (
        <View style={styles.viewerRoot}>
          {props.offlineCached ? (
            <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
              <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
                <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
              </View>
            </View>
          ) : null}
          {showRelated ? (
            <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
              <View style={cardL2}>
                {props.relatedConversations.length === 0 ? (
                  <Text style={[styles.metaText, { color: c.muted }]}>
                    {t('mobile.projects.noRelatedConversations')}
                  </Text>
                ) : (
                  props.relatedConversations.map((conv) => (
                    <Pressable
                      key={conv.sessionId}
                      onPress={() =>
                        confirmLeaveOrAction(() => {
                          setPdfNotesDirty(false);
                          props.onSelectConversation(conv);
                        })
                      }
                      style={styles.relatedRow}
                    >
                      <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                        {conv.title}
                      </Text>
                      <Text style={[styles.metaText, { color: c.muted }]}>{conv.entityName}</Text>
                    </Pressable>
                  ))
                )}
              </View>
            </View>
          ) : null}
          <MobileProjectPdfView
            snippetTarget={snippetTarget}
            theme={theme}
            language={language}
            file={file}
            canEdit={Boolean(
              props.canEdit &&
                !props.offlineCached &&
                isOnline &&
                (props.isOwner === true || !file.capability.aiReadOnly),
            )}
            isWide={props.isWide}
            targetPage={props.targetPage}
            targetPageSeq={props.targetPageSeq}
            onDownloadProjectPdf={props.onDownloadProjectPdf}
            onLoadPdfInfo={props.onLoadPdfInfo}
            annotations={props.pdfAnnotations}
            onCreateHighlight={props.onCreatePdfHighlight}
            onUpdateHighlight={props.onUpdatePdfHighlight}
            onDeleteHighlight={props.onDeletePdfHighlight}
            onOcrPdfPages={props.onOcrPdfPages}
            onExtractTableWithAi={props.onExtractPdfTableWithAi}
            onAskPdfPrompt={props.onAskPdfPrompt}
            onOpenStandaloneNotes={props.onOpenCompanionNotes}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onSaveCompanionNotes={props.onSaveCompanionNotes}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
            onNotesDirtyChange={setPdfNotesDirty}
          />
        </View>
      ) : editing && file.capability.tier === 'editable' ? (
        <MobileMarkdownEditor
          fillHeight
          frameless
          keyboardDockEnabled
          keyboardHeight={viewport.keyboard}
          isWide={props.isWide}
          mode={docMode}
          headerSlot={frontmatterNode}
          extraFooterSlot={backlinksFooterNode}
          bottomClearance={bottomSafeClearance}
          focusAtEnd={firstInput}
          onInitialFocus={() => setFirstInput(false)}
          snippetTarget={snippetTarget}
          theme={theme}
          language={language}
          value={splitDraft.body}
          isMarkdown={isMarkdown}
          canInsertImage={Boolean(props.canInsertImage && isMarkdown)}
          canAiInlineEdit={Boolean(props.supportsV2 && isOnline && props.onRunAiInlineEdit && isMarkdown)}
          uploadingImage={props.uploadingImage}
          jumpToOffset={jumpToOffset}
          onChange={(nextBody) =>
            handleDraftChange(isMarkdown ? joinProjectFrontmatter(splitDraft.frontmatterBlock, nextBody) : nextBody)
          }
          onPickInsertImage={props.onPickInsertImage}
          onSearchWikiTargets={props.onSearchWikiTargets}
          onRequestAiInlineEdit={setAiSelection}
          onAskAiSelection={props.onAskAiSelection}
          onOpenSelectionActions={setEditorSelectionMenu}
          onResolveLocalImage={props.onResolveLocalImage}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
        />
      ) : (
        <MobileProjectReadStageBody
          theme={theme}
          language={language}
          hostId={props.hostId}
          projectId={props.projectId}
          file={file}
          isWide={props.isWide}
          isOnline={isOnline}
          offlineCached={props.offlineCached}
          editable={editable}
          canEdit={props.canEdit}
          supportsV2={props.supportsV2}
          supportsV9={props.supportsV9}
          isMarkdown={isMarkdown}
          isHtml={isHtml}
          isCode={isCode}
          isImage={isImage}
          isAudio={isAudio}
          htmlSourceMode={htmlSourceMode}
          showRelated={showRelated}
          relatedConversations={props.relatedConversations}
          displayProse={displayProse}
          bottomSafeClearance={bottomSafeClearance}
          targetLine={props.targetLine}
          targetLineEnd={props.targetLineEnd}
          targetLineSeq={props.targetLineSeq}
          transcribeProgress={props.transcribeProgress}
          viewport={viewport}
          readingSelectionCtx={readingSelectionCtx}
          frontmatterNode={frontmatterNode}
          backlinksFooterNode={backlinksFooterNode}
          onSelectConversation={props.onSelectConversation}
          onRenderHtml={props.onRenderHtml}
          onBundledHtmlChange={handleBundledHtmlChange}
          onShareHtml={handleShareHtmlDoc}
          onResolveLocalImage={props.onResolveLocalImage}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
          onToggleTaskCheckbox={props.onToggleTaskCheckbox}
          onAnalyzeImage={props.onAnalyzeImage}
          onTranscribeAudio={props.onTranscribeAudio}
          onReadCompanionNotes={props.onReadCompanionNotes}
          onOpenCompanionNotes={props.onOpenCompanionNotes}
          onDownloadProjectMedia={props.onDownloadProjectMedia}
          onLoadRichPreview={props.onLoadRichPreview}
          onReadSpreadsheetSheet={props.onReadSpreadsheetSheet}
          onReadSpreadsheetCell={props.onReadSpreadsheetCell}
          onEditSpreadsheetCell={props.onEditSpreadsheetCell}
        />
      )}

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
          if (!editing && editable) enterEditMode('live');
          setJumpToOffset({ offset, length, seq: Date.now() });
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
