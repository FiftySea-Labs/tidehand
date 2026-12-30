import type { EditorView } from '@codemirror/view';
import { createContext, createSignal, onCleanup, Show, useContext } from 'solid-js';
import type { ProjectManifestV1 } from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { toast } from '../../../ui/toast';
import type { ProjectActiveSelection } from '../live-types';
import { ProjectDirectoryPicker } from '../ProjectDirectoryPicker';
import { useDirectoryShortcuts } from '../project-directory-shortcuts';
import { newEntryDirectory, noteTarget } from '../project-entry-navigation';
import {
  captureSelection,
  canLinkSelection,
  dailySelectionTarget,
  suggestedSelectionTitle,
} from './project-selection-target';

type Scope = {
  project: { id: string };
  selection: ProjectActiveSelection;
  manifest?: ProjectManifestV1;
  dailyJournalEnabled: boolean;
  canWrite: boolean;
  canManage: boolean;
  obsidianNewFileFolder?: string;
  obsidianDailyNotesPathTemplate?: string;
  onFileMutated: () => void;
  onSelectEntry: (selection: ProjectActiveSelection) => void;
};
export const ProjectSelectionScope = createContext<Scope | null>(null);

type Source = { projectId: string; relPath: string; editor: () => EditorView | undefined };
type Request = {
  snapshot: NonNullable<ReturnType<typeof captureSelection>>;
  journal?: NonNullable<ReturnType<typeof dailySelectionTarget>>;
  projectId: string;
  sourcePath: string;
  hostId: string;
  mutationId: string;
};

export function ProjectSelectionWorkflows(props: Source) {
  const scope = useContext(ProjectSelectionScope);
  if (!scope) return;
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [request, setRequest] = createSignal<Request>();
  const allowed = () =>
    scope.canWrite && (!remote.isRemote() || remote.activeHost()?.capabilities?.includes('project-selection-v1'));
  const journal = () =>
    dailySelectionTarget(scope.manifest?.dailyNote?.pathTemplate?.trim() || scope.obsidianDailyNotesPathTemplate);
  function open(daily: boolean) {
    const snapshot = captureSelection(props.editor());
    if (!allowed() || !snapshot) return;
    const target = daily ? journal() : undefined;
    if (daily && (!target || target.relPath === props.relPath)) return;
    setRequest({
      snapshot,
      journal: target,
      sourcePath: props.relPath,
      projectId: props.projectId,
      hostId: remote.activeHost()?.hostId ?? 'local',
      mutationId: crypto.randomUUID(),
    });
  }
  return (
    <Show when={allowed()}>
      <button type="button" class="project-ghost-btn" onClick={() => open(false)}>
        {t('desktop.projects.selectionExtract')}
      </button>
      <Show when={scope.dailyJournalEnabled && journal() && journal()?.relPath !== props.relPath}>
        <button type="button" class="project-ghost-btn" onClick={() => open(true)}>
          {t('desktop.projects.selectionAppend')}
        </button>
      </Show>
      <Show when={request()}>
        {(req) => (
          <SelectionDialog source={props} scope={scope} request={req()} onClose={() => setRequest(undefined)} />
        )}
      </Show>
    </Show>
  );
}

