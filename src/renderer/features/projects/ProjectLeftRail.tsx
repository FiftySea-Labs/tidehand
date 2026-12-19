import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Action, Field, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import { ProjectChangeDiffModal } from './ProjectChangeDiffModal';
import { ProjectSearchPanel } from './ProjectSearchPanel';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';
import type {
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
  if (entry.ext === '.mp3' || entry.ext === '.wav' || entry.ext === '.m4a') return 'fileAudio';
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

function formatShortTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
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
  project: ProjectRecord;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  railTab: ProjectLeftRailTab;
  onRailTabChange: (tab: ProjectLeftRailTab) => void;
  selection: ProjectActiveSelection | undefined;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  activeSessionId?: string;
  onSelectConversation: (conv: ProjectConversationSummary) => void;
  onNewConversation: () => void;
  onOpenSearch: (initialQuery?: string) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  canWrite: boolean;
  canManage?: boolean;
  fileRefreshTick: number;
  onFilesMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [filter, setFilter] = createSignal<ProjectFileFilterKind>('all');
  const [sort, setSort] = createSignal<ProjectFileSortMode>('name');
  const [expandedDirs, setExpandedDirs] = createSignal<Record<string, ProjectFileEntry[]>>({});
  const [openMenuRelPath, setOpenMenuRelPath] = createSignal<string>();
  const [createMenuOpen, setCreateMenuOpen] = createSignal(false);
  const [nameDialog, setNameDialog] = createSignal<
    | { mode: 'create'; kind: 'md' | 'thesis' | 'csv' | 'folder'; value: string }
    | { mode: 'rename'; entry: ProjectFileEntry; value: string }
    | { mode: 'move'; entry: ProjectFileEntry; value: string }
  >();
  const [trashTarget, setTrashTarget] = createSignal<ProjectFileEntry>();
  const [changesOpen, setChangesOpen] = createSignal(false);
  const [inspectChangeSet, setInspectChangeSet] = createSignal<TurnChangeSetSummary>();
  const [convSearch, setConvSearch] = createSignal('');
  const [convEntityFilter, setConvEntityFilter] = createSignal<string>('all');
  const [fileSearch, setFileSearch] = createSignal('');
  const [dropTargetDir, setDropTargetDir] = createSignal<string | null>(null);

  createEffect(
    () => Boolean(openMenuRelPath() || createMenuOpen()),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setOpenMenuRelPath(undefined);
          setCreateMenuOpen(false);
        }
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (
          target?.closest('.project-anchored-popover') ||
          target?.closest('.project-tree-more') ||
          target?.closest('.project-rail-actions')
        ) {
          return;
        }
        setOpenMenuRelPath(undefined);
        setCreateMenuOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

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

  const conversations = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.list',
    () => ({
      projectId: props.project.id,
      query: convSearch().trim() || undefined,
      entityId: convEntityFilter() === 'all' ? undefined : convEntityFilter(),
      limit: 60,
    }),
    true,
  );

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
      setExpandedDirs((prev) => ({ ...prev, [relDir]: res.entries }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function openCreateDialog(kind: 'md' | 'thesis' | 'csv' | 'folder') {
    setCreateMenuOpen(false);
    const defaultLabel =
      kind === 'folder'
        ? 'New-Folder'
        : kind === 'csv'
          ? 'tracker.csv'
          : kind === 'thesis'
            ? 'ticker-thesis.md'
            : 'note.md';
    setNameDialog({ mode: 'create', kind, value: defaultLabel });
  }

  async function submitNameDialog(e: Event) {
    e.preventDefault();
    const dlg = nameDialog();
    if (!dlg) return;
    const trimmed = dlg.value.trim();
    if (dlg.mode !== 'move' && !trimmed) return;
    setNameDialog(undefined);

    if (dlg.mode === 'create') {
      const parentRelDir =
        props.selection?.kind === 'dir'
          ? props.selection.relPath
          : props.selection?.relPath.includes('/')
            ? props.selection.relPath.slice(0, props.selection.relPath.lastIndexOf('/'))
            : '';
      try {
        const res = await invoke<{ relPath: string; kind: 'file' | 'dir' }>('projects.files.createEntry', {
          projectId: props.project.id,
          parentRelDir,
          name: trimmed,
          kind: dlg.kind,
        });
        props.onFilesMutated();
        rootDir.refresh();
        props.onSelectEntry({ kind: res.kind, relPath: res.relPath });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (dlg.mode === 'move') {
      await handleMoveEntry(dlg.entry.relPath, trimmed, dlg.entry.kind);
      return;
    }

    if (trimmed === dlg.entry.name) return;
    try {
      const res = await invoke<{ newRelPath: string }>('projects.files.rename', {
        projectId: props.project.id,
        relPath: dlg.entry.relPath,
        newName: trimmed,
      });
      props.onFilesMutated();
      rootDir.refresh();
      if (props.selection?.relPath === dlg.entry.relPath) {
        props.onSelectEntry({ kind: dlg.entry.kind, relPath: res.newRelPath });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleMoveEntry(relPath: string, targetParentRelDir: string, kind: 'file' | 'dir') {
    try {
      const res = await invoke<{ oldRelPath: string; newRelPath: string }>('projects.files.move', {
        projectId: props.project.id,
        relPath,
        targetParentRelDir,
      });
      props.onFilesMutated();
      rootDir.refresh();
      if (props.selection?.relPath === relPath) {
        props.onSelectEntry({ kind, relPath: res.newRelPath });
      }
      toast.success(t('desktop.projects.movedSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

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
          await handleMoveEntry(parsed.relPath, targetDirRelPath, parsed.kind);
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
    setOpenMenuRelPath(undefined);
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
    if (!entry) return;
    setTrashTarget(undefined);
    try {
      await invoke('projects.files.trash', { projectId: props.project.id, relPath: entry.relPath });
      props.onFilesMutated();
      rootDir.refresh();
      if (props.selection?.relPath === entry.relPath) {
        props.onSelectEntry(undefined);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const boundEntityChips = createMemo(() => {
    const out: Array<{ id: string; name: string }> = [];
    const botIds = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
    for (const bot of props.bots) {
      if (botIds.has(bot.id)) out.push({ id: bot.id, name: bot.name });
    }
    for (const gc of props.groupChats) {
      if (props.project.groupChatIds?.includes(gc.id)) out.push({ id: gc.id, name: gc.name });
    }
    return out;
  });

  function renderTreeRows(entries: readonly ProjectFileEntry[], depth: number) {
    return (
      <For each={entries}>
        {(entry) => {
          const isExpanded = () => entry.kind === 'dir' && Object.hasOwn(expandedDirs(), entry.relPath);
          const isSelected = () => props.selection?.relPath === entry.relPath;
          const isDropTarget = () => entry.kind === 'dir' && dropTargetDir() === entry.relPath;
          return (
            <>
              <div
                class={['project-tree-row', { 'is-selected': isSelected(), 'is-drop-target': isDropTarget() }]}
                style={{ 'padding-left': `${8 + depth * 14}px` }}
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
                onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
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
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenMenuRelPath((cur) => (cur === entry.relPath ? undefined : entry.relPath));
                  }}
                >
                  <Icon name="more" size="xs" />
                </button>
                <Show when={openMenuRelPath() === entry.relPath}>
                  <div class="project-anchored-popover is-right" onClick={(e) => e.stopPropagation()}>
                    <Show when={props.onQuoteFileToChat}>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setOpenMenuRelPath(undefined);
                          props.onQuoteFileToChat?.(entry.relPath);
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
                        setOpenMenuRelPath(undefined);
                        void navigator.clipboard?.writeText(entry.relPath);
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
                          setOpenMenuRelPath(undefined);
                          void invoke('projects.files.revealInFinder', {
                            projectId: props.project.id,
                            relPath: entry.relPath,
                          }).catch((err) => toast.error(String(err)));
                        }}
                      >
                        <Icon name="folder" size="sm" />
                        <span>{t('desktop.projects.revealInFinder')}</span>
                      </button>
                      <Show when={entry.kind === 'file'}>
                        <button
                          type="button"
                          class="project-popover-item"
                          onClick={() => {
                            setOpenMenuRelPath(undefined);
                            void invoke('projects.files.openExternal', {
                              projectId: props.project.id,
                              relPath: entry.relPath,
                            }).catch((err) => toast.error(String(err)));
                          }}
                        >
                          <Icon name="arrowUpRight" size="sm" />
                          <span>{t('desktop.projects.openExternalApp')}</span>
                        </button>
                      </Show>
                    </Show>
                    <Show when={entry.kind === 'file' && props.canManage !== false}>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => void handleTogglePin(entry.relPath)}
                      >
                        <Icon name="pin" size="sm" />
                        <span>{t(entry.pinned ? 'desktop.projects.unpinFile' : 'desktop.projects.pinFile')}</span>
                      </button>
                    </Show>
                    <Show when={props.canWrite && (props.canManage !== false || !entry.aiReadOnly)}>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setOpenMenuRelPath(undefined);
                          setNameDialog({ mode: 'rename', entry, value: entry.name });
                        }}
                      >
                        <Icon name="edit" size="sm" />
                        <span>{t('desktop.projects.renameFile')}</span>
                      </button>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setOpenMenuRelPath(undefined);
                          const parent = entry.relPath.includes('/')
                            ? entry.relPath.slice(0, entry.relPath.lastIndexOf('/'))
                            : '';
                          setNameDialog({ mode: 'move', entry, value: parent });
                        }}
                      >
                        <Icon name="folder" size="sm" />
                        <span>{t('desktop.projects.moveFile')}</span>
                      </button>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setOpenMenuRelPath(undefined);
                          setTrashTarget(entry);
                        }}
                      >
                        <Icon name="trash" size="sm" />
                        <span>{t('desktop.projects.trashFile')}</span>
                      </button>
                    </Show>
                  </div>
                </Show>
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
  ]);

  return (
    <aside class="project-rail" aria-label={t('desktop.projects.railFiles')}>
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
          <>
            <div class="project-conv-search">
              <input
                type="search"
                value={convSearch()}
                placeholder={t('desktop.projects.searchConversations')}
                onInput={(e) => setConvSearch(e.currentTarget.value)}
              />
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.newConversation')}
                onClick={props.onNewConversation}
              >
                <Icon name="plus" size="sm" />
              </button>
            </div>
            <div class="project-rail-toolbar">
              <div class="project-filter-pills">
                <button
                  type="button"
                  class={['project-filter-pill', { 'is-active': convEntityFilter() === 'all' }]}
                  onClick={() => setConvEntityFilter('all')}
                >
                  {t('desktop.projects.allMembers')}
                </button>
                <For each={boundEntityChips()}>
                  {(chip) => (
                    <button
                      type="button"
                      class={['project-filter-pill', { 'is-active': convEntityFilter() === chip.id }]}
                      onClick={() => setConvEntityFilter(chip.id)}
                    >
                      {chip.name}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <div class="project-rail-scroll">
              <Show
                when={(conversations.data()?.conversations?.length ?? 0) > 0}
                fallback={<p class="sidebar-empty">{t('desktop.projects.noConversations')}</p>}
              >
                <For each={conversations.data()?.conversations ?? []}>
                  {(conv) => (
                    <button
                      type="button"
                      class={['project-conv-row', { 'is-selected': props.activeSessionId === conv.sessionId }]}
                      onClick={() => props.onSelectConversation(conv)}
                    >
                      <span class="project-conv-row-top">
                        <span class="project-conv-title">{conv.title}</span>
                        <span class="project-conv-time">{formatShortTime(conv.updatedAt)}</span>
                      </span>
                      <span class="project-conv-meta">
                        {conv.entityName}
                        {conv.referencedRelPaths.length > 0 ? ` · ${conv.referencedRelPaths[0]}` : ''}
                      </span>
                    </button>
                  )}
                </For>
              </Show>
            </div>
          </>
        }
      >
        <button
          type="button"
          class={['project-rail-back-chat', { 'is-active': !props.selection }]}
          onClick={() => props.onSelectEntry(undefined)}
        >
          <Icon name="chat" size="sm" />
          <span>{t('desktop.projects.backToChat')}</span>
        </button>

        <div class="project-file-search-bar">
          <Icon name="search" size="xs" />
          <input
            type="search"
            value={fileSearch()}
            placeholder={t('desktop.projects.searchFilesPlaceholder')}
            onInput={(e) => setFileSearch(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFileSearch('');
            }}
          />
          <Show
            when={fileSearch().trim().length > 0}
            fallback={
              <button
                type="button"
                class="project-search-clear-btn"
                title={t('desktop.projects.searchProjectTitle')}
                onClick={() => props.onOpenSearch()}
              >
                <span class="project-rail-kbd">⌘P</span>
              </button>
            }
          >
            <button type="button" class="project-search-clear-btn" onClick={() => setFileSearch('')}>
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
                      type="button"
                      class="icon-button"
                      title={t('desktop.projects.newFile')}
                      onClick={() => setCreateMenuOpen((v) => !v)}
                    >
                      <Icon name="plus" size="xs" />
                    </button>
                    <Show when={createMenuOpen()}>
                      <div class="project-anchored-popover is-right">
                        <button type="button" class="project-popover-item" onClick={() => openCreateDialog('md')}>
                          <Icon name="file" size="sm" />
                          <span>{t('desktop.projects.newMarkdown')}</span>
                        </button>
                        <button type="button" class="project-popover-item" onClick={() => openCreateDialog('thesis')}>
                          <Icon name="sparkles" size="sm" />
                          <span>{t('desktop.projects.newThesis')}</span>
                        </button>
                        <button type="button" class="project-popover-item" onClick={() => openCreateDialog('csv')}>
                          <Icon name="fileSheet" size="sm" />
                          <span>{t('desktop.projects.newCsv')}</span>
                        </button>
                        <button type="button" class="project-popover-item" onClick={() => openCreateDialog('folder')}>
                          <Icon name="folder" size="sm" />
                          <span>{t('desktop.projects.newFolder')}</span>
                        </button>
                      </div>
                    </Show>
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
                <Show when={(rootDir.data()?.pinnedEntries?.length ?? 0) > 0}>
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
                          <Icon name="pin" size="xs" />
                          <span class="project-tree-name">{entry.name}</span>
                          <Show when={parentHint}>
                            <span class="project-tree-tag">{parentHint}</span>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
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
            onSelectFile={(relPath) => props.onSelectEntry({ kind: 'file', relPath })}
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
          <Modal
            title={t(
              dlg().mode === 'create'
                ? 'desktop.projects.newFile'
                : dlg().mode === 'move'
                  ? 'desktop.projects.moveFile'
                  : 'desktop.projects.renameFile',
            )}
            onClose={() => setNameDialog(undefined)}
          >
            <form class="form" onSubmit={(e) => void submitNameDialog(e)}>
              <Field
                label={t(dlg().mode === 'move' ? 'desktop.projects.targetDirLabel' : 'desktop.projects.colName')}
                value={dlg().value}
                placeholder={t(
                  dlg().mode === 'move'
                    ? 'desktop.projects.targetDirPlaceholder'
                    : 'desktop.projects.enterNamePlaceholder',
                )}
                onInput={(val) => setNameDialog((cur) => (cur ? { ...cur, value: val } : undefined))}
                required={dlg().mode !== 'move'}
              />
              <div class="project-modal-actions">
                <Action onClick={() => setNameDialog(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
                <button type="submit" class="project-neutral-cta">
                  {t('desktop.projects.saveFile')}
                </button>
              </div>
            </form>
          </Modal>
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
