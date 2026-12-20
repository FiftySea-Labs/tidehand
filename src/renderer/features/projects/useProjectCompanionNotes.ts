import { createMemo, createSignal } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import { appendClippedPdfQuoteToNotes } from './editor/projectReadingActions';
import type { ProjectFileReadResult } from './live-types';
import { IMAGE_EXTS } from './project-file-utils';

/**
 * Manages companion `*.notes.md` reading, editing, saving, and PDF quote clipping
 * for PDF and image files inside `ProjectFileStage`.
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
  const [notesDirty, setNotesDirty] = createSignal(false);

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
      if (!f?.capability.companionNotesRelPath || !rel) return undefined;
      return { projectId: params.projectId(), relPath: rel };
    },
    false,
  );

  function resetForSelection() {
    setNotesEditing(false);
    setNotesDirty(false);
  }

  function startEdit() {
    const f = params.file();
    if (!f) return;
    setNotesDraft(
      companionNotesQuery.data()?.content ?? `# ${f.name} Notes\n\n- [p.${params.pdfPageAnchor()}] Key takeaway\n`,
    );
    setNotesEditing(true);
  }

  function cancelEdit() {
    setNotesEditing(false);
    setNotesDirty(false);
  }

  function changeDraft(val: string) {
    setNotesDraft(val);
    setNotesDirty(val !== (companionNotesQuery.data()?.content ?? ''));
  }

  async function save() {
    const rel = companionNotesRelPath();
    if (!rel) return;
    params.onSavingChange(true);
    try {
      await invoke('projects.files.write', {
        projectId: params.projectId(),
        relPath: rel,
        content: notesDraft(),
        expectedSha256: companionNotesQuery.data()?.sha256 ?? '',
        autoTouchFrontmatter: true,
      });
      setNotesEditing(false);
      setNotesDirty(false);
      params.onRefreshParentFile();
      companionNotesQuery.refresh();
      params.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      params.onSavingChange(false);
    }
  }

  async function clipPdfQuote(input: { page: number; quote: string }) {
    const f = params.file();
    const rel = companionNotesRelPath();
    if (!f || !rel || !params.canWrite()) return;
    try {
      await appendClippedPdfQuoteToNotes({
        projectId: params.projectId(),
        fileName: f.name,
        notesRelPath: rel,
        existingContent: companionNotesQuery.data()?.content,
        existingSha256: companionNotesQuery.data()?.sha256,
        page: input.page,
        quote: input.quote,
      });
      params.onEnsurePdfSplit();
      params.onRefreshParentFile();
      companionNotesQuery.refresh();
      params.onFileMutated();
      toast.success(t('desktop.projects.pdfClippedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    relPath: companionNotesRelPath,
    content: () => companionNotesQuery.data()?.content,
    draft: notesDraft,
    editing: notesEditing,
    dirty: notesDirty,
    setDirty: setNotesDirty,
    refresh: () => companionNotesQuery.refresh(),
    resetForSelection,
    startEdit,
    cancelEdit,
    changeDraft,
    save,
    clipPdfQuote,
  };
}
