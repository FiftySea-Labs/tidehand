import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, Match, Show, Switch } from 'solid-js';
import type { ProjectBacklinkEntry, ProjectFrontmatterValue, ProjectPropertiesSummary } from '../../../shared/projects';
import { createHostQuery } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import { parseDraftFrontmatter } from './editor/frontmatterDraft';
import { resolveProjectMarkdownImageUrl } from './editor/projectAssetUrlCache';
import {
  buildProjectReloadDiskReset,
  runProjectFrontmatterPatch,
  runProjectSaveConflictCopy,
  runProjectSaveCsvEdit,
  saveProjectTextFileWithConflict,
  useProjectStageAutosaveAndPreviewEffects,
  useProjectWikiHoverPreview,
} from './editor/editorHelpers';
import { readDefaultMarkdownDocMode, writeDefaultMarkdownDocMode } from './editor/projectDocModePref';
import {
  deleteProjectDraft,
  loadProjectDraft,
  readProjectAutoSavePref,
  saveProjectDraft,
  writeProjectAutoSavePref,
} from './editor/projectDraftStore';
import { runProjectFileExportAction } from './editor/projectExportActions';
import {
  canSpeakProjectFile,
  isProjectFileCurrentlyReading,
  type ProjectFileStageProps,
  runProjectFileLineJump,
  toggleProjectFileSpeech,
} from './editor/projectSpeechActions';
import { useDesktopProjectFolderViewMode } from './editor/projectFolderViewPrefs';
import {
  attachUnsavedBeforeUnloadGuard,
  buildExternalConflictPatch,
  handleProjectReadingClick,
  jumpToProjectHeading,
  registerLocalProjectVideoStream,
  resolveAndOpenProjectLink,
  runAnalyzeOpenProjectImage,
} from './editor/projectReadingActions';
import { useProjectFileStageFsSync } from './editor/useProjectFileStageSync';
import type { ProjectEditorMode, ProjectEditorSelectionAction } from './editor/ProjectMarkdownEditor';
import { ProjectEditableDocView } from './ProjectEditableDocView';
import type {
  ProjectActiveSelection,
  ProjectFileReadResult,
  ProjectListDirResponse,
  ProjectConversationSummary,
} from './live-types';
import {
  extractOutlineHeadings,
  IMAGE_EXTS,
  isAudioFile,
  isRichPreviewSelection,
  preprocessProjectReadingMarkdown,
  resolveProjectSelectionExt,
  resolveSchemaForRelPath,
  serializeCsv,
  VIDEO_EXTS,
  type DocStageMode,
  type OutlineHeading,
} from './project-file-utils';
import { useProjectCompanionNotes, useProjectPdfViewState } from './useProjectCompanionNotes';
import { useProjectHtmlPreview } from './useProjectHtmlPreview';
import { useProjectSpreadsheetStage } from './useProjectSpreadsheetStage';
import { ProjectContextRail } from './ProjectContextRail';
import { ProjectCsvEditor } from './ProjectCsvEditor';
import { ProjectExternalConflictBanner, ProjectHtmlStageView } from './ProjectFileStagePanels';
import { ProjectFileToolbar } from './ProjectFileToolbar';
import { ProjectHoverPreviewCard } from './ProjectHoverPreviewCard';
import { ProjectNonEditableStage } from './ProjectNonEditableStage';
import { ProjectPluginViewerStage } from './ProjectPluginViewerStage';
import type { ProjectRichPreviewPayload } from './ProjectRichPreview';
import { ProjectSpreadsheetEditor } from './ProjectSpreadsheetEditor';
import { ProjectFolderStageBody, ProjectStageDialogs } from './ProjectStageDialogs';