function SelectionDialog(props: { source: Source; scope: Scope; request: Request; onClose: () => void }) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const { scope, request } = props;
  const getEditor = props.source.editor;
  const original = getEditor();
  const { projectId, hostId, sourcePath, snapshot, journal } = request;
  const shortcuts = useDirectoryShortcuts(
    () => projectId,
    () => hostId,
  );
  const [name, setName] = createSignal(suggestedSelectionTitle(snapshot.text));
  const [directory, setDirectory] = createSignal(
    newEntryDirectory({ kind: 'file', relPath: sourcePath }, scope.obsidianNewFileFolder),
  );
  const [browsing, setBrowsing] = createSignal(false);
  const [replace, setReplace] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const target = () => (!/[/\\\r\n]/.test(name()) ? noteTarget(name(), directory()) : undefined);
  const path = () => journal?.relPath ?? target()?.relPath ?? '';
  const invalidLink = () => replace() && !canLinkSelection(path());
  const action = () => (journal ? t('desktop.projects.selectionAppend') : t('desktop.projects.selectionExtract'));
  let active = true;
  let sending = false;
  onCleanup(() => {
    active = false;
  });
  const sameProject = () => scope.project.id === projectId && (remote.activeHost()?.hostId ?? 'local') === hostId;
  const sameSource = () =>
    active &&
    sameProject() &&
    scope.canWrite &&
    props.source.projectId === projectId &&
    props.source.relPath === sourcePath &&
    snapshot.current(props.source.editor());
  function close() {
    active = false;
    props.onClose();
    restoreEditorFocus();
  }
  function restoreEditorFocus() {
    // The modal and the selection toolbar can both unmount after the edit.
    // Wait for removal so the dialog no longer makes the editor inert.
    requestAnimationFrame(() => {
      if (!original?.dom?.isConnected || original !== getEditor() || original.state.readOnly) return;
      if (!sameProject() || !scope.canWrite || scope.selection.relPath !== sourcePath) return;
      if (document.querySelector('dialog[open]')) return;
      original.focus();
    });
  }
  async function submit() {
    if (sending || browsing() || invalidLink()) return;
    if (!sameSource() || (journal && !scope.dailyJournalEnabled)) {
      setFailure(t('desktop.projects.selectionChanged'));
      return;
    }
    const extract = target();
    if (!journal && !extract) {
      setFailure(t('desktop.projects.navInvalidPath'));
      return;
    }
    const expected = path();
    if (expected === sourcePath) {
      setFailure(t('desktop.projects.navExisting'));
      return;
    }
    const link = !journal && snapshot.canReplace && replace();
    sending = true;
    setBusy(true);
    setFailure('');
    try {
      const result = journal
        ? await invoke<{ relPath: string }>('projects.files.append', {
            projectId,
            relPath: journal.relPath,
            sectionHeading: journal.section,
            journalDate: journal.date,
            content: snapshot.text
              .split('\n')
              .map((line) => '> ' + line)
              .join('\n'),
            clientMutationId: request.mutationId,
            createIfMissing: true,
          })
        : await invoke<{ relPath: string; existed?: boolean }>('projects.files.createEntry', {
            projectId,
            parentRelDir: extract!.directory,
            name: extract!.name,
            kind: 'md',
            initialContent: snapshot.text,
          });
      if (!sameProject()) return;
      if ('existed' in result && result.existed) {
        setFailure(t('desktop.projects.navExisting'));
        return;
      }
      const relPath = result.relPath;
      const retained =
        link && (relPath !== expected || !sameSource() || !snapshot.replace(props.source.editor(), relPath));
      if (!journal && active) shortcuts.remember(directory());
      scope.onFileMutated();
      if (active) close();
      else if (link && !retained) restoreEditorFocus();
      const message = journal
        ? t('desktop.projects.selectionAppended', { path: relPath })
        : retained
          ? t('desktop.projects.selectionRetained', { path: relPath })
          : t('desktop.projects.convSavedToNote', { path: relPath });
      toast.success(message, {
        duration: 5000,
        action: {
          label: t('desktop.projects.convActionOpenNote'),
          accent: true,
          onClick: () => {
            if (sameProject()) scope.onSelectEntry({ kind: 'file', relPath });
          },
        },
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message === 'FILE_ALREADY_EXISTS'
          ? t('desktop.projects.navExisting')
          : formatError(error).message;
      if (active) setFailure(message);
      else if (sameProject()) toast.error(message);
    } finally {
      sending = false;
      setBusy(false);
    }
  }
  return (
    <Modal title={action()} onClose={close}>
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Show
          when={!journal}
          fallback={
            <span>
              {t('desktop.projects.selectionJournalTarget', {
                date: journal?.date ?? '',
                section: journal?.section ?? '',
              })}
            </span>
          }
        >
          <label class="field">
            <span>{t('desktop.projects.colName')}</span>
            <input
              autofocus
              required
              maxlength={160}
              type="text"
              disabled={busy()}
              value={name()}
              onFocus={(e) => e.currentTarget.select()}
              onInput={(e) => {
                setName(e.currentTarget.value);
                setFailure('');
              }}
            />
          </label>
          <ProjectDirectoryPicker
            projectId={projectId}
            directory={directory()}
            disabled={busy()}
            open={browsing()}
            onOpenChange={setBrowsing}
            pinned={shortcuts.pinned()}
            recent={shortcuts.recent()}
            current={newEntryDirectory({ kind: 'file', relPath: sourcePath })}
            canManage={scope.canManage}
            onSelect={(path) => {
              setDirectory(path);
              setFailure('');
            }}
          />
        </Show>
        <span class="project-conv-meta" style={{ 'overflow-wrap': 'anywhere' }}>
          {path()}
        </span>
        <div style={{ 'white-space': 'pre-wrap', 'overflow-wrap': 'anywhere', 'max-height': '18vh', overflow: 'auto' }}>
          {snapshot.text}
        </div>
        <Show when={!journal && snapshot.canReplace}>
          <label>
            <input
              type="checkbox"
              disabled={busy()}
              checked={replace()}
              onChange={(e) => setReplace(e.currentTarget.checked)}
            />{' '}
            {t('desktop.projects.selectionReplace')}
          </label>
        </Show>
        <Show when={failure() || invalidLink()}>
          <div role="alert">{failure() || t('desktop.projects.selectionInvalidLink')}</div>
        </Show>
        <div class="project-modal-actions">
          <Action disabled={busy()} onClick={close}>
            {t('desktop.projects.cancelEdit')}
          </Action>
          <button type="submit" class="project-neutral-cta" disabled={busy() || browsing() || invalidLink()}>
            {action()}
          </button>
        </div>
      </form>
    </Modal>
  );
}
