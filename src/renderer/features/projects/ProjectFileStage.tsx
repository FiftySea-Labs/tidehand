import { createTwoFilesPatch } from 'diff';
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
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, Modal } from '../../ui/components';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import {
  ProjectMarkdownEditor,
  type ProjectEditorMode,
  type ProjectEditorSelectionAction,
} from './editor/ProjectMarkdownEditor';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileReadResult,
  ProjectFolderViewMode,
  ProjectListDirResponse,
  ProjectRecord,
} from './live-types';
import {
  draftStorageKey,
  extractOutlineHeadings,
  IMAGE_EXTS,
  isAudioFile,
  preprocessProjectReadingMarkdown,
  resolveSchemaForRelPath,
  RICH_PREVIEW_EXTS,
  serializeCsv,
  VIDEO_EXTS,
  type DocStageMode,
} from './project-file-utils';
import { ProjectAudioView } from './ProjectAudioView';
import { ProjectConflictModal } from './ProjectConflictModal';
import { ProjectCsvEditor } from './ProjectCsvEditor';
import { ProjectBacklinksSection, ProjectExternalConflictBanner, ProjectOutlineRail } from './ProjectFileStagePanels';
import { ProjectFileToolbar } from './ProjectFileToolbar';
import { ProjectFolderTableView } from './ProjectFolderTableView';
import { ProjectFolderView } from './ProjectFolderView';
import { ProjectFrontmatterPanel } from './ProjectFrontmatterPanel';
import { ProjectGalleryView } from './ProjectGalleryView';
import { ProjectImageOcrStage, ProjectPdfNotesStage } from './ProjectPdfAndImageStage';
import { ProjectRichPreview, type ProjectRichPreviewPayload } from './ProjectRichPreview';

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
  const [pdfView, setPdfView] = createSignal<'source' | 'split' | 'notes'>('split');
  const [pdfPageAnchor, setPdfPageAnchor] = createSignal<number>(1);
  const [pdfPageJumpSeq, setPdfPageJumpSeq] = createSignal<number>(0);
  const [pdfTotalPages, setPdfTotalPages] = createSignal<number>(0);
  const [videoStreamUrl, setVideoStreamUrl] = createSignal<string>();
  const [selectedSheet, setSelectedSheet] = createSignal<string>();
  const [notesDraft, setNotesDraft] = createSignal('');
  const [notesEditing, setNotesEditing] = createSignal(false);
  const [relatedOpen, setRelatedOpen] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [backlinksOpen, setBacklinksOpen] = createSignal(false);
  const [scrollLine, setScrollLine] = createSignal<number>();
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

  createEffect(
    () => relatedOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setRelatedOpen(false);
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('.project-anchored-popover') || target?.closest('.project-ghost-btn')) return;
        setRelatedOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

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

  const companionNotesRelPath = createMemo(() => {
    const f = fileQuery.data();
    if (!f) return undefined;
    const ext = f.ext.toLowerCase();
    if (ext !== '.pdf' && !IMAGE_EXTS.has(ext)) return undefined;
    return f.capability.companionNotesRelPath ?? `${f.relPath.replace(/\.[^/.]+$/, '')}.notes.md`;
  });

  const companionNotesQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () => {
      const f = fileQuery.data();
      const rel = companionNotesRelPath();
      if (!f?.capability.companionNotesRelPath || !rel) return undefined;
      return { projectId: props.project.id, relPath: rel };
    },
    false,
  );

  const relatedConvs = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.forFile',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    false,
  );

  createKeyedEffect(
    () => `${props.selection.kind}:${props.selection.relPath}`,
    () => {
      setDocMode('read');
      setDirty(false);
      setCsvDirty(false);
      setRawCsvMode(false);
      setNotesEditing(false);
      setRelatedOpen(false);
      setOutlineOpen(false);
      setBacklinksOpen(false);
      setPdfPageAnchor(1);
      setPdfPageJumpSeq(0);
      setPdfTotalPages(0);
      setVideoStreamUrl(undefined);
      setSelectedSheet(undefined);
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      setConflictState(undefined);
      setScrollLine(props.selection.lineNumber);
    },
  );

  // Synchronize external `[p.N]` citation jumps from ProjectPage into the active PDF reader.
  createEffect(
    () => ({ page: props.pdfTargetPage, seq: props.pdfTargetPageSeq }),
    ({ page, seq }) => {
      if (!page || !seq) return;
      setPdfPageAnchor(page);
      setPdfPageJumpSeq((v) => v + 1);
      if (pdfView() === 'notes') setPdfView('split');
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
      void invoke<{ url: string }>('previewProtocol.registerProjectFile', {
        projectId: props.project.id,
        relPath: f.relPath,
      })
        .then((res) => {
          if (!cancelled) setVideoStreamUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) setVideoStreamUrl(undefined);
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
      const notesRel = companionNotesRelPath();
      const fileTouched = ev.fullRefresh || ev.relPaths.includes(openRel);
      const notesTouched = Boolean(notesRel && (ev.fullRefresh || ev.relPaths.includes(notesRel)));
      if (notesTouched && !notesEditing()) {
        companionNotesQuery.refresh();
      }
      if (!fileTouched) return;
      if (!dirty() && !csvDirty()) {
        fileQuery.refresh();
        return;
      }
      let cancelled = false;
      void invoke<ProjectFileReadResult>('projects.files.read', {
        projectId: props.project.id,
        relPath: openRel,
      })
        .then((fresh) => {
          if (cancelled || props.selection.relPath !== openRel) return;
          const knownSha = keptDraftBaseSha256() ?? fileQuery.data()?.sha256 ?? '';
          if (fresh.sha256 && fresh.sha256 !== knownSha) {
            setExternalConflict((prev) => ({
              relPath: openRel,
              diskContent: fresh.content ?? '',
              diskSha256: fresh.sha256 ?? '',
              showDiff: prev?.showDiff ?? false,
            }));
          }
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

  function reloadFromExternalConflict() {
    setExternalConflict(undefined);
    setKeptDraftBaseSha256(undefined);
    clearLocalDraft();
    setDirty(false);
    setCsvDirty(false);
    setDocMode('read');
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
      const files = data.entries.filter((e) => e.kind === 'file');
      if (files.length === 0) {
        setFolderMode('list');
        return;
      }
      const mediaCount = files.filter((e) => IMAGE_EXTS.has(e.ext.toLowerCase())).length;
      const fmCount = files.filter((e) => e.frontmatter && Object.keys(e.frontmatter).length > 0).length;
      if (mediaCount / files.length >= 0.6) setFolderMode('gallery');
      else if (fmCount >= 2) setFolderMode('table');
      else setFolderMode('list');
    },
  );

  createEffect(
    () => fileQuery.data()?.csvPreview,
    (preview) => {
      if (!preview || csvDirty()) return;
      setCsvHeaders([...preview.headers]);
      setCsvRows(preview.rows.map((r) => [...r]));
    },
  );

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

  createEffect(
    () => dirty() || csvDirty(),
    (isDirty) => {
      props.onDirtyChange?.(isDirty);
    },
  );

  function clearLocalDraft(relPath?: string) {
    const target = relPath ?? fileQuery.data()?.relPath ?? props.selection.relPath;
    if (!target) return;
    try {
      sessionStorage.removeItem(draftStorageKey(props.project.id, target));
    } catch {
      // Ignore storage errors.
    }
  }

  function requestNavigation(next: ProjectActiveSelection | undefined) {
    if (dirty() || csvDirty()) {
      setPendingNav(next ?? null);
      return;
    }
    props.onSelectEntry(next);
  }

  function startEdit(targetMode: ProjectEditorMode = 'live_preview') {
    const f = fileQuery.data();
    if (!f) return;
    if (docMode() === 'read') {
      let initial = f.content ?? '';
      try {
        const cached = sessionStorage.getItem(draftStorageKey(props.project.id, f.relPath));
        if (cached) {
          const parsed = JSON.parse(cached) as { baseSha256?: string; draft?: string };
          if (parsed.baseSha256 === f.sha256 && typeof parsed.draft === 'string' && parsed.draft !== initial) {
            initial = parsed.draft;
            setDirty(true);
            toast.info(t('desktop.projects.draftRestored'));
          }
        }
      } catch {
        // Ignore storage errors.
      }
      setEditDraft(initial);
    }
    setDocMode(isMarkdownFile() ? targetMode : 'source');
  }

  function handleDraftChange(next: string) {
    setEditDraft(next);
    const f = fileQuery.data();
    const isChanged = next !== (f?.content ?? '');
    setDirty(isChanged);
    if (f) {
      try {
        if (isChanged) {
          sessionStorage.setItem(
            draftStorageKey(props.project.id, f.relPath),
            JSON.stringify({ baseSha256: f.sha256, draft: next }),
          );
        } else {
          sessionStorage.removeItem(draftStorageKey(props.project.id, f.relPath));
        }
      } catch {
        // Ignore storage quota errors.
      }
    }
  }

  async function saveTextEdit(overrideSha256?: string, exitToRead = false): Promise<boolean> {
    const f = fileQuery.data();
    if (!f) return false;
    setSaving(true);
    try {
      const saved = await invoke<{ content?: string }>('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content: editDraft(),
        expectedSha256: overrideSha256 ?? keptDraftBaseSha256() ?? f.sha256,
        autoTouchFrontmatter: isMarkdownFile(),
      });
      if (typeof saved?.content === 'string') {
        setEditDraft(saved.content);
      }
      setDirty(false);
      props.onDirtyChange?.(false);
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      setConflictState(undefined);
      clearLocalDraft(f.relPath);
      if (exitToRead) setDocMode('read');
      fileQuery.refresh();
      backlinksQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT') {
        try {
          const latest = await invoke<ProjectFileReadResult>('projects.files.read', {
            projectId: props.project.id,
            relPath: f.relPath,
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
    const parent = f.relPath.includes('/') ? f.relPath.slice(0, f.relPath.lastIndexOf('/')) : '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    const stem = f.name.replace(/\.[^.]+$/, '');
    const copyName = `${stem}.conflict-${stamp}${f.ext || '.md'}`;
    try {
      const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
        projectId: props.project.id,
        parentRelDir: parent,
        name: copyName,
        kind: f.ext === '.csv' ? 'csv' : 'md',
        initialContent: conflict.localContent,
      });
      setConflictState(undefined);
      setExternalConflict(undefined);
      setKeptDraftBaseSha256(undefined);
      setDirty(false);
      setDocMode('read');
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      props.onSelectEntry({ kind: 'file', relPath: res.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function saveCsvEdit(): Promise<boolean> {
    const f = fileQuery.data();
    if (!f || f.csvPreview?.truncated) return false;
    setSaving(true);
    try {
      const content = serializeCsv(csvHeaders(), csvRows());
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content,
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
    try {
      const res = await invoke<{ content: string; sha256: string }>('projects.files.updateFrontmatter', {
        projectId: props.project.id,
        relPath: f.relPath,
        patch,
        expectedSha256: f.sha256,
      });
      if (docMode() !== 'read' && !dirty()) setEditDraft(res.content);
      fileQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
    }
  }

  async function saveCompanionNotes() {
    const rel = companionNotesRelPath();
    if (!rel) return;
    setSaving(true);
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: rel,
        content: notesDraft(),
        expectedSha256: companionNotesQuery.data()?.sha256 ?? '',
      });
      setNotesEditing(false);
      fileQuery.refresh();
      companionNotesQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function clipExcerptToCompanionNotes(params: { page: number; quote: string }) {
    const f = fileQuery.data();
    const rel = companionNotesRelPath();
    if (!f || !rel || !props.canWrite) return;
    const existing = companionNotesQuery.data();
    const base = existing?.content?.trimEnd() ? `${existing.content.trimEnd()}\n\n` : `# ${f.name} Notes\n\n`;
    const quoteLines = params.quote
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    const nextContent = `${base}${quoteLines}\n> — [p.${params.page}]\n`;
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: rel,
        content: nextContent,
        expectedSha256: existing?.sha256 ?? '',
      });
      if (pdfView() === 'source') setPdfView('split');
      fileQuery.refresh();
      companionNotesQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.pdfClippedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function handleCompanionCitationClick(cite: { fileName?: string; page: number; endPage?: number }) {
    const f = fileQuery.data();
    if (!cite.fileName || (f && cite.fileName.toLowerCase() === f.name.toLowerCase())) {
      if (pdfView() === 'notes') setPdfView('split');
      setPdfPageAnchor(cite.page);
      setPdfPageJumpSeq((v) => v + 1);
      return;
    }
    props.onOpenPdfCitation?.(cite);
  }

  async function handleAnalyzeOpenImage() {
    const f = fileQuery.data();
    if (!f || analyzingImage()) return;
    setAnalyzingImage(true);
    try {
      const res = await invoke<{ companionNotesRelPath: string }>('projects.files.analyzeImage', {
        projectId: props.project.id,
        relPath: f.relPath,
        language: language(),
      });
      toast.success(
        t('desktop.projects.ocrDoneToast', {
          file: res.companionNotesRelPath.split('/').pop() ?? res.companionNotesRelPath,
        }),
      );
      fileQuery.refresh();
      companionNotesQuery.refresh();
      props.onFileMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnalyzingImage(false);
    }
  }

  async function openProjectLinkTarget(rawTarget: string) {
    const clean = rawTarget.trim();
    if (!clean) return;
    if (/^https?:\/\//i.test(clean)) {
      window.open(clean, '_blank', 'noopener');
      return;
    }
    const pageMatch = clean.match(/^p\.?(\d+)$/i);
    if (pageMatch?.[1] && fileQuery.data()?.ext.toLowerCase() === '.pdf') {
      setPdfPageAnchor(Number(pageMatch[1]));
      setPdfPageJumpSeq((v) => v + 1);
      return;
    }
    const [targetPath] = clean.split('#');
    if (!targetPath) return;
    try {
      const res = await invoke<{ files: Array<{ relPath: string; name: string }> }>('projects.search', {
        projectId: props.project.id,
        query: targetPath.replace(/^\.\//, ''),
        limit: 8,
      });
      const exact =
        res.files.find((f) => f.relPath.toLowerCase() === targetPath.toLowerCase()) ??
        res.files.find((f) => f.relPath.toLowerCase() === `${targetPath.toLowerCase()}.md`) ??
        res.files[0];
      if (exact) {
        requestNavigation({ kind: 'file', relPath: exact.relPath });
        return;
      }
      toast.info(t('desktop.projects.linkTargetNotFound', { target: targetPath }));
    } catch {
      toast.info(t('desktop.projects.linkTargetNotFound', { target: targetPath }));
    }
  }

  async function handleReadingInteraction(event: MouseEvent) {
    const targetEl = event.target as HTMLElement | null;
    const linkEl = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
    if (linkEl) {
      const href = linkEl.getAttribute('href') ?? '';
      if (href.startsWith('#project-link:')) {
        event.preventDefault();
        event.stopPropagation();
        const decoded = decodeURIComponent(href.slice('#project-link:'.length));
        await openProjectLinkTarget(decoded);
        return;
      }
      if (href && !/^(?:https?:|mailto:|tel:|#)/i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        await openProjectLinkTarget(href);
        return;
      }
    }
    await handleReadingCheckboxClick(event);
  }

  async function handleReadingCheckboxClick(event: MouseEvent) {
    if (!canEditCurrentFile()) return;
    const target = event.target as HTMLInputElement | null;
    if (target?.tagName !== 'INPUT' || target.type !== 'checkbox') return;
    const f = fileQuery.data();
    if (!f?.content) return;
    const container = event.currentTarget as HTMLElement;
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    const idx = boxes.indexOf(target);
    if (idx < 0) return;
    let seen = 0;
    const lines = f.content.split('\n');
    let changed = false;
    const updatedLines = lines.map((line) => {
      if (changed) return line;
      const m = line.match(/^(\s*[-*+]\s+)\[([ xX])\](\s+.*)$/);
      if (!m) return line;
      if (seen === idx) {
        changed = true;
        const nextMark = m[2]?.toLowerCase() === 'x' ? ' ' : 'x';
        return `${m[1]}[${nextMark}]${m[3]}`;
      }
      seen += 1;
      return line;
    });
    if (!changed) return;
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content: updatedLines.join('\n'),
        expectedSha256: f.sha256,
      });
      fileQuery.refresh();
      props.onFileMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const relatedList = () => relatedConvs.data()?.conversations ?? [];
  const backlinksList = () => backlinksQuery.data()?.backlinks ?? [];

  return (
    <section class={['project-file-stage', { 'is-full': props.isFullWidth }]}>
      <ProjectFileToolbar
        projectId={props.project.id}
        selection={props.selection}
        file={fileQuery.data()}
        dirty={dirty()}
        csvDirty={csvDirty()}
        saving={saving()}
        folderMode={folderMode()}
        onChangeFolderMode={setFolderMode}
        docMode={docMode()}
        onSetDocModeRead={() => {
          if (dirty()) void saveTextEdit(undefined, true);
          else setDocMode('read');
        }}
        onStartEdit={startEdit}
        onCancelTextEdit={() => {
          clearLocalDraft();
          setDirty(false);
          setDocMode('read');
        }}
        onSaveTextEdit={(exitToRead) => void saveTextEdit(undefined, exitToRead)}
        isMarkdownFile={isMarkdownFile()}
        canEditCurrentFile={canEditCurrentFile()}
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

      <div class="project-file-body">
        <Show
          when={props.selection.kind === 'file'}
          fallback={
            <Switch>
              <Match when={folderMode() === 'gallery'}>
                <div class="project-doc-measure">
                  <ProjectGalleryView
                    projectId={props.project.id}
                    entries={dirQuery.data()?.entries ?? []}
                    canWrite={props.canWrite}
                    onSelectEntry={(sel) => requestNavigation(sel)}
                    onMutated={() => {
                      dirQuery.refresh();
                      props.onFileMutated();
                    }}
                  />
                </div>
              </Match>
              <Match when={folderMode() === 'table'}>
                <div class="project-doc-measure">
                  <ProjectFolderTableView
                    projectId={props.project.id}
                    entries={dirQuery.data()?.entries ?? []}
                    canWrite={props.canWrite}
                    canManage={props.canManage}
                    onSelectEntry={(sel) => requestNavigation(sel)}
                    onMutated={() => {
                      dirQuery.refresh();
                      props.onFileMutated();
                    }}
                  />
                </div>
              </Match>
              <Match when={true}>
                <ProjectFolderView
                  entries={dirQuery.data()?.entries ?? []}
                  mode="list"
                  onSelectEntry={(sel) => requestNavigation(sel)}
                />
              </Match>
            </Switch>
          }
        >
          <Show when={fileQuery.data()}>
            {(f) => (
              <div class="project-doc-layout">
                <div class="project-doc-measure">
                  <Switch>
                    <Match when={f().csvPreview && !rawCsvMode()}>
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

                    <Match when={f().capability.tier === 'editable'}>
                      <Show when={isMarkdownFile()}>
                        <ProjectFrontmatterPanel
                          frontmatter={f().frontmatter}
                          schema={activeDirSchema()}
                          summary={propsSummaryQuery.data()}
                          canWrite={canEditCurrentFile()}
                          onPatchFrontmatter={handlePatchFrontmatter}
                          onFilterByTag={(tag) => props.onOpenSearchWithQuery?.(`tag:${tag}`)}
                        />
                      </Show>

                      <Show
                        when={docMode() !== 'read'}
                        fallback={
                          <div onClick={(e) => void handleReadingInteraction(e)}>
                            <Show
                              when={isMarkdownFile()}
                              fallback={<pre class="project-l2-card">{f().content ?? ''}</pre>}
                            >
                              <MarkdownContent
                                text={preprocessProjectReadingMarkdown(f().content ?? '')}
                                scopeKey={`${props.project.id}:${f().relPath}`}
                                onNotice={(msg) => toast.info(msg)}
                                onOpenPdfCitation={props.onOpenPdfCitation}
                              />
                            </Show>
                          </div>
                        }
                      >
                        <ProjectMarkdownEditor
                          projectId={props.project.id}
                          relPath={f().relPath}
                          value={editDraft()}
                          mode={docMode() === 'live_preview' ? 'live_preview' : 'source'}
                          isMarkdown={isMarkdownFile()}
                          readOnly={!canEditCurrentFile()}
                          scrollToLine={scrollLine()}
                          onChange={handleDraftChange}
                          onSave={() => void saveTextEdit(undefined, false)}
                          onOpenLink={(target) => void openProjectLinkTarget(target)}
                          onToggleOutline={isMarkdownFile() ? () => setOutlineOpen((v) => !v) : undefined}
                          outlineOpen={outlineOpen()}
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
                        />
                      </Show>

                      <Show when={isMarkdownFile()}>
                        <ProjectBacklinksSection
                          open={backlinksOpen()}
                          onToggle={() => setBacklinksOpen((v) => !v)}
                          backlinks={backlinksList()}
                          onSelectFile={(relPath) => requestNavigation({ kind: 'file', relPath })}
                        />
                      </Show>
                    </Match>

                    <Match when={f().ext.toLowerCase() === '.pdf'}>
                      <ProjectPdfNotesStage
                        projectId={props.project.id}
                        file={f()}
                        canWrite={props.canWrite}
                        saving={saving()}
                        pdfView={pdfView()}
                        onChangePdfView={setPdfView}
                        pdfPageAnchor={pdfPageAnchor()}
                        pdfPageJumpSeq={pdfPageJumpSeq()}
                        pdfTotalPages={pdfTotalPages()}
                        onPageChange={(page, total) => {
                          setPdfPageAnchor(page);
                          if (total > 0) setPdfTotalPages(total);
                        }}
                        companionNotesRelPath={companionNotesRelPath()}
                        companionNotesContent={companionNotesQuery.data()?.content}
                        notesEditing={notesEditing()}
                        notesDraft={notesDraft()}
                        onStartNotesEdit={() => {
                          setNotesDraft(
                            companionNotesQuery.data()?.content ??
                              `# ${f().name} Notes\n\n- [p.${pdfPageAnchor()}] Key takeaway\n`,
                          );
                          setNotesEditing(true);
                        }}
                        onCancelNotesEdit={() => setNotesEditing(false)}
                        onChangeNotesDraft={setNotesDraft}
                        onSaveCompanionNotes={() => void saveCompanionNotes()}
                        onClipToNotes={(params) => void clipExcerptToCompanionNotes(params)}
                        onAskPdfPrompt={props.onAskPdfPrompt}
                        onCompanionCitationClick={handleCompanionCitationClick}
                        onOpenLink={(target) => void openProjectLinkTarget(target)}
                      />
                    </Match>

                    <Match when={isAudioFile(f())}>
                      <ProjectAudioView
                        projectId={props.project.id}
                        file={f()}
                        canWrite={props.canWrite}
                        onMutated={() => {
                          fileQuery.refresh();
                          props.onFileMutated();
                        }}
                      />
                    </Match>

                    <Match when={f().dataUrl || IMAGE_EXTS.has(f().ext.toLowerCase())}>
                      <ProjectImageOcrStage
                        projectId={props.project.id}
                        file={f()}
                        canWrite={props.canWrite}
                        analyzingImage={analyzingImage()}
                        onAnalyzeImage={() => void handleAnalyzeOpenImage()}
                        companionNotesRelPath={companionNotesRelPath()}
                        companionNotesContent={companionNotesQuery.data()?.content}
                      />
                    </Match>

                    <Match when={true}>
                      <ProjectRichPreview
                        projectId={props.project.id}
                        file={f()}
                        canWrite={props.canWrite}
                        saving={saving()}
                        pdfView={pdfView()}
                        onChangePdfView={setPdfView}
                        pdfPageAnchor={pdfPageAnchor()}
                        onChangePdfPage={setPdfPageAnchor}
                        videoStreamUrl={videoStreamUrl()}
                        richPreview={richPreviewQuery.data()}
                        selectedSheet={selectedSheet()}
                        onSelectSheet={setSelectedSheet}
                        companionNotesRelPath={companionNotesRelPath()}
                        companionNotesContent={companionNotesQuery.data()?.content}
                        notesEditing={notesEditing()}
                        notesDraft={notesDraft()}
                        onStartNotesEdit={() => {
                          setNotesDraft(
                            companionNotesQuery.data()?.content ??
                              `# ${f().name} Notes\n\n- [p.${pdfPageAnchor()}] Key takeaway\n`,
                          );
                          setNotesEditing(true);
                        }}
                        onCancelNotesEdit={() => setNotesEditing(false)}
                        onChangeNotesDraft={setNotesDraft}
                        onSaveCompanionNotes={() => void saveCompanionNotes()}
                        onOpenLink={(target) => void openProjectLinkTarget(target)}
                      />
                    </Match>
                  </Switch>
                </div>

                <Show when={outlineOpen() && outlineHeadings().length > 0}>
                  <ProjectOutlineRail
                    headings={outlineHeadings()}
                    onJumpLine={(line) => {
                      setScrollLine(line);
                      if (docMode() === 'read' && canEditCurrentFile()) startEdit('live_preview');
                    }}
                  />
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </div>

      <Show when={conflictState()}>
        {(conflict) => (
          <ProjectConflictModal
            relPath={props.selection.relPath}
            diskContent={conflict().diskContent}
            localContent={conflict().localContent}
            busy={saving()}
            onReloadDisk={() => {
              setEditDraft(conflict().diskContent);
              setDirty(false);
              setConflictState(undefined);
              setExternalConflict(undefined);
              setKeptDraftBaseSha256(undefined);
              fileQuery.refresh();
            }}
            onOverwriteDisk={() => void saveTextEdit(conflict().diskSha256, false)}
            onSaveCopy={() => void saveConflictCopy()}
            onClose={() => setConflictState(undefined)}
          />
        )}
      </Show>

      <Show when={pendingNav() !== undefined}>
        <Modal title={t('desktop.projects.unsavedTitle')} onClose={() => setPendingNav(undefined)}>
          <p>{t('desktop.projects.unsavedDesc')}</p>
          <div class="project-modal-actions">
            <Action onClick={() => setPendingNav(undefined)}>{t('desktop.projects.unsavedStay')}</Action>
            <Action
              onClick={() => {
                const target = pendingNav();
                setPendingNav(undefined);
                clearLocalDraft();
                setDirty(false);
                setCsvDirty(false);
                props.onDirtyChange?.(false);
                props.onSelectEntry(target ?? undefined);
              }}
            >
              {t('desktop.projects.unsavedDiscard')}
            </Action>
            <button
              type="button"
              class="project-neutral-cta"
              onClick={() => {
                const target = pendingNav();
                setPendingNav(undefined);
                const isCsvTableEdit = csvDirty() && !rawCsvMode();
                void (isCsvTableEdit ? saveCsvEdit() : saveTextEdit(undefined, true)).then((ok) => {
                  if (ok) {
                    props.onDirtyChange?.(false);
                    props.onSelectEntry(target ?? undefined);
                  }
                });
              }}
            >
              {t('desktop.projects.unsavedSaveAndLeave')}
            </button>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
