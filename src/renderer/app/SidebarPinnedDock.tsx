import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { Avatar } from '../features/bots/Avatar';
import { FlowAvatar } from '../features/flows/FlowAvatar';
import { GroupAvatar } from '../features/groups/GroupAvatar';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { href } from './navigation';
import { formatCompactListTime, resolveBotRowSubtitle, resolveFlowRowSubtitle } from './sidebar-presentation';
import type { SidebarEntityRow, SidebarMenuTarget, UnifiedRosterItem } from './sidebar-types';
import type { DropPlacement } from './sidebar-reorder';

export interface SidebarPinnedDockDragHandlers {
  draggingItem: () => { kind: 'bot' | 'group'; id: string } | undefined;
  draggingFlowId: () => string | undefined;
  dropIndicator: () => { key: string; placement: DropPlacement } | undefined;
  setDraggingItem: (item: { kind: 'bot' | 'group'; id: string }) => void;
  setDraggingFlowId: (id: string) => void;
  onRosterDragOver: (
    e: DragEvent & { currentTarget: HTMLElement },
    item: UnifiedRosterItem,
    inAttention: boolean,
    isTile?: boolean,
  ) => void;
  onRosterDrop: (
    e: DragEvent & { currentTarget: HTMLElement },
    item: UnifiedRosterItem,
    inAttention: boolean,
    isTile?: boolean,
  ) => void;
  onFlowDragOver: (
    e: DragEvent & { currentTarget: HTMLElement },
    flowId: string,
    waiting: boolean,
    isTile?: boolean,
  ) => void;
  onFlowDrop: (
    e: DragEvent & { currentTarget: HTMLElement },
    flowId: string,
    waiting: boolean,
    isTile?: boolean,
  ) => void;
  onRowDragLeave: (e: DragEvent & { currentTarget: HTMLElement }, key: string) => void;
  clearDrag: () => void;
}

type PinnedPreviewData = {
  key: string;
  name: string;
  time: string;
  subtitle: string;
};

/**
 * Responsive 48px-avatar companion dock grid for pinned BOTs, Group Chats, and Flows.
 * Preserves full drag-to-reorder compatibility, unified entity menus, unread badges,
 * and a non-shifting floating hover preview bar.
 */
