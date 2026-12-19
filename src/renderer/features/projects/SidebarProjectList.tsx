import { For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ProjectListItem } from './live-types';
import './projects.css';

export function SidebarProjectList(props: {
  projects: readonly ProjectListItem[];
  selectedProject?: string;
  pinnedKeys?: ReadonlySet<string>;
  onTogglePin?: (projectId: string) => void;
  onNavigate: () => void;
}) {
  const { t } = usePreferences();

  const pinned = () => props.projects.filter((p) => props.pinnedKeys?.has(`project:${p.id}`));
  const regular = () => props.projects.filter((p) => !props.pinnedKeys?.has(`project:${p.id}`));

  const renderRow = (item: ProjectListItem, isPinned: boolean) => (
    <a
      class={['sidebar-project-row', { 'is-selected': props.selectedProject === item.id }]}
      href={href(`projects/${item.id}`)}
      aria-current={props.selectedProject === item.id ? 'page' : undefined}
      onClick={props.onNavigate}
    >
      <span class="sidebar-project-badge">
        <Icon name="folder" size="md" />
      </span>
      <span class="sidebar-project-meta">
        <span class="sidebar-project-name">{item.name}</span>
        <Show when={(item.folderLabel && item.folderLabel !== item.name) || (item.pendingConsentCount ?? 0) > 0}>
          <span class="sidebar-project-sub">
            <Show when={item.folderLabel && item.folderLabel !== item.name}>{item.folderLabel}</Show>
            <Show when={item.folderLabel && item.folderLabel !== item.name && (item.pendingConsentCount ?? 0) > 0}>
              {' · '}
            </Show>
            <Show when={(item.pendingConsentCount ?? 0) > 0}>
              {t('desktop.projects.pendingApprovalCount', { count: item.pendingConsentCount ?? 0 })}
            </Show>
          </span>
        </Show>
      </span>
      <Show when={props.onTogglePin}>
        <button
          type="button"
          class="project-tree-more"
          title={t(isPinned ? 'desktop.projects.unpinFile' : 'desktop.projects.pinFile')}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            props.onTogglePin?.(item.id);
          }}
        >
          <Icon name="pin" size="xs" filled={isPinned} />
        </button>
      </Show>
    </a>
  );

  return (
    <Show when={props.projects.length > 0} fallback={<p class="sidebar-empty">{t('desktop.base.noProjects')}</p>}>
      <Show when={pinned().length > 0}>
        <div class="project-rail-section-label">{t('desktop.projects.pinnedFiles')}</div>
        <For each={pinned()}>{(item) => renderRow(item, true)}</For>
      </Show>
      <For each={regular()}>{(item) => renderRow(item, false)}</For>
    </Show>
  );
}
