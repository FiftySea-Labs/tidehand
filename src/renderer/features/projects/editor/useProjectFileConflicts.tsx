import { createEffect, createMemo, createSignal, Show, type Accessor, type Setter } from 'solid-js';
import { invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { toast } from '../../../ui/toast';
import { ProjectExternalConflictBanner } from '../ProjectFileStagePanels';
import { serializeCsv, type DocStageMode } from '../project-file-utils';
import type { ProjectFileReadResult } from '../live-types';
import { buildProjectReloadDiskReset, runProjectSaveConflictCopy } from './editorHelpers';
import { type ConflictCopy, loadProjectDraft, readConflictCopies, updateConflictCopies } from './projectDraftStore';
import { buildExternalConflictPatch } from './projectReadingActions';
import type { ProjectFileStageProps } from './projectSpeechActions';

interface ConflictOptions {
  props: ProjectFileStageProps;
  fileQuery: { data: Accessor<ProjectFileReadResult | undefined>; refresh: () => void };
  canEditCurrentFile: Accessor<boolean>;
  hostScope: Accessor<string>;
  docMode: Accessor<DocStageMode>;
  setDocMode: Setter<DocStageMode>;
  editDraft: Accessor<string>;
  setEditDraft: Setter<string>;
  dirty: Accessor<boolean>;
  setDirty: Setter<boolean>;
  csvHeaders: Accessor<string[]>;
  csvRows: Accessor<string[][]>;
  csvDirty: Accessor<boolean>;
  setCsvHeaders: Setter<string[]>;
  setCsvRows: Setter<string[][]>;
  setCsvDirty: Setter<boolean>;
  setRawCsvMode: Setter<boolean>;
  clearLocalDraft: () => void;
  startEdit: (mode: 'source') => void;
  handleDraftChange: (draft: string, decision?: { baseSha256: string; pending: boolean }) => void;
}

export function useProjectFileConflicts({
  props,
  fileQuery,
  canEditCurrentFile,
  hostScope,
  docMode,
  setDocMode,
  editDraft,
  setEditDraft,
  dirty,
  setDirty,
  csvHeaders,
  csvRows,
  csvDirty,
  setCsvHeaders,
  setCsvRows,
  setCsvDirty,
  setRawCsvMode,
  clearLocalDraft,
  startEdit,
  handleDraftChange,
}: ConflictOptions) {
  const { t } = usePreferences();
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

  const [recoveries, setRecoveries] = createSignal<ConflictCopy[]>([]);
  const [reloading, setReloading] = createSignal(false);
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  createEffect(
    () => [hostScope(), props.project.id, props.selection.relPath] as const,
    ([host, id, path]) => {
      setConfirmDelete(false);
      try {
        setRecoveries(readConflictCopies(host, id, path));
      } catch {
        setRecoveries([]);
      }
    },
  );

  async function restoreRecovery(copy: ConflictCopy) {
    const file = fileQuery.data();
    if (!file || !canEditCurrentFile() || dirty() || csvDirty() || file.relPath !== props.selection.relPath) return;
    if (file.content === copy.draft) return;
    const scope = [hostScope(), props.project.id, file.relPath] as const;
    const previous = await loadProjectDraft(...scope);
    if (
      scope[0] !== hostScope() ||
      scope[1] !== props.project.id ||
      scope[2] !== props.selection.relPath ||
      file !== fileQuery.data() ||
      !canEditCurrentFile() ||
      dirty() ||
      csvDirty() ||
      !recoveries().includes(copy)
    )
      return;
    if (previous && previous.draft !== file.content && previous.draft !== copy.draft) {
      try {
        setRecoveries(
          updateConflictCopies(...scope, {
            add: { draft: previous.draft, baseSha256: previous.baseSha256, savedAt: previous.updatedAt },
          }),
        );
      } catch {
        toast.error(t('desktop.projects.recoveryFailed'));
        return;
      }
    }
    if (file.csvPreview) setRawCsvMode(true);
    if (docMode() === 'read') startEdit('source');
    // Set the decision before persisting anything, including edits made while comparing.
    setKeptDraftBaseSha256(copy.baseSha256);
    setExternalConflict({
      relPath: file.relPath,
      diskContent: file.content ?? '',
      diskSha256: file.sha256 ?? '',
      showDiff: true,
    });
    handleDraftChange(copy.draft, { baseSha256: copy.baseSha256, pending: true });
  }

  function deleteRecovery(copy: ConflictCopy) {
    if (!confirmDelete()) {
      setConfirmDelete(true);
      return;
    }
    try {
      setRecoveries(updateConflictCopies(hostScope(), props.project.id, props.selection.relPath, { remove: copy }));
      setConfirmDelete(false);
    } catch {
      toast.error(t('desktop.projects.recoveryFailed'));
    }
  }

  async function reloadFromExternalConflict() {
    const file = fileQuery.data();
    if (!file || reloading() || file.relPath !== props.selection.relPath) return;
    const scope = hostScope();
    const projectId = props.project.id;
    const relPath = file.relPath;
    const local = () => (csvDirty() ? serializeCsv(csvHeaders(), csvRows()) : editDraft());
    const draft = local();
    const stillHere = () =>
      scope === hostScope() && projectId === props.project.id && relPath === props.selection.relPath;
    setReloading(true);
    try {
      const disk = await invoke<ProjectFileReadResult>('projects.files.read', { projectId, relPath });
      if (!stillHere() || draft !== local() || (!externalConflict() && !conflictState())) return;
      if (
        disk.relPath !== relPath ||
        !disk.capability.editable ||
        (csvDirty() ? !disk.csvPreview : typeof disk.content !== 'string')
      )
        throw new Error('UNREADABLE');
      if (draft !== disk.content) {
        const copy = { draft, baseSha256: keptDraftBaseSha256() ?? file.sha256 ?? '', savedAt: Date.now() };
        setRecoveries(updateConflictCopies(scope, projectId, relPath, { add: copy }));
        setConfirmDelete(false);
      }
      if (csvDirty() && disk.csvPreview) {
        setCsvHeaders([...disk.csvPreview.headers]);
        setCsvRows(disk.csvPreview.rows.map((row) => [...row]));
        setCsvDirty(false);
      }
      buildProjectReloadDiskReset({
        diskContent: disk.content ?? '',
        diskSha: disk.sha256,
        clearLocalDraft,
        setEditDraft,
        setDirty,
        setConflictState,
        setExternalConflict,
        setKeptDraftBaseSha256,
        refreshFile: () => fileQuery.refresh(),
      });
    } catch {
      if (stillHere()) toast.error(t('desktop.projects.recoveryFailed'));
    } finally {
      setReloading(false);
    }
  }

  function keepDraftOverExternalConflict() {
    const conflict = externalConflict();
    if (conflict?.diskSha256) {
      setKeptDraftBaseSha256(conflict.diskSha256);
    }
    setExternalConflict(undefined);
    if (dirty() && conflict?.diskSha256)
      handleDraftChange(editDraft(), { baseSha256: conflict.diskSha256, pending: false });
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

  const ConflictBanners = () => (
    <>
      <Show
        when={
          canEditCurrentFile() &&
          fileQuery.data()?.relPath === props.selection.relPath &&
          !externalConflict() &&
          !conflictState() &&
          recoveries()[0]
        }
        keyed
      >
        {(copy) => (
          <div class="project-external-conflict-banner" role="status">
            <div class="project-external-conflict-row">
              <span>
                {t('desktop.projects.recoveryAvailable')} · {new Date(copy.savedAt).toLocaleString()}
              </span>
              <div class="project-external-conflict-actions">
                <button
                  type="button"
                  class="project-ghost-btn"
                  disabled={dirty() || csvDirty()}
                  onClick={() => restoreRecovery(copy)}
                >
                  {t('desktop.projects.restoreRecovery')}
                </button>
                <button
                  type="button"
                  class="project-ghost-btn"
                  onClick={() =>
                    void runProjectSaveConflictCopy({
                      projectId: props.project.id,
                      file: fileQuery.data(),
                      localContent: copy.draft,
                      onSuccess: (path) => {
                        props.onFileMutated();
                        toast.success(path);
                      },
                      onError: (msg) => toast.error(msg),
                    })
                  }
                >
                  {t('desktop.projects.conflictSaveCopy')}
                </button>
                <button type="button" class="project-ghost-btn" onClick={() => deleteRecovery(copy)}>
                  {confirmDelete() ? t('desktop.projects.confirmDeleteRecovery') : t('desktop.projects.deleteRecovery')}
                </button>
                <Show when={confirmDelete()}>
                  <button type="button" class="project-ghost-btn" onClick={() => setConfirmDelete(false)}>
                    {t('desktop.projects.cancelEdit')}
                  </button>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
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
    </>
  );
  return {
    externalConflict,
    setExternalConflict,
    keptDraftBaseSha256,
    setKeptDraftBaseSha256,
    conflictState,
    setConflictState,
    exitEditToRead,
    reloadFromExternalConflict,
    saveConflictCopy,
    ConflictBanners,
  };
}
