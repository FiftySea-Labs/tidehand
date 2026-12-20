import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import type { ProjectEditorMode } from './editor/ProjectMarkdownEditor';
import { appendClippedPdfQuoteToNotes, formatClippedPdfQuoteMarkdown } from './editor/projectReadingActions';
import type { ProjectFileReadResult } from './live-types';
import { IMAGE_EXTS } from './project-file-utils';

/**
 * Manages companion `*.notes.md` reading, editing, serialized in-place saving, checkbox toggling,
 * and PDF quote clipping (safely preserving concurrent edits and file switches) for PDF and image files.
 */
export function useProjectCompanionNotes(params: {
  projectId: () => string;
  file: () => ProjectFileReadResult | undefined;
  canWrite: () => boolean;
  pdfPageAnchor: () => number;
  onEnsurePdfSplit: () => void;
  onSavingChange: (saving: boolean) => void;
  onFileMutated: () => void;
  onRefreshParentFile: () => void;
}) {
  const { t } = usePreferences();
  const [notesDraft, setNotesDraft] = createSignal('');
  const [notesEditing, setNotesEditing] = createSignal(false);
  const [notesMode, setNotesMode] = createSignal<ProjectEditorMode>('live_preview');
  const [notesDirty, setNotesDirty] = createSignal(false);
  const [localOverlay, setLocalOverlay] = createSignal<{ relPath: string; content: string; sha256?: string }>();
  let writeChain: Promise<unknown> = Promise.resolve();

  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = writeChain.then(task, task);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const companionNotesRelPath = createMemo(() => {
    const f = params.file();
    if (!f) return undefined;
    const ext = f.ext.toLowerCase();
    if (ext !== '.pdf' && !IMAGE_EXTS.has(ext)) return undefined;
    return f.capability.companionNotesRelPath ?? `${f.relPath.replace(/\.[^/.]+$/, '')}.notes.md`;
  });

  const companionNotesQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () => {
      const f = params.file();
      const rel = companionNotesRelPath();
      const overlay = localOverlay();
      const existsOnDisk = Boolean(f?.capability.companionNotesRelPath) || Boolean(overlay && overlay.relPath === rel);
      if (!existsOnDisk || !rel) return undefined;
      return { projectId: params.projectId(), relPath: rel };
    },
    false,
  );

  const effectiveContent = createMemo(() => {
    const rel = companionNotesRelPath();
    const overlay = localOverlay();
    if (overlay && overlay.relPath === rel) return overlay.content;
    return companionNotesQuery.data()?.content;
  });

  const effectiveSha256 = createMemo(() => {
    const rel = companionNotesRelPath();
    const overlay = localOverlay();
    if (overlay && overlay.relPath === rel && overlay.sha256) return overlay.sha256;
    return companionNotesQuery.data()?.sha256 ?? '';
  });

  const exists = createMemo(() => {
    const f = params.file();
    const rel = companionNotesRelPath();
    const overlay = localOverlay();
    return Boolean(f?.capability.companionNotesRelPath) || Boolean(overlay && overlay.relPath === rel);
  });

  function resetForSelection() {
    setNotesEditing(false);
    setNotesMode('live_preview');
    setNotesDirty(false);
    setLocalOverlay(undefined);
  }

  function startEdit(mode: ProjectEditorMode = 'live_preview') {
    const f = params.file();
    if (!f) return;
    setNotesMode(mode);
    if (!notesEditing()) {
      const stem = f.name.replace(/\.[^/.]+$/, '') || f.name;
      const suffix = t('desktop.projects.pdfNotesHeadingSuffix');
      const existing = effectiveContent();
      setNotesDraft(existing ?? `# ${stem} ${suffix}\n\n- [p.${params.pdfPageAnchor()}] `);
      setNotesDirty(existing === undefined);
      setNotesEditing(true);
    }
  }

  function cancelEdit() {
    setNotesEditing(false);
    setNotesDirty(false);
  }

  function changeDraft(val: string) {
    setNotesDraft(val);
    setNotesDirty(val !== (effectiveContent() ?? ''));
  }

  function save(opts?: { exitEdit?: boolean; silent?: boolean }): Promise<boolean> {
    const targetProjectId = params.projectId();
    const rel = companionNotesRelPath();
    if (!rel) return Promise.resolve(false);
    const submitted = notesDraft();

    return enqueueWrite(async () => {
      params.onSavingChange(true);
      try {
        const res = await invoke<{ content?: string; sha256?: string }>('projects.files.write', {
          projectId: targetProjectId,
          relPath: rel,
          content: submitted,
          expectedSha256:
            params.projectId() === targetProjectId && companionNotesRelPath() === rel ? effectiveSha256() : '',
          autoTouchFrontmatter: true,
        });
        const persisted = typeof res?.content === 'string' ? res.content : submitted;
        if (params.projectId() !== targetProjectId || companionNotesRelPath() !== rel) {
          params.onFileMutated();
          return true;
        }
        setLocalOverlay({ relPath: rel, content: persisted, sha256: res?.sha256 });
        const userTypedDuringSave = notesDraft() !== submitted;
        if (!userTypedDuringSave) {
          setNotesDraft(persisted);
          setNotesDirty(false);
          if (opts?.exitEdit) setNotesEditing(false);
        }
        params.onRefreshParentFile();
        companionNotesQuery.refresh();
        params.onFileMutated();
        if (!opts?.silent) toast.success(t('desktop.projects.saved'));
        return !userTypedDuringSave;
      } catch (err) {
        if (params.projectId() === targetProjectId && companionNotesRelPath() === rel) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        params.onSavingChange(false);
      }
    });
  }

  async function finishEdit(): Promise<boolean> {
    if (!notesEditing()) return true;
    if (notesDirty()) {
      return save({ exitEdit: true });
    }
    setNotesEditing(false);
    return true;
  }

  function toggleCheckboxAt(index: number): Promise<boolean> {
    const targetProjectId = params.projectId();
    const rel = companionNotesRelPath();
    const current = effectiveContent();
    if (!rel || !current || !params.canWrite()) return Promise.resolve(false);
    const nextContent = toggleMarkdownTaskCheckboxAt(current, index);
    if (!nextContent) return Promise.resolve(false);

    return enqueueWrite(async () => {
      try {
        const res = await invoke<{ content?: string; sha256?: string }>('projects.files.write', {
          projectId: targetProjectId,
          relPath: rel,
          content: nextContent,
          expectedSha256:
            params.projectId() === targetProjectId && companionNotesRelPath() === rel ? effectiveSha256() : '',
          autoTouchFrontmatter: true,
        });
        if (params.projectId() !== targetProjectId || companionNotesRelPath() !== rel) {
          params.onFileMutated();
          return true;
        }
        setLocalOverlay({
          relPath: rel,
          content: typeof res?.content === 'string' ? res.content : nextContent,
          sha256: res?.sha256,
        });
        params.onRefreshParentFile();
        companionNotesQuery.refresh();
        params.onFileMutated();
        return true;
      } catch (err) {
        if (params.projectId() === targetProjectId && companionNotesRelPath() === rel) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
        return false;
      }
    });
  }

  function clipPdfQuote(input: { page: number; quote: string }): Promise<void> {
    const f = params.file();
    const targetProjectId = params.projectId();
    const rel = companionNotesRelPath();
    if (!f || !rel || !params.canWrite()) return Promise.resolve();
    const fileName = f.name;
    const headingSuffix = t('desktop.projects.pdfNotesHeadingSuffix');

    return enqueueWrite(async () => {
      const stillSame = params.projectId() === targetProjectId && companionNotesRelPath() === rel;
      if (!stillSame) return;
      const wasEditing = notesEditing();
      const submittedBase = wasEditing ? notesDraft() : effectiveContent();
      try {
        const written = await appendClippedPdfQuoteToNotes({
          projectId: targetProjectId,
          fileName,
          headingSuffix,
          notesRelPath: rel,
          existingContent: submittedBase,
          existingSha256: effectiveSha256(),
          page: input.page,
          quote: input.quote,
        });
        if (params.projectId() !== targetProjectId || companionNotesRelPath() !== rel) {
          params.onFileMutated();
          return;
        }
        setLocalOverlay({ relPath: rel, content: written.content, sha256: written.sha256 });
        if (notesEditing()) {
          if (wasEditing && notesDraft() !== submittedBase) {
            // Preserve keystrokes typed while the clip write was in flight by appending the excerpt
            // onto the user's live draft and keeping dirty=true.
            const merged = formatClippedPdfQuoteMarkdown({
              fileName,
              headingSuffix,
              existingContent: notesDraft(),
              page: input.page,
              quote: input.quote,
            });
            setNotesDraft(merged);
            setNotesDirty(true);
          } else {
            setNotesDraft(written.content);
            setNotesDirty(false);
          }
        }
        params.onEnsurePdfSplit();
        params.onRefreshParentFile();
        companionNotesQuery.refresh();
        params.onFileMutated();
        toast.success(t('desktop.projects.pdfClippedToast'));
      } catch (err) {
        if (params.projectId() === targetProjectId && companionNotesRelPath() === rel) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      }
    });
  }

  function refresh() {
    setLocalOverlay(undefined);
    companionNotesQuery.refresh();
  }

  return {
    relPath: companionNotesRelPath,
    exists,
    content: effectiveContent,
    draft: notesDraft,
    editing: notesEditing,
    mode: notesMode,
    dirty: notesDirty,
    setDirty: setNotesDirty,
    refresh,
    resetForSelection,
    startEdit,
    cancelEdit,
    finishEdit,
    changeDraft,
    save,
    toggleCheckboxAt,
    clipPdfQuote,
  };
}

