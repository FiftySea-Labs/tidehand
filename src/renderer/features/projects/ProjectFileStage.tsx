import { createTwoFilesPatch } from 'diff';
import { findOutlineHeadingByAnchor, toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, Match, Show, Switch } from 'solid-js';
import type {
  ProjectBacklinkEntry,
  ProjectFrontmatterValue,
  ProjectFsDeltaEvent,
  ProjectManifestV1,
  ProjectPropertiesSummary,
} from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import { applyFrontmatterPatchToDraft, parseDraftFrontmatter } from './editor/frontmatterDraft';
import { resolveProjectMarkdownImageUrl } from './editor/projectAssetUrlCache';
import {
  deleteProjectDraft,
  loadProjectDraft,
  readProjectAutoSavePref,
  saveProjectDraft,
  writeProjectAutoSavePref,
} from './editor/projectDraftStore';
import { runProjectFileExportAction } from './editor/projectExportActions';
import {
  analyzeProjectImageFile,
  attachUnsavedBeforeUnloadGuard,
  checkExternalFileConflict,
  createProjectConflictCopyFile,
  handleProjectReadingClick,
  jumpToProjectHeading,
  pickSmartFolderViewMode,
  registerLocalProjectVideoStream,
  resolveAndOpenProjectLink,
  writeProjectSimpleTextFile,
} from './editor/projectReadingActions';
import type { ProjectEditorMode, ProjectEditorSelectionAction } from './editor/ProjectMarkdownEditor';
import { ProjectEditableDocView } from './ProjectEditableDocView';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileReadResult,
  ProjectFolderViewMode,
  ProjectListDirResponse,
  ProjectRecord,
} from './live-types';
import {
  extractOutlineHeadings,
  IMAGE_EXTS,
  isAudioFile,
  preprocessProjectReadingMarkdown,
  resolveSchemaForRelPath,
  RICH_PREVIEW_EXTS,
  serializeCsv,
  VIDEO_EXTS,
  type DocStageMode,
  type OutlineHeading,
} from './project-file-utils';
import { useProjectCompanionNotes, useProjectPdfViewState } from './useProjectCompanionNotes';
import { useProjectHtmlPreview } from './useProjectHtmlPreview';
import { ProjectCsvEditor } from './ProjectCsvEditor';
import { ProjectExternalConflictBanner, ProjectHtmlStageView, ProjectOutlineRail } from './ProjectFileStagePanels';
import { ProjectFileToolbar } from './ProjectFileToolbar';
import { ProjectNonEditableStage } from './ProjectNonEditableStage';
import { ProjectPluginViewerStage } from './ProjectPluginViewerStage';
import type { ProjectRichPreviewPayload } from './ProjectRichPreview';
import { ProjectFolderStageBody, ProjectStageDialogs } from './ProjectStageDialogs';

