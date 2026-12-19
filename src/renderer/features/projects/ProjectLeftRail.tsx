import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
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
  canWrite: boolean;
  fileRefreshTick: number;
  onFilesMutated: () => void;
}) {
  const { t } = usePreferences();
  const [filter, setFilter] = createSignal<ProjectFileFilterKind>('all');
  const [sort, setSort] = createSignal<ProjectFileSortMode>('name');
  const [expandedDirs, setExpandedDirs] = createSignal<Record<string, ProjectFileEntry[]>>({});
  const [openMenuRelPath, setOpenMenuRelPath] = createSignal<string>();
  const [createMenuOpen, setCreateMenuOpen] = createSignal(false);
  const [changesOpen, setChangesOpen] = createSignal(false);
  const [convSearch, setConvSearch] = createSignal('');
  const [convEntityFilter, setConvEntityFilter] = createSignal<string>('all');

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
        const next: Record<string, ProjectFileEntry[]> = {};
        for (const [k, v] of pairs) next[k] = [...v];
        setExpandedDirs(next);
      });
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

  async function handleCreate(kind: 'md' | 'thesis' | 'csv' | 'folder') {
    setCreateMenuOpen(false);
    const defaultLabel =
      kind === 'folder'
        ? 'New-Folder'
        : kind === 'csv'
          ? 'tracker.csv'
          : kind === 'thesis'
            ? 'ticker-thesis.md'
            : 'note.md';
    const name = window.prompt(t('desktop.projects.newFile'), defaultLabel)?.trim();
    if (!name) return;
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
        name,
        kind,
      });
      props.onFilesMutated();
      rootDir.refresh();
      props.onSelectEntry({ kind: res.kind, relPath: res.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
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

  async function handleRename(entry: ProjectFileEntry) {
    setOpenMenuRelPath(undefined);
    const nextName = window.prompt(t('desktop.projects.renameFile'), entry.name)?.trim();
    if (!nextName || nextName === entry.name) return;
    try {
      const res = await invoke<{ newRelPath: string }>('projects.files.rename', {
        projectId: props.project.id,
        relPath: entry.relPath,
        newName: nextName,
      });
      props.onFilesMutated();
      rootDir.refresh();
      if (props.selection?.relPath === entry.relPath) {
        props.onSelectEntry({ kind: entry.kind, relPath: res.newRelPath });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleTrash(entry: ProjectFileEntry) {
    setOpenMenuRelPath(undefined);
    if (!window.confirm(`${t('desktop.projects.trashFile')}: ${entry.name}?`)) return;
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
          return (
            <>
              <div
                class={['project-tree-row', { 'is-selected': isSelected() }]}
                style={{ 'padding-left': `${8 + depth * 14}px` }}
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
                <Show when={props.canWrite}>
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
                </Show>
                <Show when={openMenuRelPath() === entry.relPath}>
                  <div class="project-anchored-popover is-right" onClick={(e) => e.stopPropagation()}>
                    <Show when={entry.kind === 'file'}>
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => void handleTogglePin(entry.relPath)}
                      >
                        <Icon name="pin" size="sm" />
                        <span>{t(entry.pinned ? 'desktop.projects.unpinFile' : 'desktop.projects.pinFile')}</span>
                      </button>
                    </Show>
                    <button type="button" class="project-popover-item" onClick={() => void handleRename(entry)}>
                      <Icon name="edit" size="sm" />
                      <span>{t('desktop.projects.renameFile')}</span>
                    </button>
                    <button type="button" class="project-popover-item" onClick={() => void handleTrash(entry)}>
                      <Icon name="trash" size="sm" />
                      <span>{t('desktop.projects.trashFile')}</span>
                    </button>
                  </div>
                </Show>
              </div>
              <Show when={isExpanded()}>{renderTreeRows(expandedDirs()[entry.relPath] ?? [], depth + 1)}</Show>
            </>
          );
        }}
      </For>
    );
  }

  return (
    <aside class="project-rail" aria-label={t('desktop.projects.railFiles')}>
      <div class="project-rail-switch" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={props.railTab === 'files' ? 'true' : 'false'}
          class={['project-rail-tab', { 'is-active': props.railTab === 'files' }]}
          onClick={() => props.onRailTabChange('files')}
        >
          <Icon name="folder" size="xs" />
          <span>{t('desktop.projects.railFiles')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={props.railTab === 'conversations' ? 'true' : 'false'}
          class={['project-rail-tab', { 'is-active': props.railTab === 'conversations' }]}
          onClick={() => props.onRailTabChange('conversations')}
        >
          <Icon name="chat" size="xs" />
          <span>{t('desktop.projects.railConversations')}</span>
        </button>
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
                  <button type="button" class="project-popover-item" onClick={() => void handleCreate('md')}>
                    <Icon name="file" size="sm" />
                    <span>{t('desktop.projects.newMarkdown')}</span>
                  </button>
                  <button type="button" class="project-popover-item" onClick={() => void handleCreate('thesis')}>
                    <Icon name="sparkles" size="sm" />
                    <span>{t('desktop.projects.newThesis')}</span>
                  </button>
                  <button type="button" class="project-popover-item" onClick={() => void handleCreate('csv')}>
                    <Icon name="fileSheet" size="sm" />
                    <span>{t('desktop.projects.newCsv')}</span>
                  </button>
                  <button type="button" class="project-popover-item" onClick={() => void handleCreate('folder')}>
                    <Icon name="folder" size="sm" />
                    <span>{t('desktop.projects.newFolder')}</span>
                  </button>
                </div>
              </Show>
            </Show>
          </div>
        </div>

        <div class="project-rail-scroll">
          <Show when={(rootDir.data()?.pinnedEntries?.length ?? 0) > 0}>
            <div class="project-rail-section-label">{t('desktop.projects.pinnedFiles')}</div>
            <For each={rootDir.data()?.pinnedEntries ?? []}>
              {(entry) => (
                <div
                  class={['project-tree-row', { 'is-selected': props.selection?.relPath === entry.relPath }]}
                  onClick={() => props.onSelectEntry({ kind: 'file', relPath: entry.relPath })}
                >
                  <Icon name="pin" size="xs" />
                  <span class="project-tree-name">{entry.name}</span>
                </div>
              )}
            </For>
          </Show>

          <Show
            when={(rootDir.data()?.entries?.length ?? 0) > 0}
            fallback={<p class="sidebar-empty">{t('desktop.projects.emptyFolder')}</p>}
          >
            {renderTreeRows(rootDir.data()?.entries ?? [], 0)}
          </Show>
        </div>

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
                    <div class="project-change-item">
                      <span>{cs.files?.[0]?.path ?? cs.id}</span>
                      <span>{cs.files?.length ?? 0}</span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </aside>
  );
}