export type ProjectCompanionNotesController = ReturnType<typeof useProjectCompanionNotes>;

/**
 * Manages PDF view mode (`source` / `split` / `notes`), smart initial mode selection per file,
 * current page anchor, and programmatic citation jumps (preserving cross-file `[file.pdf p.N]` jumps).
 */
export function useProjectPdfViewState(params: {
  selectionKey: () => string;
  file: () => ProjectFileReadResult | undefined;
  targetPage: () => number | undefined;
  targetPageSeq: () => number | undefined;
  onOpenExternalCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}) {
  const [pdfView, setPdfView] = createSignal<'source' | 'split' | 'notes'>('source');
  const [pageAnchor, setPageAnchor] = createSignal<number>(1);
  const [pageJumpSeq, setPageJumpSeq] = createSignal<number>(0);
  const [totalPages, setTotalPages] = createSignal<number>(0);
  let pickedFor: string | undefined;
  let lastSelectionKey = untrack(params.selectionKey);
  let lastConsumedExternalSeq = 0;

  // Reset per-file state cleanly on selection changes BEFORE consuming any new external `[p.N]` jump.
  createEffect(
    () => ({
      selKey: params.selectionKey(),
      page: params.targetPage(),
      seq: params.targetPageSeq() ?? 0,
    }),
    ({ selKey, page, seq }) => {
      const switched = selKey !== lastSelectionKey;
      if (switched) {
        lastSelectionKey = selKey;
        pickedFor = undefined;
        setTotalPages(0);
        if (!page || seq <= 0 || seq === lastConsumedExternalSeq) {
          setPageAnchor(1);
          setPageJumpSeq(0);
        }
      }
      if (page && seq > 0 && seq !== lastConsumedExternalSeq) {
        lastConsumedExternalSeq = seq;
        setPageAnchor(page);
        setPageJumpSeq((v) => v + 1);
        if (untrack(pdfView) === 'notes') setPdfView('split');
      }
    },
  );

  // Pick smart default PDF view once per opened PDF: Split when notes exist, Source when clean PDF.
  createEffect(
    () => params.file(),
    (f) => {
      if (f?.ext.toLowerCase() !== '.pdf') return;
      if (pickedFor === f.relPath) return;
      pickedFor = f.relPath;
      setPdfView(f.capability.companionNotesRelPath ? 'split' : 'source');
    },
  );

  function jumpToPage(page: number) {
    if (untrack(pdfView) === 'notes') setPdfView('split');
    setPageAnchor(page);
    setPageJumpSeq((v) => v + 1);
  }

  function handleCitationClick(cite: { fileName?: string; page: number; endPage?: number }) {
    const f = params.file();
    if (!cite.fileName || (f && cite.fileName.toLowerCase() === f.name.toLowerCase())) {
      jumpToPage(cite.page);
      return;
    }
    params.onOpenExternalCitation?.(cite);
  }

  return {
    view: pdfView,
    setView: setPdfView,
    pageAnchor,
    setPageAnchor,
    pageJumpSeq,
    totalPages,
    setPageProgress: (page: number, total: number) => {
      setPageAnchor(page);
      if (total > 0) setTotalPages(total);
    },
    ensureSplit: () => {
      if (untrack(pdfView) === 'source') setPdfView('split');
    },
    jumpToPage,
    handleCitationClick,
  };
}
