import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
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
  refreshTick: number;
  onOpenSearchWithTag: (tagQuery: string) => void;
  onOpenFileAtLine: (relPath: string, lineNumber: number) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [subTab, setSubTab] = createSignal<'tasks' | 'tags'>('tasks');
  const [taskStatus, setTaskStatus] = createSignal<'open' | 'done' | 'all'>('open');
  const [togglingKey, setTogglingKey] = createSignal<string>();
  const [optimisticChecked, setOptimisticChecked] = createSignal<Record<string, boolean>>({});
  const [collapsedTags, setCollapsedTags] = createSignal<Record<string, boolean>>({});

  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));

  const propsSummaryQuery = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => ({ projectId: props.projectId, _tick: props.refreshTick }),
    true,
  );

  const tasksQuery = createHostQuery<ProjectTasksListResult>(
    'projects.tasks.list',
    () =>
      supportsV10()
        ? { projectId: props.projectId, status: taskStatus(), limit: 150, _tick: props.refreshTick }
        : undefined,
    true,
  );

  // Clear stale optimistic checkbox overrides whenever project switches or authoritative list refreshes.
  createEffect(
    () => ({ projectId: props.projectId, items: tasksQuery.data()?.items }),
    () => {
      setOptimisticChecked({});
    },
  );

  const tagTree = createMemo(() => buildNestedTagTree(propsSummaryQuery.data()?.tags ?? []));
  const todayIso = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  };

  async function handleToggleTask(relPath: string, lineNumber: number, checked: boolean) {
    if (!props.canWrite || togglingKey()) return;
    const key = `${props.projectId}:${relPath}:${lineNumber}`;
    setTogglingKey(key);
    setOptimisticChecked((prev) => ({ ...prev, [key]: !checked }));
    try {
      await invoke('projects.tasks.toggle', {
        projectId: props.projectId,
        relPath,
        lineNumber,
        expectedChecked: checked,
      });
      tasksQuery.refresh();
      props.onMutated();
    } catch (err) {
      setOptimisticChecked((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      toast.error(err instanceof Error ? err.message : String(err));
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
            <Show when={(propsSummaryQuery.data()?.tags.length ?? 0) > 0}>
              {' '}
              ({propsSummaryQuery.data()?.tags.length})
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
            when={(tasksQuery.data()?.items.length ?? 0) > 0}
            fallback={<p class="sidebar-empty">{t('desktop.projects.noTasksYet')}</p>}
          >
            <For each={tasksQuery.data()?.items ?? []}>
              {(task) => {
                const key = `${props.projectId}:${task.relPath}:${task.lineNumber}`;
                const isChecked = () => optimisticChecked()[key] ?? task.checked;
                const overdue = () => !isChecked() && Boolean(task.dueDate && task.dueDate < todayIso());
                return (
                  <div class={['project-task-row', { 'is-checked': isChecked(), 'is-overdue': overdue() }]}>
                    <input
                      type="checkbox"
                      checked={isChecked()}
                      disabled={!props.canWrite || togglingKey() === key}
                      onChange={() => void handleToggleTask(task.relPath, task.lineNumber, isChecked())}
                    />
                    <button
                      type="button"
                      class="project-task-body"
                      onClick={() => props.onOpenFileAtLine(task.relPath, task.lineNumber)}
                    >
                      <span class="project-task-text">{task.text}</span>
                      <span class="project-task-meta">
                        <span>{task.fileTitle}</span>
                        <Show when={task.dueDate}>
                          <span>·</span>
                          <span class={overdue() ? 'is-overdue-date' : ''}>{task.dueDate}</span>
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