export function SidebarPinnedDock(props: {
  mode: 'roster' | 'flows';
  rosterItems?: readonly UnifiedRosterItem[];
  flows?: readonly SidebarEntityRow[];
  selectedBot?: string;
  selectedGroupChat?: string;
  selectedFlow?: string;
  activeToolByEntity?: ReadonlyMap<string, string>;
  entityState: (kind: 'bot' | 'group' | 'flow', id: string) => AvatarLiveState;
  canReorderPins: boolean;
  canOpenMenu: boolean;
  isMenuOpen: (kind: 'bot' | 'group' | 'flow', id: string) => boolean;
  hasAnyMenuOpen: boolean;
  drag: SidebarPinnedDockDragHandlers;
  onOpenMenu: (event: MouseEvent, item: SidebarMenuTarget) => void;
  onNavigate: () => void;
}) {
  const { t, language } = usePreferences();
  const [hoveredPreview, setHoveredPreview] = createSignal<PinnedPreviewData>();

  const isDragging = createMemo(() => Boolean(props.drag.draggingItem() || props.drag.draggingFlowId()));
  const visiblePreview = createMemo(() => {
    if (isDragging() || props.hasAnyMenuOpen) return undefined;
    const preview = hoveredPreview();
    if (!preview) return undefined;
    if (!preview.subtitle && !preview.time) return undefined;
    return preview;
  });

  function showPreview(data: PinnedPreviewData) {
    setHoveredPreview(data);
  }

  function clearPreview(key: string) {
    setHoveredPreview((current) => (current?.key === key ? undefined : current));
  }

  function formatUnreadBadge(count: number): string {
    return count > 99 ? '99+' : String(count);
  }

  return (
    <section class="sidebar-pinned-dock" aria-label={t('desktop.nav.pinned')}>
      <div class="sidebar-group-label sidebar-pinned-header">
        <span class="sidebar-pinned-header-icon" aria-hidden="true">
          <Icon name="pin" size="xs" />
        </span>
        <span>{t('desktop.nav.pinned')}</span>
      </div>

      <div class="sidebar-pinned-grid" onPointerLeave={() => setHoveredPreview(undefined)}>
        <Show
          when={props.mode === 'roster'}
          fallback={
            <For each={props.flows ?? []} keyed={(flow) => flow.id}>
              {(flow) => {
                const key = () => `flow:${flow().id}`;
                const selected = () => props.selectedFlow === flow().id;
                const state = () => props.entityState('flow', flow().id);
                const menuOpen = () => props.isMenuOpen('flow', flow().id);
                const time = () => formatCompactListTime(flow().latestRunAt ?? flow().updatedAt, language(), t);
                const subtitle = () =>
                  resolveFlowRowSubtitle({
                    state: state(),
                    paused: flow().paused,
                    latestRunStatus: flow().latestRunStatus,
                    latestRunAt: flow().latestRunAt,
                    activeStepProgress: flow().activeStepProgress,
                    fallbackTitle: flow().title,
                    language: language(),
                    t,
                  });
                const isDraggingSelf = () => props.drag.draggingFlowId() === flow().id;
                const dropBefore = () =>
                  props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'before';
                const dropAfter = () =>
                  props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'after';

                return (
                  <div
                    class={[
                      'sidebar-row-wrap',
                      'sidebar-pinned-tile',
                      {
                        'is-selected': selected(),
                        'is-dragging': isDraggingSelf(),
                        'is-drop-before': dropBefore(),
                        'is-drop-after': dropAfter(),
                        'is-menu-open': menuOpen(),
                      },
                    ]}
                    draggable={props.canReorderPins ? 'true' : 'false'}
                    onPointerEnter={() =>
                      showPreview({ key: key(), name: flow().name, time: time(), subtitle: subtitle() })
                    }
                    onPointerLeave={() => clearPreview(key())}
                    onDragStart={(e) => {
                      if (!props.canReorderPins) return;
                      setHoveredPreview(undefined);
                      props.drag.setDraggingFlowId(flow().id);
                      e.dataTransfer?.setData('text/plain', `flow:${flow().id}`);
                    }}
                    onDragOver={(e) => props.drag.onFlowDragOver(e, flow().id, false, true)}
                    onDragLeave={(e) => props.drag.onRowDragLeave(e, key())}
                    onDrop={(e) => props.drag.onFlowDrop(e, flow().id, false, true)}
                    onDragEnd={props.drag.clearDrag}
                    onContextMenu={(e) => {
                      if (props.canOpenMenu) {
                        const current = flow();
                        props.onOpenMenu(e, { kind: 'flow', id: current.id, groupId: current.groupId });
                      }
                    }}
                  >
                    <a
                      class="sidebar-pinned-link"
                      href={href(`flows/${flow().id}`)}
                      aria-current={selected() ? 'page' : undefined}
                      title={flow().name}
                      onFocus={() => showPreview({ key: key(), name: flow().name, time: time(), subtitle: subtitle() })}
                      onBlur={() => clearPreview(key())}
                      onClick={props.onNavigate}
                    >
                      <span class="sidebar-pinned-avatar-wrap">
                        <FlowAvatar flow={flow()} size="lg" state={state()} />
                      </span>
                      <span class="sidebar-pinned-name">{flow().name}</span>
                    </a>

                    <Show when={props.canOpenMenu}>
                      <button
                        type="button"
                        class="sidebar-pinned-menu-btn"
                        aria-label={t('common.action.moreActions')}
                        title={t('desktop.nav.organize')}
                        aria-expanded={menuOpen() ? 'true' : 'false'}
                        onClick={(e) => {
                          const current = flow();
                          props.onOpenMenu(e, { kind: 'flow', id: current.id, groupId: current.groupId });
                        }}
                      >
                        <Icon name="more" size="xs" />
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          }
        >
          <For each={props.rosterItems ?? []} keyed={(item) => `${item.kind}:${item.id}`}>
            {(item) => {
              const key = () => `${item().kind}:${item().id}`;
              const selected = () => {
                const current = item();
                return current.kind === 'bot'
                  ? props.selectedBot === current.id
                  : props.selectedGroupChat === current.id;
              };
              const state = () => props.entityState(item().kind, item().id);
              const menuOpen = () => props.isMenuOpen(item().kind, item().id);
              const unread = () => (selected() ? 0 : item().unreadCount);
              const time = () => {
                const current = item();
                const s = state();
                if (s === 'working' || s === 'thinking') return '';
                const ts = current.kind === 'bot' ? current.bot.lastActivityAt : current.updatedAt;
                return formatCompactListTime(ts, language(), t);
              };
              const subtitle = () => {
                const current = item();
                const activeToolLabel = props.activeToolByEntity?.get(key());
                if (current.kind === 'bot') {
                  return resolveBotRowSubtitle({
                    state: state(),
                    activeToolLabel,
                    lastMessagePreview: current.bot.lastMessagePreview,
                    language: language(),
                    t,
                  });
                }
                return (
                  resolveBotRowSubtitle({
                    state: state(),
                    activeToolLabel,
                    lastMessagePreview: current.groupChat.lastMessagePreview || current.title,
                    language: language(),
                    t,
                  }) || current.title
                );
              };
              const linkHref = () => {
                const current = item();
                return current.kind === 'bot' ? href(`bots/${current.id}`) : href(`groups/${current.id}`);
              };
              const isDraggingSelf = () =>
                props.drag.draggingItem()?.kind === item().kind && props.drag.draggingItem()?.id === item().id;
              const dropBefore = () =>
                props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'before';
              const dropAfter = () =>
                props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'after';

              return (
                <div
                  class={[
                    'sidebar-row-wrap',
                    'sidebar-pinned-tile',
                    {
                      'is-selected': selected(),
                      'is-dragging': isDraggingSelf(),
                      'is-drop-before': dropBefore(),
                      'is-drop-after': dropAfter(),
                      'is-menu-open': menuOpen(),
                    },
                  ]}
                  draggable={props.canReorderPins ? 'true' : 'false'}
                  onPointerEnter={() =>
                    showPreview({ key: key(), name: item().name, time: time(), subtitle: subtitle() })
                  }
                  onPointerLeave={() => clearPreview(key())}
                  onDragStart={(e) => {
                    if (!props.canReorderPins) return;
                    setHoveredPreview(undefined);
                    const current = item();
                    props.drag.setDraggingItem({ kind: current.kind, id: current.id });
                    e.dataTransfer?.setData('text/plain', `${current.kind}:${current.id}`);
                  }}
                  onDragOver={(e) => props.drag.onRosterDragOver(e, item(), false, true)}
                  onDragLeave={(e) => props.drag.onRowDragLeave(e, key())}
                  onDrop={(e) => props.drag.onRosterDrop(e, item(), false, true)}
                  onDragEnd={props.drag.clearDrag}
                  onContextMenu={(e) => {
                    if (props.canOpenMenu) {
                      const current = item();
                      props.onOpenMenu(e, { kind: current.kind, id: current.id, groupId: current.groupId });
                    }
                  }}
                >
                  <a
                    class="sidebar-pinned-link"
                    href={linkHref()}
                    aria-current={selected() ? 'page' : undefined}
                    title={item().name}
                    onFocus={() => showPreview({ key: key(), name: item().name, time: time(), subtitle: subtitle() })}
                    onBlur={() => clearPreview(key())}
                    onClick={props.onNavigate}
                  >
                    <span class="sidebar-pinned-avatar-wrap">
                      <Show
                        when={item().kind === 'bot'}
                        fallback={
                          <GroupAvatar
                            members={(item() as Extract<UnifiedRosterItem, { kind: 'group' }>).memberBots}
                            size="large"
                            state={state()}
                          />
                        }
                      >
                        <Avatar
                          bot={(item() as Extract<UnifiedRosterItem, { kind: 'bot' }>).bot}
                          size="lg"
                          state={state()}
                        />
                      </Show>
                      <Show when={unread() > 0}>
                        <span class="sidebar-pinned-unread" aria-hidden="true">
                          {formatUnreadBadge(unread())}
                        </span>
                      </Show>
                    </span>
                    <span class={['sidebar-pinned-name', { 'is-unread': unread() > 0 }]}>{item().name}</span>
                  </a>

                  <Show when={props.canOpenMenu}>
                    <button
                      type="button"
                      class="sidebar-pinned-menu-btn"
                      aria-label={t('common.action.moreActions')}
                      title={t('desktop.nav.organize')}
                      aria-expanded={menuOpen() ? 'true' : 'false'}
                      onClick={(e) => {
                        const current = item();
                        props.onOpenMenu(e, { kind: current.kind, id: current.id, groupId: current.groupId });
                      }}
                    >
                      <Icon name="more" size="xs" />
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
        </Show>
      </div>

      {/* Floating non-shifting hover/focus preview bar */}
      <Show when={visiblePreview()}>
        {(preview) => (
          <div class="sidebar-pinned-preview" role="status" aria-live="polite">
            <span class="sidebar-pinned-preview-meta">
              <strong>{preview().name}</strong>
              <Show when={preview().time}>
                <span class="sidebar-pinned-preview-sep">·</span>
                <span class="sidebar-pinned-preview-time">{preview().time}</span>
              </Show>
            </span>
            <Show when={preview().subtitle}>
              <span class="sidebar-pinned-preview-text">{preview().subtitle}</span>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
