import { createProjectDraftActions } from './ProjectDraftMenu';
import type { DocumentMemory } from './projectDocumentState';
import { createEffect, createMemo, createSignal, For, Show, onCleanup, onSettled } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import type { ProjectDocumentTemplate, ProjectManifestV1 } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Collapse } from '../../ui/Collapse';
import { Action, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import { ProjectChangeDiffModal } from './ProjectChangeDiffModal';
import { ProjectConversationsPanel } from './ProjectConversationsPanel';
import { ProjectEntryDialog, type ProjectEntryDialogState } from './ProjectEntryDialog';
import { ProjectTreeSelection, createTreeSelection } from './ProjectTreeSelection';
import {
  localizedTemplateLabel,
  newEntryDirectory,
  parentDir,
  isInside,
  remapDirectoryList,
} from './project-entry-navigation';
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
  ProjectListDirResponse,
  ProjectRecord,
} from './live-types';

const INTERNAL_DRAG_MIME = 'application/x-tidehand-project-entry';

function iconForEntry(entry: ProjectFileEntry): IconName {
  if (entry.kind === 'dir') return 'folder';
  if (entry.ext === '.pdf') return 'filePdf';
  if (entry.ext === '.csv' || entry.ext === '.tsv' || entry.ext === '.xlsx') return 'fileSheet';
  if (entry.ext === '.png' || entry.ext === '.jpg' || entry.ext === '.jpeg' || entry.ext === '.webp') return 'image';
  if (
    entry.ext === '.mp3' ||
    entry.ext === '.wav' ||
    entry.ext === '.m4a' ||
    entry.ext === '.ogg' ||
    entry.ext === '.opus' ||
    entry.ext === '.flac' ||
    entry.ext === '.aac'
  ) {
    return 'fileAudio';
  }
  if (entry.ext === '.zip' || entry.ext === '.tar' || entry.ext === '.gz') return 'fileArchive';
  if (
    entry.ext === '.ts' ||
    entry.ext === '.tsx' ||
    entry.ext === '.js' ||
    entry.ext === '.py' ||
    entry.ext === '.json'
  ) {
    return 'fileCode';
  }
  return 'file';
}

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
  const [expandedDirs, setExpandedDirs] = createSignal<Record<string, ProjectFileEntry[]>>({});
  const [entryMenu, setEntryMenu] = createSignal<{
    entry: ProjectFileEntry;
    anchorEl?: HTMLElement;
    anchorPoint?: AnchorPoint;
  }>();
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
  const scopeKey = () => JSON.stringify([shortcuts.accessKey(), props.canWrite]);
  const [trashTarget, setTrashTarget] = createSignal<ProjectFileEntry>();
  const [changesOpen, setChangesOpen] = createSignal(false);
  const [inspectChangeSet, setInspectChangeSet] = createSignal<TurnChangeSetSummary>();
  const [fileSearch, setFileSearch] = createSignal('');
  const [dropTargetDir, setDropTargetDir] = createSignal<string | null>(null);

  const rootDir = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () => ({
      projectId: props.project.id,
      relDir: '',
      filter: filter(),
      sort: sort(),
      _tick: props.fileRefreshTick,
    }),
    true,
  );

  createEffect(
    () => rootDir.data()?.pinnedEntries,
    (entries) => {
      if (entries) props.onPinnedChange?.(entries.map((item) => item.relPath));
    },
  );
  const multi = createTreeSelection(
    () => rootDir.data()?.entries ?? [],
    expandedDirs,
    () => props.selection?.relPath,
  );
  createEffect(shortcuts.identity, () => setNameDialog(undefined));
  createEffect(scopeKey, () => {
    setTrashTarget(undefined);
    setEntryMenu(undefined);
    setExpandedDirs({});
    multi.clear();
    setFileSearch('');
  });

  const changes = createHostQuery<{ changes: TurnChangeSetSummary[] }>(
    'projects.changes.list',
    () => (changesOpen() ? { projectId: props.project.id, limit: 20 } : undefined),
    false,
  );

  // Refresh expanded subdirectories when filter, sort, or mutations change.
  createEffect(
    () => ({ filter: filter(), sort: sort(), tick: props.fileRefreshTick }),
    ({ filter: f, sort: s }) => {
      const dirs = Object.keys(expandedDirs());
      if (dirs.length === 0) return;
      let cancelled = false;
      void Promise.all(
        dirs.map(async (relDir) => {
          try {
            const res = await invoke<ProjectListDirResponse>('projects.files.listDir', {
              projectId: props.project.id,
              relDir,
              filter: f,
              sort: s,
            });
            return [relDir, res.entries] as const;
          } catch {
            return [relDir, [] as ProjectFileEntry[]] as const;
          }
        }),
      ).then((pairs) => {
        if (cancelled) return;
        const next: Record<string, ProjectFileEntry[]> = {};
        for (const [k, v] of pairs) next[k] = [...v];
        setExpandedDirs(next);
      });
      return () => {
        cancelled = true;
      };
    },
  );

  async function toggleExpandDir(relDir: string, e: MouseEvent) {
    e.stopPropagation();
    const requestKey = scopeKey();
    const current = expandedDirs();
    if (Object.hasOwn(current, relDir)) {
      const { [relDir]: _omit, ...rest } = current;
      setExpandedDirs(rest);
      return;
    }
    try {
      const res = await invoke<ProjectListDirResponse>('projects.files.listDir', {
        projectId: props.project.id,
        relDir,
        filter: filter(),
        sort: sort(),
      });
      if (!disposed && requestKey === scopeKey()) setExpandedDirs((prev) => ({ ...prev, [relDir]: res.entries }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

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
    rootDir.refresh();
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
    rootDir.refresh();
    if (kind === 'dir') {
      shortcuts.change(from, to);
      setExpandedDirs((prev) =>
        Object.fromEntries(remapDirectoryList(Object.keys(prev), from, to).map((dir) => [dir, prev[dir] ?? []])),
      );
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
    if (detail.action !== 'reveal') {
      const template = detail.templateId
        ? props.manifest?.documentTemplates?.find((t) => t.id === detail.templateId)
        : undefined;
      if (!detail.templateId || template)
        openCreateDialog('md', template, detail.action === 'new' ? detail.path : undefined, detail.action === 'choose');
      return;
    }
    const key = scopeKey();
    multi.clear();
    props.onRevealTree?.();
    props.onRailTabChange('files');
    setFileSearch('');
    setFilter('all');
    const ancestors: string[] = [];
    if (!detail.path) {
      rail?.querySelector('.project-rail-scroll')?.scrollTo({ top: 0 });
      return;
    }
    for (let dir = parentDir(detail.path); dir; dir = parentDir(dir)) ancestors.push(dir);
    try {
      const entries = await Promise.all(
        ancestors.map(async (relDir) => {
          const result = await invoke<ProjectListDirResponse>('projects.files.listDir', {
            projectId: props.project.id,
            relDir,
            sort: sort(),
          });
          return [relDir, result.entries] as const;
        }),
      );
      if (disposed || scopeKey() !== key) return;
      setExpandedDirs((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
      requestAnimationFrame(() =>
        rail?.querySelector(`[data-project-entry="${CSS.escape(detail.path)}"]`)?.scrollIntoView({ block: 'center' }),
      );
    } catch (error) {
      toast.error(formatError(error).message);
    }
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
            rootDir.refresh();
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
      rootDir.refresh();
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
      }
      props.onFilesMutated();
      rootDir.refresh();
      props.onPathRemoved?.(entry.relPath);
      if (props.selection && isInside(props.selection.relPath, entry.relPath)) {
        props.onSelectEntry(undefined);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function renderTreeRows(entries: readonly ProjectFileEntry[], depth: number) {
    return (
      <For each={entries}>
        {(entry) => {
          const isExpanded = () => entry.kind === 'dir' && Object.hasOwn(expandedDirs(), entry.relPath);
          const isSelected = () =>
            multi.paths().size ? multi.paths().has(entry.relPath) : props.selection?.relPath === entry.relPath;
          const isDropTarget = () => entry.kind === 'dir' && dropTargetDir() === entry.relPath;
          const isMenuOpen = () => entryMenu()?.entry.relPath === entry.relPath;
          return (
            <>
              <div
                class={[
                  'project-tree-row',
                  { 'is-selected': isSelected(), 'is-drop-target': isDropTarget(), 'is-menu-open': isMenuOpen() },
                ]}
                data-project-entry={entry.relPath}
                style={{ 'padding-left': `${8 + depth * 14}px` }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setEntryMenu({ entry, anchorPoint: { x: e.clientX, y: e.clientY } });
                }}
                draggable={props.canWrite && (props.canManage !== false || !entry.aiReadOnly) ? 'true' : 'false'}
                onDragStart={(e) => {
                  e.dataTransfer?.setData(
                    INTERNAL_DRAG_MIME,
                    JSON.stringify({ relPath: entry.relPath, kind: entry.kind }),
                  );
                  e.dataTransfer?.setData(
                    COMPOSER_FILE_DRAG_MIME,
                    encodeComposerFileDrag({
                      kind: entry.kind === 'dir' ? 'dir' : 'file',
                      relPath: entry.relPath,
                      name: entry.name,
                    }),
                  );
                }}
                onDragOver={(e) => {
                  if (entry.kind !== 'dir' || !props.canWrite) return;
                  e.preventDefault();
                  setDropTargetDir(entry.relPath);
                }}
                onDragLeave={() => {
                  if (dropTargetDir() === entry.relPath) setDropTargetDir(null);
                }}
                onDrop={(e) => {
                  if (entry.kind !== 'dir') return;
                  void handleDropOnDir(e, entry.relPath);
                }}
                onClick={(e) => {
                  if (multi.onClick(entry, e)) return;
                  if (entry.kind === 'dir') shortcuts.remember(entry.relPath);
                  props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
                }}
              >
                <Show when={entry.kind === 'dir'} fallback={<Icon name={iconForEntry(entry)} size="sm" />}>
                  <button
                    type="button"
                    class="project-tree-more"
                    style={{ opacity: 1, width: '16px', height: '16px' }}
                    onClick={(e) => void toggleExpandDir(entry.relPath, e)}
                  >
                    <Icon name={isExpanded() ? 'down' : 'next'} size="xs" />
                  </button>
                  <Icon name="folder" size="sm" />
                </Show>
                <span class="project-tree-name">{entry.name}</span>
                <Show when={entry.aiReadOnly}>
                  <span class="project-tree-tag" title={t('desktop.projects.aiReadOnlyBadge')}>
                    <Icon name="shield" size="xs" />
                  </span>
                </Show>
                <Show when={entry.hasCompanionNotes}>
                  <span class="project-tree-tag">{t('desktop.projects.hasNotesBadge')}</span>
                </Show>
                <button
                  type="button"
                  class="project-tree-more"
                  aria-expanded={isMenuOpen() ? 'true' : 'false'}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    e.stopPropagation();
                    const trigger = e.currentTarget;
                    setEntryMenu((cur) =>
                      cur?.entry.relPath === entry.relPath ? undefined : { entry, anchorEl: trigger },
                    );
                  }}
                >
                  <Icon name="more" size="xs" />
                </button>
              </div>
              <Show when={entry.kind === 'dir'}>
                <Collapse open={isExpanded()}>
                  <div>{renderTreeRows(expandedDirs()[entry.relPath] ?? [], depth + 1)}</div>
                </Collapse>
              </Show>
            </>
          );
        }}
      </For>
    );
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
                refreshTick={props.fileRefreshTick}
                onOpenSearchWithTag={(tagQ) => props.onOpenSearch(tagQ)}
                onOpenFileAtLine={(relPath, lineNumber) => props.onSelectEntry({ kind: 'file', relPath, lineNumber })}
                onMutated={() => {
                  props.onFilesMutated();
                  rootDir.refresh();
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
                rootDir.refresh();
              }}
            />
          </Show>
        }
      >
        <Show when={Boolean(props.selection)}>
          <button type="button" class="project-rail-back-chat" onClick={() => props.onSelectEntry(undefined)}>
            <Icon name="chat" size="sm" />
            <span>{t('desktop.projects.backToChat')}</span>
          </button>
        </Show>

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
        <Show when={!fileSearch().trim()}>
          <div class="project-tree-batch">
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
          </div>
        </Show>
        <div class="project-file-search-bar">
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

        <Show
          when={fileSearch().trim().length > 0}
          fallback={
            <>
              <div class="project-rail-toolbar">
                <div class="project-filter-pills">
                  {(
                    [
                      ['all', 'desktop.projects.filterAll'],
                      ['md', 'desktop.projects.filterMd'],
                      ['pdf', 'desktop.projects.filterPdf'],
                      ['media', 'desktop.projects.filterMedia'],
                      ['sheet', 'desktop.projects.filterSheet'],
                    ] as const
                  ).map(([val, labelKey]) => (
                    <button
                      type="button"
                      class={['project-filter-pill', { 'is-active': filter() === val }]}
                      onClick={() => setFilter(val)}
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
                <div class="project-rail-actions">
                  <Show when={props.dailyJournalEnabled && props.onOpenTodayJournal}>
                    <button
                      type="button"
                      class="icon-button"
                      title={t('desktop.projects.openTodayJournalTooltip')}
                      onClick={() => props.onOpenTodayJournal?.()}
                    >
                      <Icon name="calendar" size="xs" />
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="icon-button"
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
                class={['project-rail-scroll', { 'is-drop-target': dropTargetDir() === '' }]}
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
                <For each={shortcuts.pinned()}>
                  {(dir) => (
                    <div
                      class="project-tree-row"
                      title={dir}
                      onClick={() => props.onSelectEntry({ kind: 'dir', relPath: dir })}
                    >
                      <Icon name="folder" size="xs" />
                      <span class="project-tree-name">{dir}</span>
                      <button
                        type="button"
                        class="project-tree-more"
                        title={t('desktop.projects.navUnpinDir')}
                        onClick={(event) => {
                          event.stopPropagation();
                          shortcuts.toggle(dir);
                        }}
                      >
                        <Icon name="pin" size="xs" filled />
                      </button>
                    </div>
                  )}
                </For>
                <Show when={(rootDir.data()?.pinnedEntries?.length ?? 0) > 0}>
                  <div class="project-rail-pinned-group">
                    <div class="project-rail-section-label">{t('desktop.projects.pinnedFiles')}</div>
                    <For each={rootDir.data()?.pinnedEntries ?? []}>
                      {(entry) => {
                        const parentHint = entry.relPath.includes('/')
                          ? entry.relPath.slice(0, entry.relPath.lastIndexOf('/')).split('/').pop()
                          : undefined;
                        return (
                          <div
                            class={['project-tree-row', { 'is-selected': props.selection?.relPath === entry.relPath }]}
                            title={entry.relPath}
                            onClick={() => props.onSelectEntry({ kind: 'file', relPath: entry.relPath })}
                          >
                            <Icon name="pin" size="xs" filled />
                            <span class="project-tree-name">{entry.name}</span>
                            <Show when={parentHint}>
                              <span class="project-tree-tag">{parentHint}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>

                <Show
                  when={(rootDir.data()?.entries?.length ?? 0) > 0}
                  fallback={<p class="sidebar-empty">{t('desktop.projects.emptyFolder')}</p>}
                >
                  {renderTreeRows(rootDir.data()?.entries ?? [], 0)}
                </Show>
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
            return (
              <>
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
                    <span>{t(entry().pinned ? 'desktop.projects.unpinFile' : 'desktop.projects.pinFile')}</span>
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
              rootDir.refresh();
              props.onFilesMutated();
            }}
            onClose={() => setInspectChangeSet(undefined)}
          />
        )}
      </Show>
    </aside>
  );
}