export function ProjectFileStage(props: ProjectFileStageProps) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [docMode, setDocMode] = createSignal<DocStageMode>('read');
  const [analyzingImage, setAnalyzingImage] = createSignal(false);
  const [editDraft, setEditDraft] = createSignal('');
  const [dirty, setDirty] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [rawCsvMode, setRawCsvMode] = createSignal(false);
  const [csvHeaders, setCsvHeaders] = createSignal<string[]>([]);
  const [csvRows, setCsvRows] = createSignal<string[][]>([]);
  const [csvDirty, setCsvDirty] = createSignal(false);
  const [videoStreamUrl, setVideoStreamUrl] = createSignal<string>();
  const [selectedSheet, setSelectedSheet] = createSignal<string>();
  const [selectedChapter, setSelectedChapter] = createSignal<number>(1);
  const [relatedOpen, setRelatedOpen] = createSignal(false);
  const [localOutlineOpen, setLocalOutlineOpen] = createSignal(false);
  const outlineOpen = () => props.outlineOpen ?? localOutlineOpen();
  const setOutlineOpen = (next: boolean | ((prev: boolean) => boolean)) =>
    (props.onOutlineOpenChange ?? setLocalOutlineOpen)(typeof next === 'function' ? next(outlineOpen()) : next);
  const [backlinksOpen, setBacklinksOpen] = createSignal(false);
  const [scrollLine, setScrollLine] = createSignal<number>();
  const [scrollLineSeq, setScrollLineSeq] = createSignal(0);
  const [pendingAnchor, setPendingAnchor] = createSignal<string>();
  const [autoSaveEnabled, setAutoSaveEnabled] = createSignal<boolean>(readProjectAutoSavePref());
  const [editorComposing, setEditorComposing] = createSignal(false);
  const [splitPreviewText, setSplitPreviewText] = createSignal('');
  const [editorScrollSyncRatio, setEditorScrollSyncRatio] = createSignal<number>();
  const [lightboxImage, setLightboxImage] = createSignal<{ url: string; alt: string }>();
  let readingContainerRef: HTMLDivElement | undefined;
  let splitPreviewScrollRef: HTMLDivElement | undefined;
  let ignoreNextSplitPreviewScroll = false;
  const hostScope = () => remote.activeHost()?.hostId ?? 'local';
  const [externalConflict, setExternalConflict] = createSignal<{
    relPath: string;
    diskContent: string;
    diskSha256: string;
    showDiff: boolean;
  }>();
  const [keptDraftBaseSha256, setKeptDraftBaseSha256] = createSignal<string>();
  const [conflictState, setConflictState] = createSignal<{
    diskContent: string;
    diskSha256: string;
    localContent: string;
  }>();
  const [pendingNav, setPendingNav] = createSignal<ProjectActiveSelection | null | undefined>(undefined);
  const wikiHover = useProjectWikiHoverPreview(() => props.project.id);

  const dirQuery = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () =>
      props.selection.kind === 'dir'
        ? { projectId: props.project.id, relDir: props.selection.relPath, includeFrontmatter: true }
        : undefined,
    true,
  );

  const fileQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    true,
  );

  const canEditCurrentFile = createMemo(() => {
    const f = fileQuery.data();
    return Boolean(
      f?.capability.editable &&
        f.capability.tier === 'editable' &&
        props.canWrite &&
        (props.canManage !== false || !f.capability.aiReadOnly),
    );
  });

  runProjectFileLineJump({
    lineJump: () => props.lineJump,
    selectionLineNumber: () => props.selection.lineNumber,
    selectionKind: () => props.selection.kind,
    selectionRelPath: () => props.selection.relPath,
    loadedRelPath: () => fileQuery.data()?.relPath,
    fileTier: () => fileQuery.data()?.capability.tier,
    docMode,
    onEnterSourceMode: () => {
      if (canEditCurrentFile()) {
        startEdit('source');
      } else {
        setEditDraft(fileQuery.data()?.content ?? '');
        setDocMode('source');
      }
    },
    onEnterLivePreview: () => startEdit('live_preview'),
    setScrollLine,
    setScrollLineSeq,
  });

  const selectionExt = createMemo(() => resolveProjectSelectionExt(props.selection, fileQuery.data()));

  const spreadsheet = useProjectSpreadsheetStage({
    file: () => fileQuery.data(),
    selectionExt,
    isRemote: () => remote.isRemote(),
    activeHostCapabilities: () => remote.activeHost()?.capabilities,
    canWrite: () => props.canWrite,
    canEditCurrentFile,
  });

  const isRichPreviewExt = createMemo(() =>
    isRichPreviewSelection({
      ext: selectionExt(),
      isSpreadsheet: spreadsheet.isSpreadsheetFile(),
      relPath: props.selection.relPath,
      file: fileQuery.data(),
    }),
  );

  const htmlPreview = useProjectHtmlPreview({
    projectId: () => props.project.id,
    selection: () => props.selection,
    file: () => fileQuery.data(),
    docMode,
    editDraft,
    isRemote: () => remote.isRemote(),
  });

  const richPreviewQuery = createHostQuery<ProjectRichPreviewPayload>(
    'projects.files.preview',
    () =>
      props.selection.kind === 'file' && isRichPreviewExt()
        ? {
            projectId: props.project.id,
            relPath: props.selection.relPath,
            ...(selectedSheet() ? { sheet: selectedSheet() } : {}),
            ...(selectionExt() === '.epub' ? { chapter: selectedChapter() } : {}),
          }
        : undefined,
    false,
  );

  const propsSummaryQuery = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => (props.selection.kind === 'file' ? { projectId: props.project.id } : undefined),
    false,
  );

  const backlinksQuery = createHostQuery<{ backlinks: ProjectBacklinkEntry[] }>(
    'projects.files.backlinks',
    () =>
      props.selection.kind === 'file' && (selectionExt() === '.md' || selectionExt() === '.markdown')
        ? { projectId: props.project.id, relPath: props.selection.relPath }
        : undefined,
    false,
  );

  const pdfState = useProjectPdfViewState({
    selectionKey: () => `${props.selection.kind}:${props.selection.relPath}`,
    file: () => fileQuery.data(),
    targetPage: () => props.pdfTargetPage,
    targetPageSeq: () => props.pdfTargetPageSeq,
    onOpenExternalCitation: props.onOpenPdfCitation,
  });

  const companionNotes = useProjectCompanionNotes({
    projectId: () => props.project.id,
    file: () => fileQuery.data(),
    canWrite: () => props.canWrite,
    pdfPageAnchor: pdfState.pageAnchor,
    onEnsurePdfSplit: pdfState.ensureSplit,
    onSavingChange: setSaving,
    onFileMutated: props.onFileMutated,
    onRefreshParentFile: () => fileQuery.refresh(),
  });

  const relatedConvs = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.forFile',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    false,
  );

  createKeyedEffect(
    () => `${props.project.id}:${props.selection.kind}:${props.selection.relPath}`,
    () => {
      setDocMode('read');
      setDirty(false);
      setCsvDirty(false);
      setRawCsvMode(false);
      companionNotes.resetForSelection();
      setRelatedOpen(false);
      setOutlineOpen(false);
      setBacklinksOpen(false);
      setVideoStreamUrl(undefined);
      setSelectedSheet(undefined);
      setSelectedChapter(1);
      spreadsheet.resetForSelection();
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      setConflictState(undefined);
      setLightboxImage(undefined);
      htmlPreview.resetForSelection();
      setScrollLine(props.selection.lineNumber);
      setScrollLineSeq((v) => v + 1);
    },
  );

  // Auto-open editable Markdown in user's preferred mode (Live Preview by default).
  let autoOpenedKey = '';
  createEffect(
    () => ({ f: fileQuery.data(), canEdit: canEditCurrentFile(), isMd: isMarkdownFile(), kind: props.selection.kind }),
    ({ f, canEdit, isMd, kind }) => {
      if (kind !== 'file' || !f || !canEdit || !isMd) return;
      const key = `${props.project.id}:${f.relPath}`;
      if (autoOpenedKey === key) return;
      autoOpenedKey = key;
      const pref = readDefaultMarkdownDocMode();
      if (pref !== 'read' && docMode() === 'read') {
        startEdit(pref === 'split' ? (props.isFullWidth ? 'split' : 'live_preview') : pref);
      }
    },
  );

  // Register local video preview stream URL (PDFs stream via ProjectPdfReader).
  createEffect(
    () => ({ f: fileQuery.data(), isRemote: remote.isRemote() }),
    ({ f, isRemote }) => {
      if (!f || isRemote || isAudioFile(f) || !VIDEO_EXTS.has(f.ext.toLowerCase())) {
        setVideoStreamUrl(undefined);
        return;
      }
      let cancelled = false;
      void registerLocalProjectVideoStream({ projectId: props.project.id, relPath: f.relPath }).then((url) => {
        if (!cancelled) setVideoStreamUrl(url);
      });
      return () => {
        cancelled = true;
      };
    },
  );

  useProjectFileStageFsSync({
    projectId: () => props.project.id,
    selection: () => props.selection,
    lastFsDelta: () => props.lastFsDelta,
    file: () => fileQuery.data(),
    dirty,
    csvDirty,
    keptDraftBaseSha256,
    companionNotesRelPath: companionNotes.relPath,
    companionNotesEditing: companionNotes.editing,
    refreshDir: () => dirQuery.refresh(),
    refreshFile: () => fileQuery.refresh(),
    refreshSpreadsheet: spreadsheet.refreshIfActive,
    refreshCompanionNotes: () => companionNotes.refresh(),
    shouldRefreshHtmlForDelta: htmlPreview.shouldRefreshForDelta,
    refreshHtml: () => htmlPreview.refresh(),
    setExternalConflict,
  });

  const externalConflictDiffText = createMemo(() => {
    const conflict = externalConflict();
    if (!conflict?.showDiff) return '';
    return buildExternalConflictPatch(
      conflict.relPath,
      conflict.diskContent,
      csvDirty() ? serializeCsv(csvHeaders(), csvRows()) : editDraft(),
    );
  });

  function exitEditToRead(opts?: { clearDraft?: boolean; clearCsv?: boolean }) {
    if (opts?.clearDraft) clearLocalDraft();
    setDirty(false);
    if (opts?.clearCsv) setCsvDirty(false);
    setConflictState(undefined);
    setExternalConflict(undefined);
    setKeptDraftBaseSha256(undefined);
    setDocMode('read');
  }

  function reloadFromExternalConflict() {
    exitEditToRead({ clearDraft: true, clearCsv: true });
    fileQuery.refresh();
  }

  function keepDraftOverExternalConflict() {
    const conflict = externalConflict();
    if (conflict?.diskSha256) {
      setKeptDraftBaseSha256(conflict.diskSha256);
    }
    setExternalConflict(undefined);
  }

  const { folderMode, setFolderMode } = useDesktopProjectFolderViewMode({
    hostId: hostScope,
    projectId: () => props.project.id,
    selection: () => props.selection,
    manifest: () => props.manifest,
    dirData: () => dirQuery.data(),
    imageExts: IMAGE_EXTS,
  });

  createEffect(
    () => fileQuery.data()?.csvPreview,
    (preview) => {
      if (!preview || csvDirty()) return;
      setCsvHeaders([...(preview.headers ?? [])]);
      setCsvRows((preview.rows ?? []).map((r) => [...r]));
    },
  );

  const isPdfFile = createMemo(() => fileQuery.data()?.ext.toLowerCase() === '.pdf');

  const isMarkdownFile = createMemo(() => {
    const ext = fileQuery.data()?.ext.toLowerCase() ?? '';
    return ext === '.md' || ext === '.markdown';
  });

  const outlineHeadings = createMemo(() => {
    if (!isMarkdownFile()) return [];
    const text = docMode() === 'read' ? (fileQuery.data()?.content ?? '') : editDraft();
    return extractOutlineHeadings(text);
  });

  const activeDirSchema = createMemo(() =>
    props.selection.kind === 'file' ? resolveSchemaForRelPath(props.manifest, props.selection.relPath) : undefined,
  );

  const effectiveFrontmatter = createMemo(() => {
    const f = fileQuery.data();
    if (!f) return undefined;
    if (docMode() !== 'read' && dirty() && isMarkdownFile()) {
      return parseDraftFrontmatter(editDraft());
    }
    return f.frontmatter;
  });

  createEffect(
    () => dirty() || csvDirty() || companionNotes.dirty(),
    (isDirty) => {
      props.onDirtyChange?.(isDirty);
      return isDirty ? attachUnsavedBeforeUnloadGuard() : undefined;
    },
  );

  useProjectStageAutosaveAndPreviewEffects({
    docMode,
    editDraft,
    fileRelPath: () => fileQuery.data()?.relPath ?? '',
    fileContent: () => fileQuery.data()?.content,
    isHtml: () => htmlPreview.isHtmlFile(),
    setSplitHtmlDraft: htmlPreview.setSplitHtmlDraft,
    setSplitPreviewText,
    autoSaveEnabled,
    dirty,
    editorComposing,
    hasConflict: () => Boolean(externalConflict() || conflictState()),
    saving,
    canEdit: canEditCurrentFile,
    onAutoSave: () => void saveTextEdit(undefined, false, true),
    pendingAnchor,
    selectionRelPath: () => props.selection.relPath,
    clearPendingAnchor: () => setPendingAnchor(undefined),
    onJumpHeading: (h) => jumpToHeading(h),
  });

  function clearLocalDraft(relPath?: string) {
    const target = relPath ?? fileQuery.data()?.relPath ?? props.selection.relPath;
    if (!target) return;
    void deleteProjectDraft(hostScope(), props.project.id, target);
  }

  function requestNavigation(next: ProjectActiveSelection | undefined) {
    if (dirty() || csvDirty() || companionNotes.dirty()) {
      setPendingNav(next ?? null);
      return;
    }
    props.onSelectEntry(next);
  }

  function startEdit(targetMode: ProjectEditorMode | 'split' = 'live_preview') {
    const f = fileQuery.data();
    if (!f) return;
    if (docMode() === 'read') {
      const initial = f.content ?? '';
      setEditDraft(initial);
      setKeptDraftBaseSha256(f.sha256 || undefined);
      if (targetMode === 'split') {
        if (htmlPreview.isHtmlFile()) {
          htmlPreview.setSplitHtmlDraft(initial);
        } else {
          setSplitPreviewText(preprocessProjectReadingMarkdown(initial, f.relPath));
        }
      }
      const openRel = f.relPath;
      const openSha = f.sha256 ?? '';
      void loadProjectDraft(hostScope(), props.project.id, openRel).then((stored) => {
        if (!stored || fileQuery.data()?.relPath !== openRel) return;
        if (stored.draft === initial) return;
        if (stored.baseSha256 === openSha) {
          setEditDraft(stored.draft);
          setDirty(true);
          toast.info(t('desktop.projects.draftRestored'));
        } else {
          // Disk changed since local draft was saved -> offer non-destructive conflict resolution.
          setEditDraft(stored.draft);
          setDirty(true);
          setConflictState({
            diskContent: initial,
            diskSha256: openSha,
            localContent: stored.draft,
          });
        }
      });
    } else if (targetMode === 'split') {
      if (htmlPreview.isHtmlFile()) {
        htmlPreview.setSplitHtmlDraft(editDraft());
      } else {
        setSplitPreviewText(preprocessProjectReadingMarkdown(editDraft(), f.relPath));
      }
    }
    const resolvedMode = isMarkdownFile()
      ? targetMode
      : htmlPreview.isHtmlFile() && targetMode === 'split'
        ? 'split'
        : 'source';
    setDocMode(resolvedMode);
    if (isMarkdownFile()) writeDefaultMarkdownDocMode(resolvedMode);
  }

  function handleDraftChange(next: string) {
    setEditDraft(next);
    const f = fileQuery.data();
    const isChanged = next !== (f?.content ?? '');
    setDirty(isChanged);
    if (f) {
      if (isChanged) {
        void saveProjectDraft({
          hostId: hostScope(),
          projectId: props.project.id,
          relPath: f.relPath,
          draft: next,
          baseSha256: keptDraftBaseSha256() ?? f.sha256 ?? '',
        });
      } else {
        void deleteProjectDraft(hostScope(), props.project.id, f.relPath);
      }
    }
  }

  async function saveTextEdit(overrideSha256?: string, exitToRead = false, silent = false): Promise<boolean> {
    const f = fileQuery.data();
    if (!f) return false;
    const targetProjectId = props.project.id;
    const targetRelPath = f.relPath;
    const submittedDraft = editDraft();
    setSaving(true);
    try {
      const result = await saveProjectTextFileWithConflict({
        projectId: targetProjectId,
        relPath: targetRelPath,
        content: submittedDraft,
        expectedSha256: overrideSha256 ?? keptDraftBaseSha256() ?? f.sha256,
        autoTouchFrontmatter: isMarkdownFile(),
      });
      if (props.project.id !== targetProjectId || fileQuery.data()?.relPath !== targetRelPath) {
        if (result.ok) {
          clearLocalDraft(targetRelPath);
          props.onFileMutated();
        }
        return result.ok;
      }
      if (!result.ok) {
        if (result.conflict) {
          setConflictState({ ...result.conflict, localContent: editDraft() });
        } else {
          toast.error(result.error === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : (result.error ?? ''));
        }
        return false;
      }
      if (result.sha256) setKeptDraftBaseSha256(result.sha256);
      setExternalConflict(undefined);
      setConflictState(undefined);
      const userTypedDuringSave = editDraft() !== submittedDraft;
      if (!userTypedDuringSave) {
        if (typeof result.content === 'string') setEditDraft(result.content);
        setDirty(false);
        props.onDirtyChange?.(false);
        clearLocalDraft(targetRelPath);
        if (exitToRead) {
          setDocMode('read');
          setKeptDraftBaseSha256(undefined);
        }
      } else {
        void saveProjectDraft({
          hostId: hostScope(),
          projectId: targetProjectId,
          relPath: targetRelPath,
          draft: editDraft(),
          baseSha256: result.sha256 ?? keptDraftBaseSha256() ?? f.sha256 ?? '',
        });
      }
      fileQuery.refresh();
      htmlPreview.refresh();
      backlinksQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      if (!silent) toast.success(t('desktop.projects.saved'));
      return !userTypedDuringSave;
    } finally {
      setSaving(false);
    }
  }

  const saveConflictCopy = () =>
    runProjectSaveConflictCopy({
      projectId: props.project.id,
      file: fileQuery.data(),
      localContent: conflictState()?.localContent,
      onSuccess: (relPath) => {
        exitEditToRead({ clearDraft: true });
        props.onFileMutated();
        toast.success(t('desktop.projects.saved'));
        props.onSelectEntry({ kind: 'file', relPath });
      },
      onError: (msg) => toast.error(msg),
    });

  const saveCsvEdit = () =>
    runProjectSaveCsvEdit({
      projectId: props.project.id,
      file: fileQuery.data(),
      headers: csvHeaders(),
      rows: csvRows(),
      expectedSha256: keptDraftBaseSha256(),
      setSaving,
      onSuccess: () => {
        setCsvDirty(false);
        setExternalConflict(undefined);
        setKeptDraftBaseSha256(undefined);
        props.onDirtyChange?.(false);
        fileQuery.refresh();
        props.onFileMutated();
        toast.success(t('desktop.projects.saved'));
      },
      onError: (isConflict, msg) => toast.error(isConflict ? t('desktop.projects.fileConflict') : msg),
    });

  const handlePatchFrontmatter = (patch: Record<string, ProjectFrontmatterValue | null>) =>
    runProjectFrontmatterPatch({
      projectId: props.project.id,
      file: fileQuery.data(),
      docMode: docMode(),
      dirty: dirty(),
      isMarkdown: isMarkdownFile(),
      editDraft: editDraft(),
      keptDraftBaseSha256: keptDraftBaseSha256(),
      patch,
      onDraftUpdated: (content) => {
        handleDraftChange(content);
        toast.info(t('desktop.projects.frontmatterDraftUpdated'));
      },
      onSaved: (content, sha256) => {
        if (docMode() !== 'read') {
          setEditDraft(content);
          setKeptDraftBaseSha256(sha256);
        }
        fileQuery.refresh();
        propsSummaryQuery.refresh();
        props.onFileMutated();
        toast.success(t('desktop.projects.saved'));
      },
      onError: (isConflict, msg) => toast.error(isConflict ? t('desktop.projects.fileConflict') : msg),
    });

  const handleAnalyzeOpenImage = () =>
    void runAnalyzeOpenProjectImage({
      projectId: props.project.id,
      relPath: fileQuery.data()?.relPath,
      language: language(),
      analyzing: analyzingImage(),
      setAnalyzing: setAnalyzingImage,
      onSuccess: (file) => {
        toast.success(t('desktop.projects.ocrDoneToast', { file }));
        fileQuery.refresh();
        companionNotes.refresh();
        props.onFileMutated();
      },
      onError: (msg) => toast.error(msg),
    });

  const jumpToHeading = (heading: OutlineHeading) =>
    jumpToProjectHeading({
      heading,
      docMode: docMode(),
      readingContainer: readingContainerRef,
      onJumpEditorLine: (line) => {
        setScrollLine(line);
        setScrollLineSeq((v) => v + 1);
      },
    });

  const resolveProjectImageForMarkdown = async (rawHref: string) => {
    const f = fileQuery.data();
    if (!f) return null;
    const r = await resolveProjectMarkdownImageUrl({
      hostScope: hostScope(),
      projectId: props.project.id,
      currentRelPath: f.relPath,
      rawHref,
    });
    return r ? { url: r.url, name: r.name } : null;
  };

  const handleExportAction = async (kind: 'rich' | 'html' | 'pdf') => {
    const f = fileQuery.data();
    if (!f) return;
    try {
      const content =
        docMode() === 'read' && htmlPreview.isHtmlFile()
          ? undefined
          : docMode() === 'read'
            ? (f.content ?? '')
            : editDraft();
      const outcome = await runProjectFileExportAction({
        kind,
        projectId: props.project.id,
        relPath: f.relPath,
        fileName: f.name,
        content,
        isMarkdown: isMarkdownFile(),
        isHtml: htmlPreview.isHtmlFile(),
        isRemote: remote.isRemote(),
      });
      if (outcome === 'copied') toast.success(t('desktop.projects.exportCopiedRichText'));
      else if (outcome === 'exported') toast.success(t('desktop.projects.exportSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const openProjectLinkTarget = (rawTarget: string) =>
    resolveAndOpenProjectLink({
      rawTarget,
      projectId: props.project.id,
      currentFile: fileQuery.data(),
      outlineHeadings: outlineHeadings(),
      onJumpPdfPage: pdfState.jumpToPage,
      onJumpHeading: (h) => jumpToHeading(h),
      onSetPendingAnchor: setPendingAnchor,
      onNavigate: requestNavigation,
      onNotFound: (target) => toast.info(t('desktop.projects.linkTargetNotFound', { target })),
      canCreateOnMiss: props.canWrite,
      defaultCreateDir: props.obsidianNewFileFolder,
      onCreatedFile: () => props.onFileMutated(),
    });

  const handleReadingInteraction = (event: MouseEvent) =>
    handleProjectReadingClick({
      event,
      project: props.project,
      currentFile: fileQuery.data(),
      canEdit: canEditCurrentFile(),
      isMarkdown: isMarkdownFile(),
      onOpenTarget: openProjectLinkTarget,
      onToggleInMemoryDraftCheckbox:
        docMode() === 'split'
          ? (idx) => {
              const next = toggleMarkdownTaskCheckboxAt(editDraft(), idx);
              if (next) handleDraftChange(next);
            }
          : undefined,
      onCheckboxSaved: () => {
        fileQuery.refresh();
        props.onFileMutated();
      },
      onError: (msg) => toast.error(msg),
    });

  const relatedList = () => relatedConvs.data()?.conversations ?? [];
  const backlinksList = () => backlinksQuery.data()?.backlinks ?? [];

  return (
    <section
      class={['project-file-stage', { 'is-full': props.isFullWidth }]}
      onMouseOver={wikiHover.handleMouseOver}
      onMouseOut={wikiHover.handleMouseOut}
    >
      <ProjectFileToolbar
        projectId={props.project.id}
        selection={props.selection}
        file={fileQuery.data()}
        dirty={dirty() || companionNotes.dirty()}
        csvDirty={csvDirty()}
        saving={saving()}
        folderMode={folderMode()}
        folderEntries={dirQuery.data()?.entries}
        onChangeFolderMode={setFolderMode}
        zenMode={props.zenMode}
        onToggleZenMode={props.onToggleZenMode}
        docMode={docMode()}
        canSplitView={props.isFullWidth}
        onSetDocModeRead={() => {
          if (isMarkdownFile()) writeDefaultMarkdownDocMode('read');
          if (dirty()) void saveTextEdit(undefined, true);
          else exitEditToRead();
        }}
        onStartEdit={startEdit}
        onCancelTextEdit={() => exitEditToRead({ clearDraft: true })}
        onSaveTextEdit={(exitToRead) => void saveTextEdit(undefined, exitToRead)}
        isMarkdownFile={isMarkdownFile()}
        isHtmlFile={htmlPreview.isHtmlFile()}
        onReloadHtml={htmlPreview.reload}
        onExpandHtml={htmlPreview.expand}
        onViewHtmlSourceReadOnly={() => {
          setEditDraft(fileQuery.data()?.content ?? '');
          setDocMode('source');
        }}
        canEditCurrentFile={canEditCurrentFile()}
        effectiveEditable={spreadsheet.effectiveEditable()}
        canRestoreHistory={spreadsheet.canRestoreHistory()}
        historySha256={spreadsheet.historySha256()}
        outlineOpen={outlineOpen()}
        hasOutline={isMarkdownFile()}
        onToggleOutline={() => setOutlineOpen((v) => !v)}
        canReadAloud={canSpeakProjectFile(fileQuery.data())}
        isReadingAloud={isProjectFileCurrentlyReading(props.project.id, fileQuery.data()?.relPath)}
        onToggleReadAloud={() => {
          const f = fileQuery.data();
          if (f)
            toggleProjectFileSpeech({
              project: props.project,
              file: f,
              overrideContent: docMode() !== 'read' ? editDraft() : undefined,
            });
        }}
        onCopyRichText={() => void handleExportAction('rich')}
        onExportHtml={() => void handleExportAction('html')}
        onExportPdf={() => void handleExportAction('pdf')}
        rawCsvMode={rawCsvMode()}
        onAddCsvRow={() => {
          setCsvDirty(true);
          setCsvRows((rows) => [...rows, csvHeaders().map(() => '')]);
        }}
        onSaveCsvEdit={() => void saveCsvEdit()}
        relatedOpen={relatedOpen()}
        onToggleRelated={() => setRelatedOpen((v) => !v)}
        onCloseRelated={() => setRelatedOpen(false)}
        relatedList={relatedList()}
        onOpenConversation={props.onOpenConversation}
        onQuoteFileToChat={props.onQuoteFileToChat}
        onFileRestored={() => {
          if (docMode() !== 'read') {
            exitEditToRead({ clearDraft: true });
          }
          spreadsheet.bumpReload();
          fileQuery.refresh();
          props.onFileMutated();
        }}
        onBackToChat={() => requestNavigation(undefined)}
      />

      <Show when={externalConflict()}>
        {(conflict) => (
          <ProjectExternalConflictBanner
            showDiff={conflict().showDiff}
            diffText={externalConflictDiffText()}
            onToggleDiff={() => setExternalConflict((cur) => (cur ? { ...cur, showDiff: !cur.showDiff } : undefined))}
            onReload={reloadFromExternalConflict}
            onKeepDraft={keepDraftOverExternalConflict}
          />
        )}
      </Show>

      <div class={['project-file-body', { 'is-pdf-stage': isPdfFile() }]}>
        <Show
          when={props.selection.kind === 'file'}
          fallback={
            <ProjectFolderStageBody
              hostId={hostScope()}
              projectId={props.project.id}
              relDir={props.selection.relPath}
              manifest={props.manifest}
              folderMode={folderMode()}
              entries={dirQuery.data()?.entries ?? []}
              canWrite={props.canWrite}
              canManage={props.canManage}
              onSelectEntry={(sel) => requestNavigation(sel)}
              onMutated={() => {
                dirQuery.refresh();
                props.onFileMutated();
              }}
            />
          }
        >
          <Show when={fileQuery.data()}>
            {(f) => {
              const wideCsv = () => Boolean(f().csvPreview && !rawCsvMode());
              const wideStage = () =>
                wideCsv() || spreadsheet.isSpreadsheetFile() || htmlPreview.isHtmlFile() || isPdfFile();
              return (
                <div class={['project-doc-layout', { 'is-pdf-stage': isPdfFile() }]}>
                  <div
                    class={[
                      'project-doc-measure',
                      { 'is-split': docMode() === 'split', 'is-wide': wideStage(), 'is-pdf-stage': isPdfFile() },
                    ]}
                  >
                    <Switch>
                      <Match when={spreadsheet.isSpreadsheetFile()}>
                        <ProjectSpreadsheetEditor
                          projectId={props.project.id}
                          relPath={f().relPath}
                          canWrite={props.canWrite}
                          reloadSeq={spreadsheet.reloadSeq()}
                          onStateChange={spreadsheet.setMeta}
                          onMutated={() => props.onFileMutated()}
                        />
                      </Match>

                      <Match when={wideCsv()}>
                        <ProjectCsvEditor
                          headers={csvHeaders()}
                          rows={csvRows()}
                          truncated={f().csvPreview?.truncated}
                          canWrite={canEditCurrentFile()}
                          onUpdateHeaders={(next) => {
                            setCsvDirty(true);
                            setCsvHeaders(next);
                          }}
                          onUpdateRows={(next) => {
                            setCsvDirty(true);
                            setCsvRows(next);
                          }}
                          onSwitchToRawSource={
                            canEditCurrentFile()
                              ? () => {
                                  setRawCsvMode(true);
                                  startEdit('source');
                                }
                              : undefined
                          }
                        />
                      </Match>

                      <Match
                        when={
                          f().capability.tier === 'editable' &&
                          docMode() === 'read' &&
                          Boolean(f().capability.viewerPluginId) &&
                          !remote.isRemote()
                        }
                      >
                        <ProjectPluginViewerStage
                          projectId={props.project.id}
                          file={f()}
                          onPluginChanged={() => {
                            fileQuery.refresh();
                            props.onFileMutated();
                          }}
                        />
                      </Match>

                      <Match when={f().capability.tier === 'editable'}>
                        <ProjectEditableDocView
                          projectId={props.project.id}
                          file={f()}
                          isMarkdownFile={isMarkdownFile()}
                          isHtmlFile={htmlPreview.isHtmlFile()}
                          htmlOversized={htmlPreview.isOversizedError()}
                          renderedHtml={htmlPreview.renderedHtml()}
                          htmlBlockedExternalCount={htmlPreview.externalInfo().count}
                          htmlBlockedExternalOrigins={htmlPreview.externalInfo().origins}
                          allowExternalAssets={htmlPreview.allowExternalAssets()}
                          htmlReloadSeq={htmlPreview.reloadSeq()}
                          htmlExpandSeq={htmlPreview.expandSeq()}
                          onToggleAllowExternalAssets={(next) => htmlPreview.setAllowExternalAssets(next)}
                          onOpenExternalHtml={
                            !remote.isRemote() ? () => htmlPreview.openExternal(f().relPath) : undefined
                          }
                          onSwitchHtmlToSource={() => {
                            if (canEditCurrentFile()) {
                              startEdit('source');
                            } else {
                              setEditDraft(f().content ?? '');
                              setDocMode('source');
                            }
                          }}
                          canEditCurrentFile={canEditCurrentFile()}
                          dailyJournalEnabled={props.dailyJournalEnabled}
                          documentTemplates={props.manifest?.documentTemplates}
                          docMode={docMode()}
                          editDraft={editDraft()}
                          splitPreviewText={splitPreviewText()}
                          effectiveFrontmatter={effectiveFrontmatter()}
                          schema={activeDirSchema()}
                          summary={propsSummaryQuery.data()}
                          scrollLine={scrollLine()}
                          scrollLineSeq={scrollLineSeq()}
                          autoSaveEnabled={autoSaveEnabled()}
                          autoSaveStatus={
                            externalConflict() || conflictState() ? 'paused' : saving() ? 'saving' : 'idle'
                          }
                          outlineOpen={outlineOpen()}
                          backlinksOpen={backlinksOpen()}
                          backlinks={backlinksList()}
                          editorScrollSyncRatio={editorScrollSyncRatio()}
                          setReadingContainerRef={(el) => {
                            readingContainerRef = el;
                          }}
                          setSplitPreviewScrollRef={(el) => {
                            splitPreviewScrollRef = el;
                          }}
                          onSplitPreviewScroll={(el) => {
                            if (ignoreNextSplitPreviewScroll) {
                              ignoreNextSplitPreviewScroll = false;
                              return;
                            }
                            const max = el.scrollHeight - el.clientHeight;
                            if (max > 0) setEditorScrollSyncRatio(Math.max(0, Math.min(1, el.scrollTop / max)));
                          }}
                          onEditorScrollRatio={(ratio) => {
                            if (!splitPreviewScrollRef) return;
                            const max = splitPreviewScrollRef.scrollHeight - splitPreviewScrollRef.clientHeight;
                            if (max <= 0) return;
                            ignoreNextSplitPreviewScroll = true;
                            splitPreviewScrollRef.scrollTop = Math.round(ratio * max);
                          }}
                          onToggleAutoSave={(next) => {
                            setAutoSaveEnabled(next);
                            writeProjectAutoSavePref(next);
                          }}
                          onDraftChange={handleDraftChange}
                          onSave={() => void saveTextEdit(undefined, false)}
                          onOpenLink={(target) => void openProjectLinkTarget(target)}
                          onToggleOutline={() => setOutlineOpen((v) => !v)}
                          onToggleBacklinks={() => setBacklinksOpen((v) => !v)}
                          onSelectBacklink={(relPath) => requestNavigation({ kind: 'file', relPath })}
                          onPatchFrontmatter={handlePatchFrontmatter}
                          onFilterByTag={(tag) => props.onOpenSearchWithQuery?.(`tag:${tag}`)}
                          onReadingInteraction={(e) => void handleReadingInteraction(e)}
                          resolveLocalImageUrl={resolveProjectImageForMarkdown}
                          onOpenImageLightbox={(url, alt) => setLightboxImage({ url, alt })}
                          onComposingChange={setEditorComposing}
                          onOpenPdfCitation={props.onOpenPdfCitation}
                          onAskAiSelection={
                            props.onAskAiSelection
                              ? (act: ProjectEditorSelectionAction) =>
                                  props.onAskAiSelection?.({
                                    relPath: f().relPath,
                                    selectedText: act.selectedText,
                                    promptPrefix: act.promptPrefix,
                                  })
                              : undefined
                          }
                          onAssetSaved={() => props.onFileMutated()}
                          onPluginChanged={() => {
                            fileQuery.refresh();
                            props.onFileMutated();
                          }}
                        />
                      </Match>

                      <Match when={htmlPreview.isHtmlFile()}>
                        <Show
                          when={docMode() !== 'source'}
                          fallback={<pre class="project-l2-card">{f().content ?? ''}</pre>}
                        >
                          <ProjectHtmlStageView
                            title={f().name}
                            html={htmlPreview.renderedHtml() ?? f().content ?? ''}
                            oversized={htmlPreview.isOversizedError()}
                            allowExternalAssets={htmlPreview.allowExternalAssets()}
                            blockedExternalCount={htmlPreview.externalInfo().count}
                            blockedExternalOrigins={htmlPreview.externalInfo().origins}
                            reloadSeq={htmlPreview.reloadSeq()}
                            expandSeq={htmlPreview.expandSeq()}
                            onToggleAllowExternalAssets={(next) => htmlPreview.setAllowExternalAssets(next)}
                            onOpenExternal={
                              !remote.isRemote() ? () => htmlPreview.openExternal(f().relPath) : undefined
                            }
                            onSwitchToSource={() => {
                              setEditDraft(f().content ?? '');
                              setDocMode('source');
                            }}
                          />
                        </Show>
                      </Match>

                      <Match when={true}>
                        <ProjectNonEditableStage
                          projectId={props.project.id}
                          file={f()}
                          canWrite={props.canWrite}
                          saving={saving()}
                          pdfView={pdfState.view()}
                          onChangePdfView={pdfState.setView}
                          pdfPageAnchor={pdfState.pageAnchor()}
                          pdfPageJumpSeq={pdfState.pageJumpSeq()}
                          pdfTotalPages={pdfState.totalPages()}
                          onPdfPageChange={pdfState.setPageProgress}
                          onChangePdfPageDirect={pdfState.setPageAnchor}
                          videoStreamUrl={videoStreamUrl()}
                          richPreview={richPreviewQuery.data()}
                          selectedSheet={selectedSheet()}
                          onSelectSheet={setSelectedSheet}
                          selectedChapter={selectedChapter()}
                          onSelectChapter={setSelectedChapter}
                          analyzingImage={analyzingImage()}
                          onAnalyzeImage={() => void handleAnalyzeOpenImage()}
                          companionNotes={companionNotes}
                          onAskPdfPrompt={props.onAskPdfPrompt}
                          onCompanionCitationClick={pdfState.handleCitationClick}
                          onOpenLink={(target) => void openProjectLinkTarget(target)}
                          onOpenStandaloneNotes={(relPath) => requestNavigation({ kind: 'file', relPath })}
                          onAskAiSelection={props.onAskAiSelection}
                          resolveLocalImageUrl={resolveProjectImageForMarkdown}
                          onOpenImageLightbox={(url, alt) => setLightboxImage({ url, alt })}
                          onAssetSaved={() => props.onFileMutated()}
                          transcribeProgress={props.lastFsDelta?.event.transcribeProgress}
                          onAudioMutated={() => {
                            fileQuery.refresh();
                            props.onFileMutated();
                          }}
                        />
                      </Match>
                    </Switch>
                  </div>

                  <Show when={outlineOpen() && isMarkdownFile()}>
                    <ProjectContextRail
                      projectId={props.project.id}
                      relPath={f().relPath}
                      headings={outlineHeadings()}
                      canWrite={canEditCurrentFile()}
                      onJumpHeading={jumpToHeading}
                      onOpenFile={(relPath, lineNumber) => requestNavigation({ kind: 'file', relPath, lineNumber })}
                      onCreateOrOpenLink={(target) => void openProjectLinkTarget(target)}
                      onInsertWikiLink={
                        canEditCurrentFile()
                          ? (target) => {
                              if (docMode() === 'read') startEdit('live_preview');
                              handleDraftChange(`${editDraft()}\n[[${target}]]`);
                            }
                          : undefined
                      }
                      onMutated={() => {
                        fileQuery.refresh();
                        backlinksQuery.refresh();
                        props.onFileMutated();
                      }}
                    />
                  </Show>
                </div>
              );
            }}
          </Show>
        </Show>
      </div>

      <ProjectHoverPreviewCard
        preview={wikiHover.preview()}
        onOpen={(relPath) => requestNavigation({ kind: 'file', relPath })}
        onDismiss={wikiHover.dismiss}
      />
      <ProjectStageDialogs
        relPath={props.selection.relPath}
        saving={saving()}
        lightboxImage={lightboxImage()}
        onCloseLightbox={() => setLightboxImage(undefined)}
        conflictState={conflictState()}
        onReloadDisk={(diskContent) =>
          buildProjectReloadDiskReset({
            diskContent,
            diskSha: conflictState()?.diskSha256,
            clearLocalDraft,
            setEditDraft,
            setDirty,
            setConflictState,
            setExternalConflict,
            setKeptDraftBaseSha256,
            refreshFile: () => fileQuery.refresh(),
          })
        }
        onOverwriteDisk={(diskSha256) => void saveTextEdit(diskSha256, false)}
        onSaveConflictCopy={() => void saveConflictCopy()}
        onCloseConflict={() => setConflictState(undefined)}
        pendingNavOpen={pendingNav() !== undefined}
        onStayUnsaved={() => setPendingNav(undefined)}
        onDiscardUnsaved={() => {
          const target = pendingNav();
          setPendingNav(undefined);
          clearLocalDraft();
          setDirty(false);
          setCsvDirty(false);
          companionNotes.setDirty(false);
          props.onDirtyChange?.(false);
          props.onSelectEntry(target ?? undefined);
        }}
        onSaveAndLeave={() => {
          const target = pendingNav();
          setPendingNav(undefined);
          const saveAction = companionNotes.dirty()
            ? companionNotes.save({ exitEdit: true }).then(() => !companionNotes.dirty())
            : csvDirty() && !rawCsvMode()
              ? saveCsvEdit()
              : saveTextEdit(undefined, true);
          void saveAction.then((ok) => {
            if (ok) {
              props.onDirtyChange?.(false);
              props.onSelectEntry(target ?? undefined);
            }
          });
        }}
      />
    </section>
  );
}
