import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { useProjectPartition } from './project-file-query';
import { loadProjectDraft, projectDraftScope } from './editor/projectDraftStore';
import type { ProjectPropertiesSummary, ProjectTasksListResult } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';

interface TagTreeNode {
  segment: string;
  fullPath: string;
  count: number;
  children: TagTreeNode[];
}

function buildNestedTagTree(tags: ReadonlyArray<{ tag: string; count: number }>): TagTreeNode[] {
  const rootMap = new Map<string, TagTreeNode>();

  const ensureNode = (map: Map<string, TagTreeNode>, segment: string, fullPath: string): TagTreeNode => {
    const existing = map.get(segment);
    if (existing) return existing;
    const node: TagTreeNode = { segment, fullPath, count: 0, children: [] };
    map.set(segment, node);
    return node;
  };

  for (const item of tags) {
    const parts = item.tag.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let curMap = rootMap;
    let accPath = '';
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i]!;
      accPath = accPath ? `${accPath}/${seg}` : seg;
      const node = ensureNode(curMap, seg, accPath);
      node.count += item.count;
      if (i < parts.length - 1) {
        const nextMap = new Map(node.children.map((c) => [c.segment, c]));
        curMap = nextMap;
        // Attach back after loop step by keeping reference via helper below
        const nextSeg = parts[i + 1]!;
        if (!node.children.some((c) => c.segment === nextSeg)) {
          const child: TagTreeNode = { segment: nextSeg, fullPath: `${accPath}/${nextSeg}`, count: 0, children: [] };
          node.children.push(child);
          nextMap.set(nextSeg, child);
        }
      }
    }
  }

  const sortTree = (nodes: TagTreeNode[]): TagTreeNode[] => {
    nodes.sort((a, b) => b.count - a.count || a.segment.localeCompare(b.segment));
    for (const n of nodes) sortTree(n.children);
    return nodes;
  };
  return sortTree([...rootMap.values()]);
}

