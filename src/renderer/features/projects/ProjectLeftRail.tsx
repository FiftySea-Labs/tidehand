import { createProjectDraftActions } from './ProjectDraftMenu';
import type { DocumentMemory } from './projectDocumentState';
import { createEffect, createMemo, createSignal, For, Show, onCleanup, onSettled } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import type { ProjectDocumentTemplate, ProjectManifestV1 } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { ProjectFileFilter } from './ProjectFileFilter';
import { createProjectTree, INTERNAL_DRAG_MIME } from './project-tree';
import { ProjectPinnedSection } from './ProjectPinnedSection';
import { type ProjectEntryMenuTarget, ProjectTreeRows } from './ProjectTreeRows';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import { ProjectChangeDiffModal } from './ProjectChangeDiffModal';
import { ProjectConversationsPanel } from './ProjectConversationsPanel';
import { ProjectEntryDialog, type ProjectEntryDialogState } from './ProjectEntryDialog';
import { ProjectTreeSelection, createTreeSelection } from './ProjectTreeSelection';
import { localizedTemplateLabel, newEntryDirectory, parentDir, isInside } from './project-entry-navigation';
import { TREE_REQUEST, type TreeRequest, useDirectoryShortcuts } from './project-directory-shortcuts';
import './styles/project-navigation.css';
import { ProjectWorksets } from './ProjectWorksets';
import { formatShortcutDisplay, resolveShortcutChord } from '../../app/shortcuts';
import { ProjectSearchPanel } from './ProjectSearchPanel';
import { ProjectTagTaskRail } from './ProjectTagTaskRail';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileEntry,
  ProjectFileFilterKind,
  ProjectFileSortMode,
  ProjectLeftRailTab,
  ProjectRecord,
} from './live-types';

function extractDroppedLocalPaths(files: FileList | null): string[] {
  if (!files) return [];
  const resolver = typeof window !== 'undefined' ? window.tidehand?.getPathForFile : undefined;
  const out: string[] = [];
  for (const file of Array.from(files)) {
    const resolved = resolver?.(file) || (file as File & { path?: string }).path || '';
    if (resolved) out.push(resolved);
  }
  return out;
}

