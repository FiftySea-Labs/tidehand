import { createSignal, For, Show, onCleanup, onSettled } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';

import { createProjectUndo, supportsReceipts, type ProjectActivity } from './project-operation-feedback';
import type { createProjectWorkspace } from './project-workspace';
import type { ProjectActiveSelection } from './live-types';

export function ProjectWorkHistory(props: {
  workspace: ReturnType<typeof createProjectWorkspace>;
  projectId: string;
  onSelect: (entry: ProjectActiveSelection) => void;
  onClose: () => void;
  canWrite: boolean;
  onPathChange: (a: string, b: string, kind: 'dir' | 'file') => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  return (
    <Modal title={t('desktop.projects.workHistory')} onClose={() => props.onClose()}>
      <div class="form">
        <div class="project-snippet-row">
          <label class="project-filter-pill">
            <input type="checkbox" checked={props.workspace.enabled()} onChange={() => props.workspace.toggle()} />
            {t('desktop.projects.restoreWorkspace')}
          </label>
          <Action
            onClick={() => {
              props.workspace.clear();
              props.onClose();
            }}
          >
            {t('desktop.projects.clearWorkspace')}
          </Action>
        </div>
        <Show when={supportsReceipts(remote) && props.canWrite}>
          <OperationRows
            projectId={props.projectId}
            canWrite={props.canWrite}
            onOpen={(entry) => {
              props.onClose();
              props.onSelect(entry);
            }}
            onPathChange={props.onPathChange}
          />
        </Show>
      </div>
    </Modal>
  );
}

function OperationRows(props: {
  projectId: string;
  canWrite: boolean;
  onOpen: (entry: ProjectActiveSelection) => void;
  onPathChange: (a: string, b: string, kind: 'dir' | 'file') => void;
}) {
  const { t, formatError } = usePreferences();
  const { undo } = createProjectUndo();
  const [rows, setRows] = createSignal<ProjectActivity[]>([]);
  const [failure, setFailure] = createSignal('');
  const [busy, setBusy] = createSignal(true);
  const projectId = props.projectId;
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  const valid = () => alive && props.projectId === projectId;
  async function refresh() {
    setBusy(true);
    try {
      const { operations } = await invoke<{ operations: ProjectActivity[] }>('projects.operations.list', { projectId });
      if (valid()) {
        setRows(operations);
        setFailure('');
      }
    } catch (error) {
      if (valid()) {
        setRows([]);
        setFailure(formatError(error).message);
      }
    } finally {
      if (valid()) setBusy(false);
    }
  }
  onSettled(() => {
    void refresh();
  });
  const reversible = (item: ProjectActivity) =>
    Boolean(item.state === 'committed' && item.undoUntil && item.undoUntil > Date.now());
  const batch = (item: ProjectActivity) => rows().filter((row) => row.batchId === item.batchId && reversible(row));
  async function revert(...items: ProjectActivity[]) {
    if (!valid() || busy() || !props.canWrite) return;
    setBusy(true);
    for (const item of items) {
      if (!valid() || !props.canWrite) break;
      const result = await undo(projectId, item);
      if (!valid() || !result) break;
      if (result.oldRelPath) props.onPathChange(result.oldRelPath, result.relPath, result.kind ?? 'file');
      if (result.incomplete) break;
    }
    if (valid()) await refresh();
  }
  const names = {
    create: 'desktop.projects.operationCreate',
    write: 'desktop.projects.operationWrite',
    append: 'desktop.projects.operationAppend',
    rename: 'desktop.projects.renameFile',
    move: 'desktop.projects.moveFile',
    trash: 'desktop.projects.operationTrash',
  } as const;
  return (
    <>
      <Show when={failure()}>
        <p role="alert">{failure()}</p>
        <Action onClick={() => void refresh()}>{t('common.action.refresh')}</Action>
      </Show>
      <Show when={!failure() && !busy() && !rows().length}>
        <p class="project-conv-meta">{t('desktop.projects.noOperations')}</p>
      </Show>
      <div class="project-snippet-list" aria-busy={busy() ? 'true' : 'false'}>
        <For each={rows()}>
          {(item) => (
            <div class="project-snippet-row">
              <button
                type="button"
                class="project-snippet-preview"
                disabled={item.kind === 'trash' || item.state === 'pending'}
                onClick={() =>
                  props.onOpen({
                    kind: item.entryKind ?? 'file',
                    relPath: item.state === 'undone' && item.previousPath ? item.previousPath : item.relPath,
                  })
                }
              >
                <strong>{item.relPath}</strong>
                <span>
                  {t(names[item.kind])} · {new Date(item.at).toLocaleString()}
                </span>
              </button>
              <Show when={item.state === 'pending'}>
                <span>{t('desktop.projects.operationPending')}</span>
              </Show>
              <Show when={item.state === 'undone'}>
                <span>{t('desktop.projects.operationUndone')}</span>
              </Show>
              <Show
                when={props.canWrite && item.state === 'committed' && item.undoUntil && item.undoUntil > Date.now()}
              >
                <Show when={item.batchId && batch(item).length > 1 && batch(item)[0] === item}>
                  <Action disabled={busy()} onClick={() => void revert(...batch(item))}>
                    {t('desktop.projects.moveUndoBatch')}
                  </Action>
                </Show>
                <Action disabled={busy()} onClick={() => void revert(item)}>
                  {t('common.action.undo')}
                </Action>
              </Show>
            </div>
          )}
        </For>
      </div>
    </>
  );
}