export function ProjectTagTaskRail(props: {
  projectId: string;
  canWrite: boolean;
  dirtyPath?: string;
  dirtyCompanion?: string;
  refreshTick: number;
  onOpenSearchWithTag: (tagQuery: string) => void;
  onOpenFileAtLine: (relPath: string, lineNumber: number) => void;
  onMutated: () => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const [subTab, setSubTab] = createSignal<'tasks' | 'tags'>('tasks');
  const [taskStatus, setTaskStatus] = createSignal<'open' | 'done' | 'all'>('open');
  const [taskQuery, setTaskQuery] = createSignal('');
  const [togglingKey, setTogglingKey] = createSignal<string>();
  const [optimisticChecked, setOptimisticChecked] = createSignal<Record<string, boolean>>({});
  const [collapsedTags, setCollapsedTags] = createSignal<Record<string, boolean>>({});

  const partition = useProjectPartition(() => props.projectId);
  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));

  const propsSummaryQuery = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => ({ projectId: props.projectId, _tick: props.refreshTick }),
    true,
    { partition },
  );

  const tasksQuery = createHostQuery<ProjectTasksListResult>(
    'projects.tasks.list',
    () =>
      supportsV10()
        ? { projectId: props.projectId, status: taskStatus(), limit: 150, _tick: props.refreshTick }
        : undefined,
    true,
    { partition },
  );

  // Clear stale optimistic checkbox overrides whenever project switches or authoritative list refreshes.
  createEffect(
    () => ({ projectId: props.projectId, items: tasksQuery.data()?.items }),
    () => {
      setOptimisticChecked({});
    },
  );

  const tagTree = createMemo(() => buildNestedTagTree(propsSummaryQuery.data()?.tags ?? []));
  const filteredTasks = createMemo(() => {
    const raw = tasksQuery.data()?.items ?? [];
    const q = taskQuery().trim().toLowerCase();
    if (!q) return raw;
    return raw.filter(
      (item) =>
        item.text.toLowerCase().includes(q) ||
        (item.fileTitle ?? '').toLowerCase().includes(q) ||
        item.relPath.toLowerCase().includes(q),
    );
  });
  const todayIso = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  };

  async function handleToggleTask(relPath: string, lineNumber: number, checked: boolean, expectedSha256?: string) {
    if (!props.canWrite || togglingKey() || !expectedSha256) return;
    const projectId = props.projectId;
    const scope = projectDraftScope(remote.activeHost());
    const access = partition();
    const current = () =>
      !disposed &&
      access === partition() &&
      projectId === props.projectId &&
      scope === projectDraftScope(remote.activeHost());
    const key = `${props.projectId}:${relPath}:${lineNumber}`;
    setTogglingKey(key);
    try {
      const pending = await loadProjectDraft(scope, projectId, relPath);
      if (!current() || !props.canWrite) return;
      if (pending || props.dirtyPath === relPath || props.dirtyCompanion === relPath) {
        toast.info(t('desktop.projects.taskDraft'));
        return;
      }
      setOptimisticChecked((prev) => ({ ...prev, [key]: !checked }));
      await invoke('projects.tasks.toggle', {
        projectId: props.projectId,
        relPath,
        lineNumber,
        expectedChecked: checked,
        expectedSha256,
      });
      if (!current()) return;
      tasksQuery.refresh();
      props.onMutated();
    } catch (err) {
      if (!current()) return;
      setOptimisticChecked((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      tasksQuery.refresh();
      toast.error(formatError(err).message);
    } finally {
      setTogglingKey(undefined);
    }
  }

  function renderTagNodes(nodes: readonly TagTreeNode[], depth: number) {
    return (
      <For each={nodes}>
        {(node) => {
          const hasChildren = node.children.length > 0;
          const isCollapsed = () => Boolean(collapsedTags()[node.fullPath]);
          return (
            <>
              <div class="project-tag-tree-row" style={{ 'padding-left': `${8 + depth * 14}px` }}>
                <Show when={hasChildren} fallback={<span class="project-tag-tree-spacer" />}>
                  <button
                    type="button"
                    class="project-tree-more"
                    style={{ opacity: 1, width: '16px', height: '16px' }}
                    onClick={() => setCollapsedTags((prev) => ({ ...prev, [node.fullPath]: !prev[node.fullPath] }))}
                  >
                    <Icon name={isCollapsed() ? 'next' : 'down'} size="xs" />
                  </button>
                </Show>
                <button
                  type="button"
                  class="project-tag-tree-btn"
                  onClick={() => props.onOpenSearchWithTag(`#${node.fullPath}`)}
                >
                  <span class="project-tag-tree-name">#{node.segment}</span>
                  <span class="project-tag-tree-count">{node.count}</span>
                </button>
              </div>
              <Show when={hasChildren && !isCollapsed()}>{renderTagNodes(node.children, depth + 1)}</Show>
            </>
          );
        }}
      </For>
    );
  }

  return (
    <div class="project-tag-task-rail">
      <div class="project-rail-toolbar">
        <div class="project-filter-pills">
          <button
            type="button"
            class={['project-filter-pill', { 'is-active': subTab() === 'tasks' }]}
            onClick={() => setSubTab('tasks')}
          >
            {t('desktop.projects.railTasks')}
            <Show when={(tasksQuery.data()?.totalOpen ?? 0) > 0}> ({tasksQuery.data()?.totalOpen})</Show>
          </button>
          <button
            type="button"
            class={['project-filter-pill', { 'is-active': subTab() === 'tags' }]}
            onClick={() => setSubTab('tags')}
          >
            {t('desktop.projects.railTags')}
            <Show when={(propsSummaryQuery.data()?.tags?.length ?? 0) > 0}>
              {' '}
              ({propsSummaryQuery.data()?.tags?.length})
            </Show>
          </button>
        </div>
      </div>

      <Show
        when={subTab() === 'tasks'}
        fallback={
          <div class="project-rail-scroll">
            <Show when={tagTree().length > 0} fallback={<p class="sidebar-empty">{t('desktop.projects.noTagsYet')}</p>}>
              {renderTagNodes(tagTree(), 0)}
            </Show>
          </div>
        }
      >
        <div class="project-file-search-bar" style={{ margin: '0 10px 8px' }}>
          <Icon name="search" size="xs" />
          <input
            type="search"
            value={taskQuery()}
            placeholder={t('desktop.projects.tasksFilterPlaceholder')}
            onInput={(e) => setTaskQuery(e.currentTarget.value)}
          />
          <Show when={taskQuery().trim().length > 0}>
            <button type="button" class="project-search-clear-btn" onClick={() => setTaskQuery('')}>
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>

        <div class="project-tasks-status-row">
          {(['open', 'done', 'all'] as const).map((st) => (
            <button
              type="button"
              class={['project-filter-pill', { 'is-active': taskStatus() === st }]}
              onClick={() => setTaskStatus(st)}
            >
              {t(
                st === 'open'
                  ? 'desktop.projects.tasksFilterOpen'
                  : st === 'done'
                    ? 'desktop.projects.tasksFilterDone'
                    : 'desktop.projects.filterAll',
              )}
            </button>
          ))}
        </div>

        <div class="project-rail-scroll">
          <Show
            when={filteredTasks().length > 0}
            fallback={
              <div class="sidebar-empty">
                <Show when={supportsV10()} fallback={t('desktop.projects.tasksUnsupported')}>
                  <Show when={!tasksQuery.loading()}>
                    <Show
                      when={!tasksQuery.error()}
                      fallback={
                        <>
                          {t('desktop.projects.tasksReadError')}
                          <button type="button" class="text-link" onClick={() => tasksQuery.refresh()}>
                            {t('common.action.retry')}
                          </button>
                        </>
                      }
                    >
                      {taskQuery().trim()
                        ? t('desktop.projects.searchNoResults')
                        : t(taskStatus() === 'open' ? 'desktop.projects.tasksNoneOpen' : 'desktop.projects.noTasksYet')}
                      <Show when={!taskQuery().trim() && taskStatus() !== 'all'}>
                        <button type="button" class="text-link" onClick={() => setTaskStatus('all')}>
                          {t('desktop.projects.tasksAll')}
                        </button>
                      </Show>
                    </Show>
                  </Show>
                </Show>
              </div>
            }
          >
            <For each={filteredTasks()}>
              {(task) => {
                const key = `${props.projectId}:${task.relPath}:${task.lineNumber}`;
                const isChecked = () => optimisticChecked()[key] ?? task.checked;
                const overdue = () => !isChecked() && Boolean(task.dueDate && task.dueDate < todayIso());
                return (
                  <div class={['project-task-row', { 'is-checked': isChecked(), 'is-overdue': overdue() }]}>
                    <input
                      type="checkbox"
                      checked={isChecked()}
                      disabled={!props.canWrite || Boolean(togglingKey()) || !task.sourceSha256}
                      title={!task.sourceSha256 ? t('desktop.projects.taskSource') : undefined}
                      aria-label={task.text}
                      onChange={(event) => {
                        event.currentTarget.checked = isChecked();
                        void handleToggleTask(task.relPath, task.lineNumber, isChecked(), task.sourceSha256);
                      }}
                    />
                    <button
                      type="button"
                      class="project-task-body"
                      onClick={() => props.onOpenFileAtLine(task.relPath, task.lineNumber)}
                    >
                      <span class="project-task-text">{task.text}</span>
                      <span class="project-task-meta">
                        <span class="project-task-file">{task.fileTitle}</span>
                        <Show when={task.dueDate}>
                          <span>·</span>
                          <span class={['project-task-due', { 'is-overdue-date': overdue() }]}>{task.dueDate}</span>
                        </Show>
                      </span>
                    </button>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>
      </Show>
    </div>
  );
}
