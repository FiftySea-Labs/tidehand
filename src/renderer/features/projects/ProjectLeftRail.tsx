import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import type { ProjectDocumentTemplate, ProjectManifestV1 } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Collapse } from '../../ui/Collapse';
import { Action, Field, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import { ProjectChangeDiffModal } from './ProjectChangeDiffModal';
import { ProjectConversationsPanel } from './ProjectConversationsPanel';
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
  onSelectConversation: (conv: ProjectConversationSummary) => void;
  onNewConversation: (targetEntity?: ProjectActiveEntity) => void;
  onConversationRemoved: (removedSessionId: string, fallbackSessionId: string | undefined) => void;
  onPromoteToFlow?: (conv: ProjectConversationSummary) => void;
  onOpenSearch: (initialQuery?: string) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  dailyJournalEnabled?: boolean;
  onOpenTodayJournal?: () => void;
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
  const [entryMenu, setEntryMenu] = createSignal<{
    entry: ProjectFileEntry;
    anchorEl?: HTMLElement;
    anchorPoint?: AnchorPoint;
  }>();
  const [createMenuOpen, setCreateMenuOpen] = createSignal(false);
  let createBtnRef: HTMLButtonElement | undefined;
  const [nameDialog, setNameDialog] = createSignal<
    | { mode: 'create'; kind: 'md' | 'thesis' | 'csv' | 'folder'; value: string; template?: ProjectDocumentTemplate }
    | { mode: 'rename'; entry: ProjectFileEntry; value: string }
    | { mode: 'move'; entry: ProjectFileEntry; value: string }
  >();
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

  function openCreateDialog(kind: 'md' | 'thesis' | 'csv' | 'folder', template?: ProjectDocumentTemplate) {
    setCreateMenuOpen(false);
    if (template && !template.fileNameTemplate.includes('{{title}}') && !template.bodyTemplate.includes('{{title}}')) {
      // One-click creation for date-based templates (e.g. `{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md`).
      void createEntryDirect({ kind: 'md', name: '', template });
      return;
    }
    const defaultLabel = template
      ? ''
      : kind === 'folder'
        ? 'New-Folder'
        : kind === 'csv'
          ? 'tracker.csv'
          : kind === 'thesis'
            ? 'ticker-thesis.md'
            : 'note.md';
    setNameDialog({ mode: 'create', kind, value: defaultLabel, ...(template ? { template } : {}) });
  }

  async function createEntryDirect(params: {
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    name: string;
    template?: ProjectDocumentTemplate;
  }) {
    const parentRelDir = params.template?.defaultDir
      ? params.template.defaultDir
      : props.selection?.kind === 'dir'
        ? props.selection.relPath
        : props.selection?.relPath.includes('/')
          ? props.selection.relPath.slice(0, props.selection.relPath.lastIndexOf('/'))
          : '';
    try {
      const res = await invoke<{ relPath: string; kind: 'file' | 'dir' }>('projects.files.createEntry', {
        projectId: props.project.id,
        parentRelDir,
        name: params.name,
        kind: params.kind,
        ...(params.template ? { templateId: params.template.id } : {}),
        ...(params.template && params.name.trim() ? { templateVars: { title: params.name.trim() } } : {}),
        ...(params.template?.onExists === 'open_or_append' ? { onExists: 'open_or_append' } : {}),
      });
      props.onFilesMutated();
      rootDir.refresh();
      props.onSelectEntry({ kind: res.kind, relPath: res.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function submitNameDialog(e: Event) {
    e.preventDefault();
    const dlg = nameDialog();
    if (!dlg) return;
    const trimmed = dlg.value.trim();
    const allowEmpty = dlg.mode === 'move' || (dlg.mode === 'create' && Boolean(dlg.template));
    if (!allowEmpty && !trimmed) return;
    setNameDialog(undefined);

    if (dlg.mode === 'create') {
      await createEntryDirect({ kind: dlg.kind, name: trimmed, template: dlg.template });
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

  function renderTreeRows(entries: readonly ProjectFileEntry[], depth: number) {
    return (
      <For each={entries}>
        {(entry) => {
          const isExpanded = () => entry.kind === 'dir' && Object.hasOwn(expandedDirs(), entry.relPath);
          const isSelected = () => props.selection?.relPath === entry.relPath;
          const isDropTarget = () => entry.kind === 'dir' && dropTargetDir() === entry.relPath;
          const isMenuOpen = () => entryMenu()?.entry.relPath === entry.relPath;
          return (
            <>
              <div
                class={[
                  'project-tree-row',
                  { 'is-selected': isSelected(), 'is-drop-target': isDropTarget(), 'is-menu-open': isMenuOpen() },
                ]}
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
                            <span>{tpl.label}</span>
                          </button>
                        )}
                      </For>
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
                required={
                  dlg().mode !== 'move' &&
                  !(dlg().mode === 'create' && Boolean((dlg() as { template?: unknown }).template))
                }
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
                <Show when={props.onQuoteFileToChat}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const relPath = entry().relPath;
                      setEntryMenu(undefined);
                      props.onQuoteFileToChat?.(relPath);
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
                      setNameDialog({ mode: 'rename', entry: target, value: target.name });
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
                      const parent = target.relPath.includes('/')
                        ? target.relPath.slice(0, target.relPath.lastIndexOf('/'))
                        : '';
                      setNameDialog({ mode: 'move', entry: target, value: parent });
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
                      setTrashTarget(target);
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