export function ProjectLeftRail(props: {
  memory?: DocumentMemory;
  dirty?: boolean;
  dirtyCompanion?: string;
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  railTab: ProjectLeftRailTab;
  onRailTabChange: (tab: ProjectLeftRailTab) => void;
  selection: ProjectActiveSelection | undefined;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  activeEntity: ProjectActiveEntity;
  activeSessionId?: string;
  inboxDir?: string;
  defaultDir?: string;
  onMarkdownCreated?: (relPath: string) => void;
  onRevealTree?: () => void;
  onBeforePathChange?: (action: () => void) => void;
  onPathRemoved?: (path: string) => void;
  onPinnedChange?: (paths: string[]) => void;
  registerPathChange?: (apply?: (from: string, to: string, kind: 'file' | 'dir') => void) => void;
  onPathChanged?: (oldPath: string, newPath: string, kind: 'file' | 'dir') => void;
  onSelectConversation: (conv: ProjectConversationSummary) => void;
  onNewConversation: (targetEntity?: ProjectActiveEntity) => void;
  onConversationRemoved: (removedSessionId: string, fallbackSessionId: string | undefined) => void;
  onPromoteToFlow?: (conv: ProjectConversationSummary) => void;
  onOpenSearch: (initialQuery?: string, mode?: 'quick') => void;
  onQuoteFilesToChat?: (entries: ProjectActiveSelection[]) => void;
  dailyJournalEnabled?: boolean;
  onOpenTodayJournal?: () => void;
  canWrite: boolean;
  canManage?: boolean;
  fileRefreshTick: number;
  onFilesMutated: () => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const [filter, setFilter] = createSignal<ProjectFileFilterKind>('all');
  const [sort, setSort] = createSignal<ProjectFileSortMode>('name');
  const [entryMenu, setEntryMenu] = createSignal<ProjectEntryMenuTarget>();
  const [createMenuOpen, setCreateMenuOpen] = createSignal(false);
  let createBtnRef: HTMLButtonElement | undefined;
  const [nameDialog, setNameDialog] = createSignal<ProjectEntryDialogState>();
  const [composing, setComposing] = createSignal(false);
  let openWorksets: (() => void) | undefined;
  const shortcuts = useDirectoryShortcuts(
    () => props.project.id,
    () => remote.activeHost()?.hostId ?? 'local',
  );
  let keyboard: ((event: KeyboardEvent) => void) | undefined;
  let searchInput: HTMLInputElement | undefined;
  let rail: HTMLElement | undefined;
  let disposed = false;
  const scopeKey = createMemo(() => JSON.stringify([shortcuts.accessKey(), props.canWrite, props.canManage]));
  const [trashTarget, setTrashTarget] = createSignal<ProjectFileEntry>();
  const [changesOpen, setChangesOpen] = createSignal(false);
  const [inspectChangeSet, setInspectChangeSet] = createSignal<TurnChangeSetSummary>();
  const [fileSearch, setFileSearch] = createSignal('');
  const [dropTargetDir, setDropTargetDir] = createSignal<string | null>(null);

  const tree = createProjectTree(
    () => ({ scope: scopeKey(), projectId: props.project.id, filter: filter(), sort: sort() }),
    () => props.fileRefreshTick,
  );
  const root = () => tree.listing('')?.data;
  const [reveal, setReveal] = createSignal<string>();
  createEffect(
    () => (props.railTab === 'files' && !fileSearch().trim() ? reveal() : undefined),
    (path) => {
      if (!path || !rail) return;
      // Descendant reads can settle before their ancestors. Wait for the
      // actual row, including the deferred mount of disclosure content.
      const selector = `[data-project-entry="${CSS.escape(path)}"]`;
      let frame: number | undefined;
      const focusRow = () => {
        if (frame !== undefined || !rail?.querySelector(selector)) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          const row = rail?.querySelector<HTMLElement>(selector);
          if (reveal() !== path || !row?.isConnected) return;
          row.scrollIntoView({ block: 'nearest' });
          row.focus({ preventScroll: true });
          setReveal(undefined);
        });
      };
      const observer = new MutationObserver(focusRow);
      observer.observe(rail, { childList: true, subtree: true });
      const cancel = () => setReveal(undefined);
      window.addEventListener('pointerdown', cancel, true);
      window.addEventListener('keydown', cancel, true);
      focusRow();
      return () => {
        observer.disconnect();
        window.removeEventListener('pointerdown', cancel, true);
        window.removeEventListener('keydown', cancel, true);
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
    },
  );

  createEffect(
    () => root()?.pinnedEntries,
    (entries) => {
      props.onPinnedChange?.(entries?.map((item) => item.relPath) ?? []);
    },
  );
  const multi = createTreeSelection(
    () => root()?.entries ?? [],
    tree.expanded,
    () => props.selection?.relPath,
  );
  createEffect(shortcuts.identity, () => setNameDialog(undefined));
  createEffect(scopeKey, () => {
    setTrashTarget(undefined);
    setEntryMenu(undefined);
    setCreateMenuOpen(false);
    setReveal(undefined);
    multi.clear();
    setFileSearch('');
  });

  const changes = createHostQuery<{ changes: TurnChangeSetSummary[] }>(
    'projects.changes.list',
    () => (changesOpen() ? { projectId: props.project.id, limit: 20 } : undefined),
    false,
  );

  function guarded(action: () => void) {
    if (!props.canWrite) return;
    if (props.onBeforePathChange) props.onBeforePathChange(action);
    else action();
  }

  function openCreateDialog(
    kind: 'md' | 'thesis' | 'csv' | 'folder',
    template?: ProjectDocumentTemplate,
    explicit?: string,
    choose?: boolean,
  ) {
    setCreateMenuOpen(false);
    if (!props.canWrite) return;
    const directory = newEntryDirectory(
      props.selection,
      kind === 'md' ? props.defaultDir : undefined,
      explicit ?? template?.defaultDir,
    );
    const value = template
      ? ''
      : kind === 'folder'
        ? 'New-Folder'
        : kind === 'csv'
          ? 'tracker.csv'
          : kind === 'thesis'
            ? 'ticker-thesis.md'
            : 'note.md';
    setNameDialog({ mode: 'create', kind, template, value, directory, choose });
  }

  async function createEntry(input: Extract<ProjectEntryDialogState, { mode: 'create' }>) {
    const key = scopeKey();
    const res = await invoke<{ relPath: string; kind: 'file' | 'dir'; existed?: boolean }>(
      'projects.files.createEntry',
      {
        projectId: props.project.id,
        parentRelDir: input.directory,
        name: input.value,
        kind: input.kind,
        ...(input.initialContent !== undefined ? { initialContent: input.initialContent } : {}),
        ...(input.template ? { templateId: input.template.id } : {}),
        ...(input.template && input.value ? { templateVars: { title: input.value } } : {}),
        ...(input.template?.onExists === 'open_or_append' ? { onExists: 'open_or_append' } : {}),
      },
    );
    if (disposed || scopeKey() !== key) return;
    if (input.initialContent !== undefined && res.existed) throw new Error('FILE_ALREADY_EXISTS');
    props.onFilesMutated();
    shortcuts.remember(input.directory);
    if (input.initialContent !== undefined || input.template) {
      const notify = res.existed ? toast.info : toast.success;
      notify(
        res.existed ? t('desktop.projects.navExisting') : t('desktop.projects.convSavedToNote', { path: res.relPath }),
        {
          action: {
            label: t('desktop.projects.convActionOpenNote'),
            onClick: () => {
              if (!disposed && scopeKey() === key) props.onSelectEntry({ kind: 'file', relPath: res.relPath });
            },
          },
        },
      );
      return;
    }
    if (!res.existed && res.kind === 'file' && input.kind === 'md' && props.onMarkdownCreated)
      props.onMarkdownCreated(res.relPath);
    else props.onSelectEntry({ kind: res.kind, relPath: res.relPath });
  }

  function openMove(sources: ProjectFileEntry[], directory = parentDir(sources[0]?.relPath ?? '')) {
    if (sources.length) setNameDialog({ mode: 'move', sources, directory, value: '' });
  }

  props.registerPathChange?.(pathChanged);
  onCleanup(() => props.registerPathChange?.());
  function pathChanged(from: string, to: string, kind: 'file' | 'dir') {
    props.onFilesMutated();
    if (kind === 'dir') {
      shortcuts.change(from, to);
      tree.moved(from, to);
    }
    multi.clear();
    if (props.onPathChanged) props.onPathChanged(from, to, kind);
    else if (props.selection?.relPath === from) props.onSelectEntry({ kind, relPath: to });
  }

  async function handleMoveEntry(relPath: string, targetParentRelDir: string, kind: 'dir' | 'file') {
    if (multi.items().length > 1 && multi.paths().has(relPath)) {
      openMove(multi.items(), targetParentRelDir);
      return;
    }
    const key = scopeKey();
    try {
      const res = await invoke<{ newRelPath: string }>('projects.files.move', {
        projectId: props.project.id,
        relPath,
        targetParentRelDir,
      });
      if (disposed || scopeKey() !== key) return;
      shortcuts.remember(targetParentRelDir);
      pathChanged(relPath, res.newRelPath, kind);
      toast.success(t('desktop.projects.movedSuccess'));
    } catch (error) {
      toast.error(formatError(error).message);
    }
  }

  const drafts = createProjectDraftActions(props, {
    current: () => !disposed && props.canWrite && !nameDialog(),
    open: (request) => {
      setCreateMenuOpen(false);
      setNameDialog(request);
    },
  });
  async function handleTreeRequest(e: Event) {
    const detail = (e as CustomEvent<TreeRequest>).detail;
    if (detail?.projectId !== props.project.id) return;
    if (detail.action === 'projectDuplicate' || detail.action === 'projectClipboard') {
      await drafts.start(detail.action === 'projectDuplicate');
      return;
    }
    if (detail.action === 'worksets') {
      props.onRevealTree?.();
      setFileSearch('');
      requestAnimationFrame(() => openWorksets?.());
      return;
    }
    if (detail.action === 'rename') {
      if (!detail.path || !props.canWrite) return;
      const name = detail.path.split('/').pop() || detail.path;
      const kind = detail.kind ?? (props.selection?.relPath === detail.path ? props.selection.kind : 'file');
      const targetEntry: ProjectFileEntry = {
        name,
        relPath: detail.path,
        kind,
        ext: kind === 'file' && name.includes('.') ? `.${name.split('.').pop()!.toLowerCase()}` : '',
        size: 0,
        mtimeMs: 0,
        tier: kind === 'file' ? 'editable' : 'view_only',
        editable: kind === 'file',
        aiReadOnly: false,
      };
      guarded(() => setNameDialog({ mode: 'rename', entry: targetEntry, value: name }));
      return;
    }
    if (detail.action !== 'reveal') {
      const template = detail.templateId
        ? props.manifest?.documentTemplates?.find((t) => t.id === detail.templateId)
        : undefined;
      if (!detail.templateId || template)
        openCreateDialog('md', template, detail.action === 'new' ? detail.path : undefined, detail.action === 'choose');
      return;
    }
    multi.clear();
    props.onRevealTree?.();
    props.onRailTabChange('files');
    setFileSearch('');
    setFilter('all');
    setReveal(detail.path);
    if (detail.path) tree.reveal(detail.path);
    else rail?.querySelector('.project-rail-scroll')?.scrollTo({ top: 0 });
  }
  onSettled(() => window.addEventListener(TREE_REQUEST, handleTreeRequest));
  onCleanup(() => {
    disposed = true;
    window.removeEventListener(TREE_REQUEST, handleTreeRequest);
  });

  async function handleDropOnDir(e: DragEvent, targetDirRelPath: string) {
    e.preventDefault();
    e.stopPropagation();
    setDropTargetDir(null);
    if (!props.canWrite) return;

    const internalRaw = e.dataTransfer?.getData(INTERNAL_DRAG_MIME);
    if (internalRaw) {
      try {
        const parsed = JSON.parse(internalRaw) as { relPath: string; kind: 'file' | 'dir' };
        if (parsed.relPath && parsed.relPath !== targetDirRelPath) {
          guarded(() => void handleMoveEntry(parsed.relPath, targetDirRelPath, parsed.kind));
        }
      } catch {
        // Ignore invalid internal drag payload.
      }
      return;
    }

    if (!remote.isRemote() && e.dataTransfer?.files?.length) {
      const localPaths = extractDroppedLocalPaths(e.dataTransfer.files);
      if (localPaths.length > 0) {
        try {
          const res = await invoke<{ imported: Array<{ relPath: string }> }>('projects.files.importLocal', {
            projectId: props.project.id,
            sourcePaths: localPaths,
            targetParentRelDir: targetDirRelPath,
          });
          if (res.imported.length > 0) {
            props.onFilesMutated();
            toast.success(t('desktop.projects.importedFiles', { count: res.imported.length }));
          }
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  async function handleTogglePin(relPath: string) {
    setEntryMenu(undefined);
    try {
      await invoke('projects.files.togglePin', { projectId: props.project.id, relPath });
      props.onFilesMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function confirmTrash() {
    const entry = trashTarget();
    const key = scopeKey();
    if (!entry) return;
    setTrashTarget(undefined);
    try {
      await invoke('projects.files.trash', { projectId: props.project.id, relPath: entry.relPath });
      if (disposed || key !== scopeKey()) return;
      multi.clear();
      if (entry.kind === 'dir') {
        shortcuts.change(entry.relPath);
        tree.moved(entry.relPath);
      }
      props.onFilesMutated();
      props.onPathRemoved?.(entry.relPath);
      if (props.selection && isInside(props.selection.relPath, entry.relPath)) {
        props.onSelectEntry(undefined);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const railTabOptions = createMemo(() => [
    { value: 'files' as const, label: t('desktop.projects.railFiles'), icon: 'folder' as const },
    { value: 'conversations' as const, label: t('desktop.projects.railConversations'), icon: 'chat' as const },
    { value: 'tags_tasks' as const, label: t('desktop.projects.railTagsTasks'), icon: 'checklist' as const },
  ]);

  return (
    <aside ref={rail} class="project-rail" aria-label={t('desktop.projects.railFiles')}>
      <div class="project-rail-switch-wrap">
        <SlidingSegmentedControl
          options={railTabOptions()}
          value={props.railTab}
          onChange={props.onRailTabChange}
          size="sm"
          fullWidth
          ariaLabel={t('desktop.projects.railFiles')}
        />
      </div>

      <Show
        when={props.railTab === 'files'}
        fallback={
          <Show
            when={props.railTab === 'conversations'}
            fallback={
              <ProjectTagTaskRail
                projectId={props.project.id}
                canWrite={props.canWrite}
                dirtyCompanion={props.dirtyCompanion}
                dirtyPath={props.dirty ? props.selection?.relPath : undefined}
                refreshTick={props.fileRefreshTick}
                onOpenSearchWithTag={(tagQ) => props.onOpenSearch(tagQ)}
                onOpenFileAtLine={(relPath, lineNumber) => props.onSelectEntry({ kind: 'file', relPath, lineNumber })}
                onMutated={() => {
                  props.onFilesMutated();
                }}
              />
            }
          >
            <ProjectConversationsPanel
              project={props.project}
              bots={props.bots}
              groupChats={props.groupChats}
              activeEntity={props.activeEntity}
              activeSessionId={props.activeSessionId}
              openedFileRelPath={props.selection?.kind === 'file' ? props.selection.relPath : undefined}
              inboxDir={props.inboxDir}
              canWrite={props.canWrite}
              onSelectConversation={props.onSelectConversation}
              onNewConversation={props.onNewConversation}
              onConversationRemoved={props.onConversationRemoved}
              onOpenFile={(relPath) => props.onSelectEntry({ kind: 'file', relPath })}
              onPromoteToFlow={props.onPromoteToFlow}
              onFilesMutated={() => {
                props.onFilesMutated();
              }}
            />
          </Show>
        }
      >
        <Show when={multi.items().length}>
          <ProjectTreeSelection
            entries={multi.selected()}
            onMove={() => guarded(() => openMove(multi.items()))}
            onQuote={props.onQuoteFilesToChat}
            onClear={multi.clear}
            canMove={props.canWrite && multi.items().every((entry) => props.canManage !== false || !entry.aiReadOnly)}
            onScope={(paths) => {
              shortcuts.select(paths);
              searchInput?.focus();
            }}
          />
        </Show>
        <div class="project-file-search-bar">
          <ProjectWorksets
            selected={multi
              .selected()
              .filter((entry) => entry.kind === 'dir')
              .map((entry) => entry.relPath)}
            register={(open) => {
              openWorksets = open;
            }}
            onSelect={() => searchInput?.focus()}
          />
          <Icon name="search" size="xs" />
          <input
            type="search"
            ref={searchInput}
            value={fileSearch()}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={(e) => {
              setComposing(false);
              setFileSearch(e.currentTarget.value);
            }}
            placeholder={t('desktop.projects.searchFilesPlaceholder')}
            onInput={(e) => setFileSearch(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (composing() || e.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                setFileSearch('');
              } else if (fileSearch().trim() && fileSearch().trim() === e.currentTarget.value.trim()) keyboard?.(e);
            }}
          />
          <Show
            when={fileSearch().trim().length > 0}
            fallback={
              <button
                type="button"
                class="project-search-clear-btn"
                title={t('desktop.projects.searchProjectTitle')}
                onClick={() => props.onOpenSearch(undefined, 'quick')}
              >
                <span class="project-rail-kbd">
                  {formatShortcutDisplay(resolveShortcutChord('projectQuickOpen'), t)}
                </span>
              </button>
            }
          >
            <button
              type="button"
              class="project-search-clear-btn"
              onClick={() => {
                setFileSearch('');
              }}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>

        <Show when={shortcuts.unavailable() > 0}>
          <span class="project-conv-meta" role="status">
            {t('desktop.projects.worksetUnavailable', { count: shortcuts.unavailable() })}
          </span>
        </Show>
        <Show
          when={fileSearch().trim().length > 0}
          fallback={
            <>
              <div class="project-rail-toolbar">
                <ProjectFileFilter
                  value={filter()}
                  onChange={(kind) => {
                    setReveal(undefined);
                    multi.clear();
                    setFilter(kind);
                  }}
                />
                <div class="project-rail-actions">
                  <Show when={tree.stale()}>
                    <button
                      type="button"
                      class="icon-button"
                      title={t('desktop.projects.retryFolder')}
                      aria-label={t('desktop.projects.retryFolder')}
                      onClick={tree.refresh}
                    >
                      <Icon name="refresh" size="xs" />
                    </button>
                  </Show>
                  <Show when={Object.keys(tree.expanded()).length && !tree.stale()}>
                    <button
                      type="button"
                      class="icon-button"
                      title={t('desktop.projects.collapseTree')}
                      aria-label={t('desktop.projects.collapseTree')}
                      onClick={() => {
                        tree.collapse();
                        multi.clear();
                        setReveal(undefined);
                      }}
                    >
                      <Icon name="up" size="xs" />
                    </button>
                  </Show>
                  <button
                    type="button"
                    class={['icon-button', { 'is-sorted': sort() === 'recent' }]}
                    aria-pressed={sort() === 'recent' ? 'true' : 'false'}
                    title={t(sort() === 'name' ? 'desktop.projects.sortRecent' : 'desktop.projects.sortName')}
                    onClick={() => setSort((s) => (s === 'name' ? 'recent' : 'name'))}
                  >
                    <Icon name="sort" size="xs" />
                  </button>
                  <Show when={props.canWrite}>
                    <button
                      ref={createBtnRef}
                      type="button"
                      class="icon-button"
                      aria-expanded={createMenuOpen() ? 'true' : 'false'}
                      aria-haspopup="menu"
                      title={t('desktop.projects.newFile')}
                      onClick={() => setCreateMenuOpen((v) => !v)}
                    >
                      <Icon name="plus" size="xs" />
                    </button>
                    <AnchoredMenuPortal
                      open={createMenuOpen()}
                      anchorEl={createBtnRef}
                      align="end"
                      minWidth={204}
                      class="project-portal-menu"
                      onClose={() => setCreateMenuOpen(false)}
                    >
                      <button type="button" class="project-popover-item" onClick={() => openCreateDialog('md')}>
                        <Icon name="file" size="sm" />
                        <span>{t('desktop.projects.newMarkdown')}</span>
                      </button>
                      <For each={props.manifest?.documentTemplates ?? []}>
                        {(tpl) => (
                          <button
                            type="button"
                            class="project-popover-item"
                            onClick={() => openCreateDialog('md', tpl)}
                          >
                            <Icon name="sparkles" size="sm" />
                            <span>{localizedTemplateLabel(t, tpl)}</span>
                          </button>
                        )}
                      </For>
                      <drafts.Menu />
                      <button type="button" class="project-popover-item" onClick={() => openCreateDialog('csv')}>
                        <Icon name="fileSheet" size="sm" />
                        <span>{t('desktop.projects.newCsv')}</span>
                      </button>
                      <button type="button" class="project-popover-item" onClick={() => openCreateDialog('folder')}>
                        <Icon name="folder" size="sm" />
                        <span>{t('desktop.projects.newFolder')}</span>
                      </button>
                    </AnchoredMenuPortal>
                  </Show>
                </div>
              </div>

              <div
                class={['project-rail-scroll', 'project-tree-scroll', { 'is-drop-target': dropTargetDir() === '' }]}
                role="tree"
                aria-label={t('desktop.projects.railFiles')}
                onDragOver={(e) => {
                  if (!props.canWrite) return;
                  e.preventDefault();
                  setDropTargetDir('');
                }}
                onDragLeave={() => {
                  if (dropTargetDir() === '') setDropTargetDir(null);
                }}
                onDrop={(e) => void handleDropOnDir(e, '')}
              >
                <ProjectPinnedSection
                  pinnedDirs={shortcuts.pinned()}
                  pinnedFiles={root()?.pinnedEntries ?? []}
                  immutableDirs={props.manifest?.immutableDirs}
                  tree={tree}
                  filtered={filter() !== 'all'}
                  canWrite={props.canWrite}
                  canManage={props.canManage}
                  selectedPath={props.selection?.relPath}
                  menuPath={
                    entryMenu() ? `${entryMenu()!.fromPinned ? 'pinned:' : ''}${entryMenu()!.entry.relPath}` : undefined
                  }
                  dropTarget={dropTargetDir()}
                  onDropTarget={setDropTargetDir}
                  onDrop={handleDropOnDir}
                  onMenu={setEntryMenu}
                  onOpen={(entry) => {
                    if (entry.kind === 'dir') shortcuts.remember(entry.relPath);
                    props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
                  }}
                />
                <Show when={shortcuts.pinned().length + (root()?.pinnedEntries?.length ?? 0) > 0}>
                  <div class="project-rail-section-label">{t('desktop.projects.projectFilesSection')}</div>
                </Show>

                <ProjectTreeRows
                  tree={tree}
                  filtered={filter() !== 'all'}
                  canWrite={props.canWrite}
                  canManage={props.canManage}
                  selectedPath={props.selection?.relPath}
                  multi={multi}
                  dropTarget={dropTargetDir()}
                  onDropTarget={setDropTargetDir}
                  onDrop={handleDropOnDir}
                  menuPath={entryMenu() && !entryMenu()!.fromPinned ? entryMenu()!.entry.relPath : undefined}
                  onMenu={setEntryMenu}
                  onOpen={(entry) => {
                    if (entry.kind === 'dir') shortcuts.remember(entry.relPath);
                    props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
                  }}
                />
              </div>
            </>
          }
        >
          <ProjectSearchPanel
            projectId={props.project.id}
            query={fileSearch()}
            selectedRelPath={props.selection?.relPath}
            composing={composing()}
            focus={() => searchInput?.focus()}
            onKeyboard={(handler) => {
              keyboard = handler;
            }}
            onSelectDirectory={(relPath) => {
              shortcuts.remember(relPath);
              props.onSelectEntry({ kind: 'dir', relPath });
            }}
            onSelectFile={(relPath, lineNumber, pdfPage) =>
              props.onSelectEntry({ kind: 'file', relPath, lineNumber, pdfPage })
            }
          />
        </Show>

        <div class="project-rail-footer">
          <button type="button" class="project-changes-toggle" onClick={() => setChangesOpen((v) => !v)}>
            <span>{t('desktop.projects.aiChangesTimeline')}</span>
            <Icon name={changesOpen() ? 'down' : 'next'} size="xs" />
          </button>
          <Show when={changesOpen()}>
            <div class="project-changes-list">
              <Show
                when={(changes.data()?.changes?.length ?? 0) > 0}
                fallback={<span class="project-change-item">{t('desktop.projects.noAiChanges')}</span>}
              >
                <For each={changes.data()?.changes ?? []}>
                  {(cs) => (
                    <button
                      type="button"
                      class={['project-change-item is-clickable', { 'is-undone': cs.workspaceState === 'undone' }]}
                      onClick={() => setInspectChangeSet(cs)}
                    >
                      <span class="project-change-path">{cs.files?.[0]?.path ?? cs.id}</span>
                      <span class="project-change-meta">
                        <Show when={cs.workspaceState === 'undone'}>
                          <span class="project-tree-tag">{t('desktop.projects.diffUndoneBadge')}</span>
                        </Show>
                        <span class="project-change-stats">
                          <Show when={cs.additions > 0}>
                            <span class="diff-stat-add">+{cs.additions}</span>
                          </Show>
                          <Show when={cs.deletions > 0}>
                            <span class="diff-stat-del">-{cs.deletions}</span>
                          </Show>
                        </span>
                        <span class="project-change-count">{cs.files?.length ?? 0}</span>
                      </span>
                    </button>
                  )}
                </For>
              </Show>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={nameDialog()}>
        {(dlg) => (
          <ProjectEntryDialog
            request={dlg()}
            projectId={props.project.id}
            canWrite={props.canWrite}
            canManage={props.canManage}
            selection={props.selection}
            shortcuts={shortcuts}
            onClose={() => setNameDialog(undefined)}
            onSelect={props.onSelectEntry}
            onBeforePathChange={guarded}
            onCreate={createEntry}
            onPathChanged={pathChanged}
            onMoved={(pending) => multi.setSelected(pending)}
          />
        )}
      </Show>

      <Show when={trashTarget()}>
        {(entry) => (
          <Modal title={t('desktop.projects.trashFile')} onClose={() => setTrashTarget(undefined)}>
            <p>{t('desktop.projects.confirmTrash', { name: entry().name })}</p>
            <div class="project-modal-actions">
              <Action onClick={() => setTrashTarget(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
              <button type="button" class="project-neutral-cta" onClick={() => void confirmTrash()}>
                {t('desktop.projects.trashFile')}
              </button>
            </div>
          </Modal>
        )}
      </Show>
      <AnchoredMenuPortal
        open={Boolean(entryMenu())}
        anchorEl={entryMenu()?.anchorEl}
        anchorPoint={entryMenu()?.anchorPoint}
        align="end"
        minWidth={216}
        class="project-portal-menu"
        onClose={() => setEntryMenu(undefined)}
      >
        <Show when={entryMenu()}>
          {(menu) => {
            const entry = () => menu().entry;
            const isFilePinned = () =>
              Boolean(entry().pinned) || Boolean(root()?.pinnedEntries?.some((p) => p.relPath === entry().relPath));
            return (
              <>
                <Show when={entry().kind === 'dir'}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const relPath = entry().relPath;
                      setEntryMenu(undefined);
                      shortcuts.remember(relPath);
                      props.onSelectEntry({ kind: 'dir', relPath });
                    }}
                  >
                    <Icon name="grid" size="sm" />
                    <span>{t('desktop.projects.openFolderView')}</span>
                  </button>
                </Show>
                <Show when={menu().fromPinned}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const relPath = entry().relPath;
                      setEntryMenu(undefined);
                      setFileSearch('');
                      setFilter('all');
                      setReveal(relPath);
                      tree.reveal(relPath);
                    }}
                  >
                    <Icon name="search" size="sm" />
                    <span>{t('desktop.projects.navReveal')}</span>
                  </button>
                </Show>
                <Show when={props.onQuoteFilesToChat}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const { kind, relPath } = entry();
                      setEntryMenu(undefined);
                      props.onQuoteFilesToChat?.([{ kind, relPath }]);
                    }}
                  >
                    <Icon name="chat" size="sm" />
                    <span>{t('desktop.projects.mentionInChat')}</span>
                  </button>
                </Show>
                <button
                  type="button"
                  class="project-popover-item"
                  onClick={() => {
                    const relPath = entry().relPath;
                    setEntryMenu(undefined);
                    void navigator.clipboard?.writeText(relPath);
                    toast.success(t('common.action.copied'));
                  }}
                >
                  <Icon name="copy" size="sm" />
                  <span>{t('desktop.projects.copyRelPath')}</span>
                </button>
                <Show when={!remote.isRemote()}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const relPath = entry().relPath;
                      setEntryMenu(undefined);
                      void invoke('projects.files.revealInFinder', {
                        projectId: props.project.id,
                        relPath,
                      }).catch((err) => toast.error(String(err)));
                    }}
                  >
                    <Icon name="folder" size="sm" />
                    <span>{t('desktop.projects.revealInFinder')}</span>
                  </button>
                  <Show when={entry().kind === 'file'}>
                    <button
                      type="button"
                      class="project-popover-item"
                      onClick={() => {
                        const relPath = entry().relPath;
                        setEntryMenu(undefined);
                        void invoke('projects.files.openExternal', {
                          projectId: props.project.id,
                          relPath,
                        }).catch((err) => toast.error(String(err)));
                      }}
                    >
                      <Icon name="arrowUpRight" size="sm" />
                      <span>{t('desktop.projects.openExternalApp')}</span>
                    </button>
                  </Show>
                </Show>
                <Show when={entry().kind === 'dir'}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      shortcuts.toggle(entry().relPath);
                      setEntryMenu(undefined);
                    }}
                  >
                    <Icon name="pin" size="sm" />
                    <span>
                      {t(
                        shortcuts.pinned().includes(entry().relPath)
                          ? 'desktop.projects.navUnpinDir'
                          : 'desktop.projects.navPinDir',
                      )}
                    </span>
                  </button>
                  <Show when={props.canWrite && (props.canManage !== false || !entry().aiReadOnly)}>
                    <button
                      type="button"
                      class="project-popover-item"
                      onClick={() => {
                        openCreateDialog('md', undefined, entry().relPath);
                        setEntryMenu(undefined);
                      }}
                    >
                      <Icon name="plus" size="sm" />
                      <span>{t('desktop.projects.navNewHere')}</span>
                    </button>
                  </Show>
                </Show>
                <Show when={entry().kind === 'file' && props.canManage !== false}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => void handleTogglePin(entry().relPath)}
                  >
                    <Icon name="pin" size="sm" />
                    <span>{t(isFilePinned() ? 'desktop.projects.unpinFile' : 'desktop.projects.pinFile')}</span>
                  </button>
                </Show>
                <Show when={props.canWrite && (props.canManage !== false || !entry().aiReadOnly)}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const target = entry();
                      setEntryMenu(undefined);
                      guarded(() => setNameDialog({ mode: 'rename', entry: target, value: target.name }));
                    }}
                  >
                    <Icon name="edit" size="sm" />
                    <span>{t('desktop.projects.renameFile')}</span>
                  </button>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const target = entry();
                      setEntryMenu(undefined);
                      guarded(() => openMove([target]));
                    }}
                  >
                    <Icon name="folder" size="sm" />
                    <span>{t('desktop.projects.moveFile')}</span>
                  </button>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const target = entry();
                      setEntryMenu(undefined);
                      guarded(() => setTrashTarget(target));
                    }}
                  >
                    <Icon name="trash" size="sm" />
                    <span>{t('desktop.projects.trashFile')}</span>
                  </button>
                </Show>
              </>
            );
          }}
        </Show>
      </AnchoredMenuPortal>

      <Show when={inspectChangeSet()}>
        {(cs) => (
          <ProjectChangeDiffModal
            projectId={props.project.id}
            changeSet={cs()}
            canWrite={props.canWrite}
            onJumpToSession={(botId, sessionId) =>
              props.onSelectConversation({
                sessionId,
                kind: 'bot',
                entityId: botId,
                entityName: props.bots.find((b) => b.id === botId)?.name ?? botId,
                title: cs().files?.[0]?.path ?? 'Conversation',
                updatedAt: cs().createdAt ?? Date.now(),
                createdAt: cs().createdAt ?? Date.now(),
                messageCount: 1,
                referencedRelPaths: [],
                hasHandoffSummary: false,
              })
            }
            onMutated={() => {
              changes.refresh();
              props.onFilesMutated();
            }}
            onClose={() => setInspectChangeSet(undefined)}
          />
        )}
      </Show>
    </aside>
  );
}
