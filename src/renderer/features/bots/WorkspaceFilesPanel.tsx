import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';

interface WorkspaceTreeItem {
  path: string;
  displayPath: string;
  name: string;
  rootLabel: string;
  size: number;
  kind: 'file' | 'directory';
  depth?: number;
  writable?: boolean;
}

interface WorkspaceFileContent {
  path: string;
  displayPath: string;
  name: string;
  text: string;
  bytes: number;
  writable: boolean;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface SessionWorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  dirtyCount: number;
  managed: boolean;
}

/**
 * Calm workspace file tree browser, Git worktree isolation strip, and lightweight UTF-8 editor
 * embedded in the BOT Inspector. Enforces host-side symlink and sensitive-path protection.
 */
export function WorkspaceFilesPanel(props: {
  botId: string;
  workspacePath?: string;
  sessionId?: string;
  archived?: boolean;
}) {
  const { t, i18nT } = usePreferences();
  const remote = useRemoteContext();
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [opened, setOpened] = createSignal<WorkspaceFileContent>();
  const [draft, setDraft] = createSignal('');
  const [savedFlag, setSavedFlag] = createSignal(false);
  const [openError, setOpenError] = createSignal<unknown>();
  const [wtBusy, setWtBusy] = createSignal(false);
  const [wtError, setWtError] = createSignal<unknown>();
  const saveAction = createHostAction();

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 220);
      onCleanup(() => clearTimeout(timer));
    },
  );

  const tree = createHostQuery<{ roots: string[]; items: WorkspaceTreeItem[]; truncated: boolean }>(
    'workspace.tree',
    () => ({ botId: props.botId, query: debouncedQuery().trim() || undefined, maxDepth: 3, limit: 120 }),
    true,
    { scopes: ['turn_change_sets', 'workspace_files'], debounceMs: 500 },
  );
  const worktrees = createHostQuery<SessionWorktreeInfo[]>(
    'worktrees.list',
    () => (!remote.isRemote() && props.workspacePath ? { workspacePath: props.workspacePath } : undefined),
    false,
  );

  async function createWorktree() {
    if (!props.workspacePath || props.archived) return;
    setWtBusy(true);
    setWtError(undefined);
    try {
      const slug = props.sessionId || `bot-${props.botId.slice(0, 8)}-${Date.now().toString(36).slice(-4)}`;
      await invoke('worktrees.create', { workspacePath: props.workspacePath, sessionId: slug });
      worktrees.refresh();
    } catch (err) {
      setWtError(err);
    } finally {
      setWtBusy(false);
    }
  }

  async function removeWorktree(item: SessionWorktreeInfo) {
    if (!props.workspacePath) return;
    setWtBusy(true);
    setWtError(undefined);
    try {
      await invoke('worktrees.remove', {
        workspacePath: props.workspacePath,
        worktreePath: item.path,
        force: item.dirtyCount > 0,
      });
      worktrees.refresh();
    } catch (err) {
      setWtError(err);
    } finally {
      setWtBusy(false);
    }
  }

  async function openFile(item: WorkspaceTreeItem) {
    if (item.kind !== 'file') return;
    setOpenError(undefined);
    setSavedFlag(false);
    try {
      const content = await invoke<WorkspaceFileContent>('workspace.readFile', {
        botId: props.botId,
        path: item.path || item.displayPath,
        relativePath: item.displayPath,
      });
      setOpened(content);
      setDraft(content.text);
    } catch (err) {
      setOpenError(err);
    }
  }

  function saveOpenedFile() {
    const file = opened();
    if (!file || !file.writable || props.archived) return;
    setSavedFlag(false);
    void saveAction.execute(
      () =>
        invoke('workspace.writeFile', {
          botId: props.botId,
          path: file.path,
          content: draft(),
        }),
      () => {
        setOpened({ ...file, text: draft(), bytes: new TextEncoder().encode(draft()).byteLength });
        setSavedFlag(true);
        tree.refresh();
      },
    );
  }

  return (
    <section class="detail-section workspace-files-panel">
      <div class="inspector-section-head">
        <h3>{i18nT('desktop.bots.workspaceFiles')}</h3>
        <button type="button" class="text-link" onClick={() => tree.refresh()}>
          {i18nT('common.action.refresh')}
        </button>
      </div>
      <div class="search-field compact-search">
        <Icon name="search" />
        <input
          type="search"
          value={query()}
          placeholder={i18nT('desktop.bots.filterFiles')}
          aria-label={i18nT('desktop.bots.filterWorkspaceFiles')}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
      </div>
      <Loading active={tree.loading()} />
      <ErrorNotice error={tree.error() ?? openError()} showCode={false} onRetry={tree.refresh} />
      <Show
        when={(tree.data()?.items.length ?? 0) > 0}
        fallback={
          <Show when={!tree.loading()}>
            <Empty icon="folder" compact label={i18nT('desktop.bots.noFilesInWorkspace')} />
          </Show>
        }
      >
        <ul class="workspace-tree-list">
          <For each={tree.data()?.items}>
            {(item) => (
              <li>
                <button
                  type="button"
                  class={`workspace-tree-row ${item.kind === 'directory' ? 'is-dir' : ''}`}
                  style={{ 'padding-left': `${8 + (item.depth ?? 0) * 14}px` }}
                  disabled={item.kind === 'directory'}
                  onClick={() => void openFile(item)}
                >
                  <Icon name={item.kind === 'directory' ? 'folder' : 'file'} />
                  <span class="workspace-tree-name">{item.name}</span>
                  <Show when={item.kind === 'file'}>
                    <span class="workspace-tree-size muted">{formatFileSize(item.size)}</span>
                  </Show>
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      {/* Isolated Git worktrees strip — shown only when workspace is a valid Git repository */}
      <Show when={props.workspacePath && !worktrees.error()}>
        <div class="worktree-strip">
          <div class="inspector-section-head">
            <h3>{i18nT('desktop.bots.gitWorktrees')}</h3>
            <Show when={!props.archived}>
              <button type="button" class="text-link" disabled={wtBusy()} onClick={() => void createWorktree()}>
                {wtBusy() ? i18nT('desktop.bots.working') : i18nT('common.action.new')}
              </button>
            </Show>
          </div>
          <ErrorNotice error={wtError()} showCode={false} />
          <Show
            when={(worktrees.data()?.length ?? 0) > 0}
            fallback={<p class="muted worktree-empty">{i18nT('desktop.bots.noActiveSessionWorktrees')}</p>}
          >
            <ul class="worktree-list">
              <For each={worktrees.data() ?? []}>
                {(item) => (
                  <li class="worktree-row">
                    <span class="worktree-branch" title={item.path}>
                      {item.branch ?? item.path}
                      <Show when={item.dirtyCount > 0}>
                        <span class="muted"> · {item.dirtyCount}*</span>
                      </Show>
                    </span>
                    <button
                      type="button"
                      class="text-link"
                      disabled={wtBusy()}
                      onClick={() => void removeWorktree(item)}
                    >
                      {i18nT('common.action.remove')}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>

      <Show when={opened()} keyed>
        {(file) => (
          <Modal title={file.displayPath} onClose={() => setOpened(undefined)}>
            <div class="workspace-editor-meta">
              <span class="status-chip">
                {file.writable && !props.archived ? i18nT('desktop.bots.editable') : i18nT('common.state.readOnly')}
              </span>
              <span class="muted">{formatFileSize(file.bytes)}</span>
              <Show when={savedFlag()}>
                <span class="status-chip passed">{i18nT('desktop.bots.saved')}</span>
              </Show>
            </div>
            <ErrorNotice error={saveAction.error()} showCode={false} />
            <textarea
              class="workspace-light-editor"
              rows={18}
              spellcheck={false}
              readonly={!file.writable || props.archived}
              value={draft()}
              onInput={(e) => {
                setDraft(e.currentTarget.value);
                setSavedFlag(false);
              }}
            />
            <div class="dialog-footer-actions">
              <Action onClick={() => setOpened(undefined)}>{t('close')}</Action>
              <Show when={file.writable && !props.archived}>
                <Action primary disabled={saveAction.pending() || draft() === file.text} onClick={saveOpenedFile}>
                  {saveAction.pending() ? i18nT('desktop.bots.saving') : t('save')}
                </Action>
              </Show>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