export function ProjectFileStage(props: {
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  selection: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage?: boolean;
  lastFsDelta?: { seq: number; event: ProjectFsDeltaEvent };
  pdfTargetPage?: number;
  pdfTargetPageSeq?: number;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onOpenSearchWithQuery?: (query: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  onDirtyChange?: (isDirty: boolean) => void;
  onFileMutated: () => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [folderMode, setFolderMode] = createSignal<ProjectFolderViewMode>('list');
  const [docMode, setDocMode] = createSignal<DocStageMode>('read');
  const [analyzingImage, setAnalyzingImage] = createSignal(false);
  const [editDraft, setEditDraft] = createSignal('');
  const [dirty, setDirty] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [rawCsvMode, setRawCsvMode] = createSignal(false);
  const [csvHeaders, setCsvHeaders] = createSignal<string[]>([]);
  const [csvRows, setCsvRows] = createSignal<string[][]>([]);
  const [csvDirty, setCsvDirty] = createSignal(false);
  const [folderModePickedFor, setFolderModePickedFor] = createSignal<string>();
  const [videoStreamUrl, setVideoStreamUrl] = createSignal<string>();
  const [selectedSheet, setSelectedSheet] = createSignal<string>();
  const [relatedOpen, setRelatedOpen] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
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

  const isRichPreviewExt = createMemo(() => {
    const f = fileQuery.data();
    if (!f || isAudioFile(f)) return false;
    return RICH_PREVIEW_EXTS.has(f.ext.toLowerCase());
  });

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
      props.selection.kind === 'file' && (fileQuery.data()?.ext === '.md' || fileQuery.data()?.ext === '.markdown')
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
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      setConflictState(undefined);
      setLightboxImage(undefined);
      htmlPreview.resetForSelection();
      setScrollLine(props.selection.lineNumber);
      setScrollLineSeq((v) => v + 1);
    },
  );

  createEffect(
    () => ({
      ln: props.selection.lineNumber,
      relPath: props.selection.relPath,
      loadedRelPath: fileQuery.data()?.relPath,
    }),
    ({ ln, relPath, loadedRelPath }) => {
      if (!ln || ln <= 0 || loadedRelPath !== relPath) return;
      setScrollLine(ln);
      if (docMode() === 'read' && fileQuery.data()?.capability.tier === 'editable') {
        startEdit('live_preview');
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

  // Hot-sync open directory/file on external FS deltas; surface calm L2 conflict banner when dirty.
  createEffect(
    () => props.lastFsDelta,
    (deltaState) => {
      if (!deltaState) return;
      const ev = deltaState.event;
      if (ev.projectId !== props.project.id) return;
      if (props.selection.kind === 'dir') {
        dirQuery.refresh();
        return;
      }
      const openRel = props.selection.relPath;
      const notesRel = companionNotes.relPath();
      const fileTouched = ev.fullRefresh || ev.relPaths.includes(openRel);
      const notesTouched = Boolean(notesRel && (ev.fullRefresh || ev.relPaths.includes(notesRel)));
      if (notesTouched && !companionNotes.editing()) {
        companionNotes.refresh();
        // Refresh parent file metadata too so newly created or externally deleted `.notes.md`
        // updates `file.capability.companionNotesRelPath` and immediately exits/enters empty state.
        fileQuery.refresh();
      }
      if (!fileTouched) {
        if (!dirty() && htmlPreview.shouldRefreshForDelta(ev.relPaths)) {
          htmlPreview.refresh();
        }
        return;
      }
      if (!dirty() && !csvDirty()) {
        fileQuery.refresh();
        htmlPreview.refresh();
        return;
      }
      let cancelled = false;
      void checkExternalFileConflict({
        projectId: props.project.id,
        relPath: openRel,
        knownSha256: keptDraftBaseSha256() ?? fileQuery.data()?.sha256 ?? '',
      })
        .then((conflict) => {
          if (cancelled || !conflict || props.selection.relPath !== openRel) return;
          setExternalConflict((prev) => ({
            relPath: openRel,
            ...conflict,
            showDiff: prev?.showDiff ?? false,
          }));
        })
        .catch(() => {
          // Ignore transient read errors while external editors are mid-save.
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const externalConflictDiffText = createMemo(() => {
    const conflict = externalConflict();
    if (!conflict?.showDiff) return '';
    const myDraft = csvDirty() ? serializeCsv(csvHeaders(), csvRows()) : editDraft();
    return createTwoFilesPatch(
      `${conflict.relPath} (disk)`,
      `${conflict.relPath} (my draft)`,
      conflict.diskContent,
      myDraft,
      '',
      '',
      { context: 3 },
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

  // Pick smart default folder view once per opened directory (never overriding user toggles on refresh).
  createEffect(
    () => dirQuery.data(),
    (data) => {
      if (!data || props.selection.kind !== 'dir') return;
      if (folderModePickedFor() === props.selection.relPath) return;
      setFolderModePickedFor(props.selection.relPath);
      setFolderMode(pickSmartFolderViewMode(data.entries, IMAGE_EXTS));
    },
  );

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

  const canEditCurrentFile = createMemo(() => {
    const f = fileQuery.data();
    return Boolean(
      f?.capability.editable &&
        f.capability.tier === 'editable' &&
        props.canWrite &&
        (props.canManage !== false || !f.capability.aiReadOnly),
    );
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

  // Debounce Split preview rendering (120ms for Markdown, 250ms for HTML) for smooth typing.
  createEffect(
    () => ({
      mode: docMode(),
      draft: editDraft(),
      relPath: fileQuery.data()?.relPath ?? '',
      html: htmlPreview.isHtmlFile(),
    }),
    ({ mode, draft, relPath, html }) => {
      if (mode !== 'split') return;
      const delay = html ? 250 : 120;
      const timer = window.setTimeout(() => {
        if (html) {
          htmlPreview.setSplitHtmlDraft(draft);
        } else {
          setSplitPreviewText(preprocessProjectReadingMarkdown(draft, relPath));
        }
      }, delay);
      return () => window.clearTimeout(timer);
    },
  );

  // Configurable Auto-Save (1.5s debounce), automatically paused on IME composing, external conflict, or active save.
  createEffect(
    () => ({
      enabled: autoSaveEnabled(),
      isDirty: dirty(),
      mode: docMode(),
      composing: editorComposing(),
      hasConflict: Boolean(externalConflict() || conflictState()),
      isSaving: saving(),
      draft: editDraft(),
      canEdit: canEditCurrentFile(),
    }),
    ({ enabled, isDirty, mode, composing, hasConflict, isSaving, canEdit }) => {
      if (!enabled || !isDirty || mode === 'read' || composing || hasConflict || isSaving || !canEdit) return;
      const timer = window.setTimeout(() => {
        void saveTextEdit(undefined, false, true);
      }, 1500);
      return () => window.clearTimeout(timer);
    },
  );

  // Fulfill pending `#heading` anchor jumps only after the actual target file finishes loading.
  createEffect(
    () => ({
      anchor: pendingAnchor(),
      targetRel: props.selection.relPath,
      loadedRel: fileQuery.data()?.relPath,
      content: fileQuery.data()?.content,
    }),
    ({ anchor, targetRel, loadedRel, content }) => {
      if (!anchor || !loadedRel || loadedRel !== targetRel || !content) return;
      const headings = extractOutlineHeadings(content);
      const hit = findOutlineHeadingByAnchor(headings, anchor);
      setPendingAnchor(undefined);
      if (hit) {
        requestAnimationFrame(() => jumpToHeading(hit));
      }
    },
  );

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
    setDocMode(isMarkdownFile() ? targetMode : htmlPreview.isHtmlFile() && targetMode === 'split' ? 'split' : 'source');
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
      const saved = await invoke<{ content?: string; sha256?: string }>('projects.files.write', {
        projectId: targetProjectId,
        relPath: targetRelPath,
        content: submittedDraft,
        expectedSha256: overrideSha256 ?? keptDraftBaseSha256() ?? f.sha256,
        autoTouchFrontmatter: isMarkdownFile(),
      });
      // Abort UI mutations if user switched project or file while the write was in flight.
      if (props.project.id !== targetProjectId || fileQuery.data()?.relPath !== targetRelPath) {
        clearLocalDraft(targetRelPath);
        props.onFileMutated();
        return true;
      }
      if (saved?.sha256) {
        setKeptDraftBaseSha256(saved.sha256);
      }
      setExternalConflict(undefined);
      setConflictState(undefined);

      const userTypedDuringSave = editDraft() !== submittedDraft;
      if (!userTypedDuringSave) {
        if (typeof saved?.content === 'string') setEditDraft(saved.content);
        setDirty(false);
        props.onDirtyChange?.(false);
        clearLocalDraft(targetRelPath);
        if (exitToRead) {
          setDocMode('read');
          setKeptDraftBaseSha256(undefined);
        }
      } else {
        // Preserve keystrokes typed during save and re-anchor local draft to the newly written sha256.
        void saveProjectDraft({
          hostId: hostScope(),
          projectId: targetProjectId,
          relPath: targetRelPath,
          draft: editDraft(),
          baseSha256: saved?.sha256 ?? keptDraftBaseSha256() ?? f.sha256 ?? '',
        });
      }
      fileQuery.refresh();
      htmlPreview.refresh();
      backlinksQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      if (!silent) toast.success(t('desktop.projects.saved'));
      return !userTypedDuringSave;
    } catch (err) {
      if (props.project.id !== targetProjectId || fileQuery.data()?.relPath !== targetRelPath) {
        return false;
      }
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT') {
        try {
          const latest = await invoke<ProjectFileReadResult>('projects.files.read', {
            projectId: targetProjectId,
            relPath: targetRelPath,
          });
          setConflictState({
            diskContent: latest.content ?? '',
            diskSha256: latest.sha256 ?? '',
            localContent: editDraft(),
          });
        } catch {
          toast.error(t('desktop.projects.fileConflict'));
        }
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveConflictCopy() {
    const f = fileQuery.data();
    const conflict = conflictState();
    if (!f || !conflict) return;
    try {
      await createProjectConflictCopyFile({
        projectId: props.project.id,
        relPath: f.relPath,
        fileName: f.name,
        ext: f.ext,
        localContent: conflict.localContent,
      }).then((relPath) => {
        exitEditToRead({ clearDraft: true });
        props.onFileMutated();
        toast.success(t('desktop.projects.saved'));
        props.onSelectEntry({ kind: 'file', relPath });
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function saveCsvEdit(): Promise<boolean> {
    const f = fileQuery.data();
    if (!f || f.csvPreview?.truncated) return false;
    setSaving(true);
    try {
      await writeProjectSimpleTextFile({
        projectId: props.project.id,
        relPath: f.relPath,
        content: serializeCsv(csvHeaders(), csvRows()),
        expectedSha256: keptDraftBaseSha256() ?? f.sha256,
      });
      setCsvDirty(false);
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      props.onDirtyChange?.(false);
      fileQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handlePatchFrontmatter(patch: Record<string, ProjectFrontmatterValue | null>) {
    const f = fileQuery.data();
    if (!f) return;
    // When editing with unsaved body edits, patch the in-memory draft losslessly instead of
    // mutating disk out-of-band (which would otherwise advance disk sha256 and cause FILE_CONFLICT).
    if (docMode() !== 'read' && dirty() && isMarkdownFile()) {
      try {
        const nextDraft = applyFrontmatterPatchToDraft(editDraft(), patch);
        handleDraftChange(nextDraft);
        toast.info(t('desktop.projects.frontmatterDraftUpdated'));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    try {
      const res = await invoke<{ content: string; sha256: string }>('projects.files.updateFrontmatter', {
        projectId: props.project.id,
        relPath: f.relPath,
        patch,
        expectedSha256: docMode() === 'read' ? f.sha256 : (keptDraftBaseSha256() ?? f.sha256),
      });
      if (docMode() !== 'read') {
        setEditDraft(res.content);
        setKeptDraftBaseSha256(res.sha256);
      }
      fileQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
    }
  }

  async function handleAnalyzeOpenImage() {
    const f = fileQuery.data();
    if (!f || analyzingImage()) return;
    setAnalyzingImage(true);
    try {
      const file = await analyzeProjectImageFile({
        projectId: props.project.id,
        relPath: f.relPath,
        language: language(),
      });
      toast.success(t('desktop.projects.ocrDoneToast', { file }));
      fileQuery.refresh();
      companionNotes.refresh();
      props.onFileMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnalyzingImage(false);
    }
  }

  function jumpToHeading(heading: OutlineHeading) {
    jumpToProjectHeading({
      heading,
      docMode: docMode(),
      readingContainer: readingContainerRef,
      onJumpEditorLine: (line) => {
        setScrollLine(line);
        setScrollLineSeq((v) => v + 1);
      },
    });
  }

  async function resolveProjectImageForMarkdown(rawHref: string): Promise<{ url: string; name: string } | null> {
    const f = fileQuery.data();
    if (!f) return null;
    const resolved = await resolveProjectMarkdownImageUrl({
      hostScope: hostScope(),
      projectId: props.project.id,
      currentRelPath: f.relPath,
      rawHref,
    });
    return resolved ? { url: resolved.url, name: resolved.name } : null;
  }

  async function handleExportAction(kind: 'rich' | 'html' | 'pdf') {
    const f = fileQuery.data();
    if (!f) return;
    try {
      const isReadHtml = docMode() === 'read' && htmlPreview.isHtmlFile();
      const outcome = await runProjectFileExportAction({
        kind,
        projectId: props.project.id,
        relPath: f.relPath,
        fileName: f.name,
        content: isReadHtml ? undefined : docMode() === 'read' ? (f.content ?? '') : editDraft(),
        isMarkdown: isMarkdownFile(),
        isHtml: htmlPreview.isHtmlFile(),
        isRemote: remote.isRemote(),
      });
      if (outcome === 'copied') toast.success(t('desktop.projects.exportCopiedRichText'));
      else if (outcome === 'exported') toast.success(t('desktop.projects.exportSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function openProjectLinkTarget(rawTarget: string) {
    await resolveAndOpenProjectLink({
      rawTarget,
      projectId: props.project.id,
      currentFile: fileQuery.data(),
      outlineHeadings: outlineHeadings(),
      onJumpPdfPage: pdfState.jumpToPage,
      onJumpHeading: jumpToHeading,
      onSetPendingAnchor: setPendingAnchor,
      onNavigate: requestNavigation,
      onNotFound: (target) => toast.info(t('desktop.projects.linkTargetNotFound', { target })),
    });
  }

  async function handleReadingInteraction(event: MouseEvent) {
    await handleProjectReadingClick({
      event,
      projectId: props.project.id,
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
  }

  const relatedList = () => relatedConvs.data()?.conversations ?? [];
  const backlinksList = () => backlinksQuery.data()?.backlinks ?? [];

  return (
    <section class={['project-file-stage', { 'is-full': props.isFullWidth }]}>
      <ProjectFileToolbar
        projectId={props.project.id}
        selection={props.selection}
        file={fileQuery.data()}
        dirty={dirty() || companionNotes.dirty()}
        csvDirty={csvDirty()}
        saving={saving()}
        folderMode={folderMode()}
        onChangeFolderMode={setFolderMode}
        docMode={docMode()}
        canSplitView={props.isFullWidth}
        onSetDocModeRead={() => (dirty() ? void saveTextEdit(undefined, true) : exitEditToRead())}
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
        outlineOpen={outlineOpen()}
        hasOutline={outlineHeadings().length > 0}
        onToggleOutline={() => setOutlineOpen((v) => !v)}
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
              projectId={props.project.id}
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
              const wideStage = () => wideCsv() || htmlPreview.isHtmlFile() || isPdfFile();
              return (
                <div class={['project-doc-layout', { 'is-pdf-stage': isPdfFile() }]}>
                  <div
                    class={[
                      'project-doc-measure',
                      { 'is-split': docMode() === 'split', 'is-wide': wideStage(), 'is-pdf-stage': isPdfFile() },
                    ]}
                  >
                    <Switch>
                      <Match when={wideCsv()}>
                        <ProjectCsvEditor
                          headers={csvHeaders()}
                          rows={csvRows()}
                          truncated={f().csvPreview?.truncated}
                          canWrite={canEditCurrentFile()}
                          onUpdateHeaders={(next) => (setCsvDirty(true), setCsvHeaders(next))}
                          onUpdateRows={(next) => (setCsvDirty(true), setCsvRows(next))}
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
                          onAudioMutated={() => {
                            fileQuery.refresh();
                            props.onFileMutated();
                          }}
                        />
                      </Match>
                    </Switch>
                  </div>

                  <Show when={outlineOpen() && outlineHeadings().length > 0}>
                    <ProjectOutlineRail headings={outlineHeadings()} onJumpHeading={jumpToHeading} />
                  </Show>
                </div>
              );
            }}
          </Show>
        </Show>
      </div>

      <ProjectStageDialogs
        relPath={props.selection.relPath}
        saving={saving()}
        lightboxImage={lightboxImage()}
        onCloseLightbox={() => setLightboxImage(undefined)}
        conflictState={conflictState()}
        onReloadDisk={(diskContent) => {
          const diskSha = conflictState()?.diskSha256;
          clearLocalDraft();
          setEditDraft(diskContent);
          setDirty(false);
          setConflictState(undefined);
          setExternalConflict(undefined);
          setKeptDraftBaseSha256(diskSha || undefined);
          fileQuery.refresh();
        }}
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
