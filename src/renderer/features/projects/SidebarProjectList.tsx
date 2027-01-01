import { createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { go, href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectListItem } from './live-types';
import { ProjectIdentityBadge, type ProjectLeadBotBadgeInfo } from './ProjectIdentityBadge';
import './projects.css';
import './projects-motion.css';
import './projects-studio.css';

export function SidebarProjectList(props: {
  projects: readonly ProjectListItem[];
  archivedProjects?: readonly ProjectListItem[];
  bots?: readonly ProjectLeadBotBadgeInfo[];
  selectedProject?: string;
  pinnedKeys?: ReadonlySet<string>;
  onTogglePin?: (projectId: string) => void;
  onNavigate: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [poppedId, setPoppedId] = createSignal<string>();
  const [archivedOpen, setArchivedOpen] = createSignal(false);
  const [restoringId, setRestoringId] = createSignal<string>();
  const [menuTarget, setMenuTarget] = createSignal<{
    item: ProjectListItem;
    isPinned: boolean;
    anchorEl?: HTMLElement;
    anchorPoint?: AnchorPoint;
  }>();

  const pinned = () => props.projects.filter((p) => props.pinnedKeys?.has(`project:${p.id}`));
  const regular = () => props.projects.filter((p) => !props.pinnedKeys?.has(`project:${p.id}`));
  const archived = () => props.archivedProjects ?? [];
  const findLeadBot = (leadBotId: string) => props.bots?.find((b) => b.id === leadBotId);
  const canManageProject = (item: ProjectListItem) => {
    const mode = item.remoteGrantMode;
    if (remote.isRemote()) {
      const acl = remote.activeHost()?.effectiveAcl;
      if (acl?.isOwner) return true;
      const eff = acl?.projectModes?.[item.id] ?? mode;
      return eff === 'manage';
    }
    return true;
  };

  async function restoreProject(item: ProjectListItem) {
    if (restoringId()) return;
    setMenuTarget(undefined);
    setRestoringId(item.id);
    try {
      await invoke('projects.archive', { projectId: item.id, archived: false });
      refreshHostViews();
      toast.success(t('desktop.projects.projectRestoredToast', { name: item.name }));
      props.onNavigate();
      go(`projects/${encodeURIComponent(item.id)}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringId(undefined);
    }
  }

  async function archiveFromMenu(item: ProjectListItem) {
    setMenuTarget(undefined);
    try {
      await invoke('projects.archive', { projectId: item.id, archived: true });
      refreshHostViews();
      toast.info(t('desktop.projects.archiveProject'), {
        duration: 5000,
        action: {
          label: t('common.action.undo'),
          accent: true,
          onClick: () => {
            void invoke('projects.archive', { projectId: item.id, archived: false }).then(() => refreshHostViews());
          },
        },
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const renderRow = (item: ProjectListItem, isPinned: boolean) => {
    const menuOpen = () => menuTarget()?.item.id === item.id;
    return (
      <a
        class={[
          'sidebar-project-row',
          { 'is-selected': props.selectedProject === item.id, 'is-menu-open': menuOpen() },
        ]}
        href={href(`projects/${item.id}`)}
        aria-current={props.selectedProject === item.id ? 'page' : undefined}
        onClick={props.onNavigate}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuTarget({ item, isPinned, anchorPoint: { x: e.clientX, y: e.clientY } });
        }}
      >
        <ProjectIdentityBadge
          projectId={item.id}
          icon={item.icon}
          color={item.color}
          templateId={item.templateId}
          leadBot={findLeadBot(item.leadBotId)}
          showLeadAvatar
          status={(item.pendingConsentCount ?? 0) > 0 ? 'pending' : 'idle'}
          size="md"
        />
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
        <Show when={isPinned}>
          <span class="project-tree-tag" aria-hidden="true" style={{ padding: '0 2px', background: 'transparent' }}>
            <Icon name="pin" size="xs" filled />
          </span>
        </Show>
        <button
          type="button"
          class={['project-tree-more', { 'project-pin-pop': poppedId() === item.id }]}
          aria-label={t('desktop.projects.entryActions', { name: item.name })}
          aria-haspopup="menu"
          aria-expanded={menuOpen() ? 'true' : 'false'}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const anchorEl = e.currentTarget;
            setMenuTarget((cur) => (cur?.item.id === item.id ? undefined : { item, isPinned, anchorEl }));
          }}
        >
          <Icon name="more" size="xs" />
        </button>
      </a>
    );
  };

  return (
    <>
      <Show when={props.projects.length > 0} fallback={<p class="sidebar-empty">{t('desktop.base.noProjects')}</p>}>
        <Show when={pinned().length > 0}>
          <div class="project-rail-section-label">{t('desktop.projects.pinnedProjectsSection')}</div>
          <For each={pinned()}>{(item) => renderRow(item, true)}</For>
          <Show when={regular().length > 0}>
            <div class="project-rail-section-label">{t('desktop.projects.allProjectsSection')}</div>
          </Show>
        </Show>
        <For each={regular()}>{(item) => renderRow(item, false)}</For>
      </Show>

      <Show when={archived().length > 0}>
        <div class="sidebar-archived-projects" data-testid="sidebar-archived-projects-section">
          <button
            type="button"
            class="sidebar-archived-projects-toggle"
            aria-expanded={archivedOpen() ? 'true' : 'false'}
            onClick={() => setArchivedOpen((v) => !v)}
          >
            <Icon name={archivedOpen() ? 'down' : 'next'} size="xs" />
            <span>{t('desktop.projects.archivedProjectsSection')}</span>
            <span class="sidebar-folder-count">{archived().length}</span>
          </button>
          <Show when={archivedOpen()}>
            <div class="sidebar-archived-projects-list">
              <For each={archived()}>
                {(item) => (
                  <div
                    class={['sidebar-project-row', 'is-archived', { 'is-selected': props.selectedProject === item.id }]}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenuTarget({ item, isPinned: false, anchorPoint: { x: e.clientX, y: e.clientY } });
                    }}
                  >
                    <a
                      class="sidebar-archived-project-link"
                      href={href(`projects/${item.id}`)}
                      onClick={props.onNavigate}
                    >
                      <ProjectIdentityBadge
                        projectId={item.id}
                        icon={item.icon}
                        color={item.color}
                        templateId={item.templateId}
                        size="sm"
                      />
                      <span class="sidebar-project-meta">
                        <span class="sidebar-project-name">{item.name}</span>
                        <Show when={item.folderLabel && item.folderLabel !== item.name}>
                          <span class="sidebar-project-sub">{item.folderLabel}</span>
                        </Show>
                      </span>
                    </a>
                    <Show when={canManageProject(item)}>
                      <button
                        type="button"
                        class="sidebar-archived-restore-btn"
                        disabled={restoringId() === item.id}
                        onClick={() => void restoreProject(item)}
                      >
                        {t('desktop.projects.restoreProjectShort')}
                      </button>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      <AnchoredMenuPortal
        open={Boolean(menuTarget())}
        anchorEl={menuTarget()?.anchorEl}
        anchorPoint={menuTarget()?.anchorPoint}
        align="end"
        minWidth={188}
        class="project-portal-menu"
        onClose={() => setMenuTarget(undefined)}
      >
        <Show when={menuTarget()}>
          {(target) => (
            <>
              <Show when={!target().item.archived && props.onTogglePin}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    const id = target().item.id;
                    setMenuTarget(undefined);
                    setPoppedId(id);
                    setTimeout(() => setPoppedId((cur) => (cur === id ? undefined : cur)), 340);
                    props.onTogglePin?.(id);
                  }}
                >
                  <Icon name="pin" size="sm" filled={target().isPinned} />
                  <span>{t(target().isPinned ? 'desktop.projects.unpinProject' : 'desktop.projects.pinProject')}</span>
                </button>
              </Show>
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  const id = target().item.id;
                  setMenuTarget(undefined);
                  props.onNavigate();
                  go(`projects/${id}?settings=1`);
                }}
              >
                <Icon name="sliders" size="sm" />
                <span>{t('desktop.projects.settingsTitle')}</span>
              </button>
              <Show when={!remote.isRemote()}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    const id = target().item.id;
                    setMenuTarget(undefined);
                    void invoke('projects.files.revealInFinder', { projectId: id, relPath: '' }).catch((err) =>
                      toast.error(String(err)),
                    );
                  }}
                >
                  <Icon name="folder" size="sm" />
                  <span>{t('desktop.projects.revealInFinder')}</span>
                </button>
              </Show>
              <Show when={canManageProject(target().item)}>
                <div class="project-popover-divider" />
                <Show
                  when={target().item.archived}
                  fallback={
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => void archiveFromMenu(target().item)}
                    >
                      <Icon name="inbox" size="sm" />
                      <span>{t('desktop.projects.archiveProject')}</span>
                    </button>
                  }
                >
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => void restoreProject(target().item)}
                  >
                    <Icon name="refresh" size="sm" />
                    <span>{t('desktop.projects.unarchiveProject')}</span>
                  </button>
                </Show>
              </Show>
            </>
          )}
        </Show>
      </AnchoredMenuPortal>
    </>
  );
}
