import { AVATAR_PINNED_AMBIENT_LIMIT, type AvatarLiveState } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js';
import { Avatar } from '../features/bots/Avatar';
import { FlowAvatar } from '../features/flows/FlowAvatar';
import { GroupAvatar } from '../features/groups/GroupAvatar';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { href } from './navigation';
import { formatCompactListTime, resolveBotRowSubtitle, resolveFlowRowSubtitle } from './sidebar-presentation';
import type { DropPlacement } from './sidebar-reorder';
import type { SidebarEntityRow, SidebarMenuTarget, UnifiedRosterItem } from './sidebar-types';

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

type PreviewPlacement = {
  top: number;
  placement: 'below' | 'above';
};

const HOVER_PREVIEW_DELAY_MS = 260;

/**
 * Responsive 48px-avatar companion dock grid for pinned BOTs, Group Chats, and Flows.
 * Derives tooltip preview reactively from live entity props, anchors to the triggering tile
 * (flipping above when near the bottom edge), and clears immediately on click, menu open, or drag.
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
  const tooltipId = `sidebar-pinned-tooltip-${createUniqueId()}`;
  let dockEl: HTMLElement | undefined;

  const [previewKey, setPreviewKey] = createSignal<string>();
  const [previewPlacement, setPreviewPlacement] = createSignal<PreviewPlacement>({ top: 0, placement: 'below' });
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelHoverTimer() {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  }

  function clearPreview(expectedKey?: string) {
    cancelHoverTimer();
    if (expectedKey === undefined) {
      setPreviewKey(undefined);
    } else {
      setPreviewKey((current) => (current === expectedKey ? undefined : current));
    }
  }

  function computeAnchor(tileEl: HTMLElement): PreviewPlacement {
    if (!dockEl) return { top: 0, placement: 'below' };
    const dockRect = dockEl.getBoundingClientRect();
    const tileRect = tileEl.getBoundingClientRect();
    const spaceBelow = window.innerHeight - tileRect.bottom;
    const flipAbove = spaceBelow < 96 && tileRect.top - dockRect.top > 56;
    if (flipAbove) {
      return { top: Math.max(0, tileRect.top - dockRect.top - 4), placement: 'above' };
    }
    return { top: Math.max(0, tileRect.bottom - dockRect.top + 4), placement: 'below' };
  }

  function scheduleHoverPreview(key: string, tileEl: HTMLElement) {
    cancelHoverTimer();
    if (props.hasAnyMenuOpen || isDragging()) return;
    if (previewKey() !== undefined) {
      setPreviewPlacement(computeAnchor(tileEl));
      setPreviewKey(key);
      return;
    }
    hoverTimer = setTimeout(() => {
      hoverTimer = undefined;
      if (props.hasAnyMenuOpen || isDragging()) return;
      setPreviewPlacement(computeAnchor(tileEl));
      setPreviewKey(key);
    }, HOVER_PREVIEW_DELAY_MS);
  }

  function showImmediatePreview(key: string, tileEl: HTMLElement) {
    cancelHoverTimer();
    if (props.hasAnyMenuOpen || isDragging()) return;
    setPreviewPlacement(computeAnchor(tileEl));
    setPreviewKey(key);
  }

  const isDragging = createMemo(() => Boolean(props.drag.draggingItem() || props.drag.draggingFlowId()));

  // Clear preview immediately whenever a menu opens, drag starts, or window loses focus.
  createEffect(
    () => props.hasAnyMenuOpen || isDragging(),
    (blocked) => {
      if (blocked) clearPreview();
    },
  );

  createEffect(
    () => true,
    () => {
      if (typeof window === 'undefined') {
        return () => cancelHoverTimer();
      }
      const onWindowBlur = () => clearPreview();
      window.addEventListener('blur', onWindowBlur);
      return () => {
        cancelHoverTimer();
        window.removeEventListener('blur', onWindowBlur);
      };
    },
  );

  // Derive live preview content from current props so updates or unpins stay synchronized.
  const activePreview = createMemo(() => {
    const key = previewKey();
    if (!key || props.hasAnyMenuOpen || isDragging()) return undefined;
    if (props.mode === 'flows') {
      const flow = (props.flows ?? []).find((f) => `flow:${f.id}` === key);
      if (!flow) return undefined;
      const state = props.entityState('flow', flow.id);
      const time = formatCompactListTime(flow.latestRunAt ?? flow.updatedAt, language(), t);
      const subtitle = resolveFlowRowSubtitle({
        state,
        paused: flow.paused,
        latestRunStatus: flow.latestRunStatus,
        latestRunAt: flow.latestRunAt,
        activeStepProgress: flow.activeStepProgress,
        fallbackTitle: flow.title,
        language: language(),
        t,
      });
      if (!subtitle && !time) return undefined;
      return { key, name: flow.name, time, subtitle };
    }
    const item = (props.rosterItems ?? []).find((entry) => `${entry.kind}:${entry.id}` === key);
    if (!item) return undefined;
    const state = props.entityState(item.kind, item.id);
    const activeToolLabel = props.activeToolByEntity?.get(key);
    const time =
      state === 'working' || state === 'thinking'
        ? ''
        : formatCompactListTime(item.kind === 'bot' ? item.bot.lastActivityAt : item.updatedAt, language(), t);
    const subtitle =
      item.kind === 'bot'
        ? resolveBotRowSubtitle({
            state,
            activeToolLabel,
            lastMessagePreview: item.bot.lastMessagePreview,
            language: language(),
            t,
          })
        : resolveBotRowSubtitle({
            state,
            activeToolLabel,
            lastMessagePreview: item.groupChat.lastMessagePreview || item.title,
            language: language(),
            t,
          }) || item.title;
    if (!subtitle && !time) return undefined;
    return { key, name: item.name, time, subtitle };
  });

  const ambientBotIds = createMemo(() => {
    const ids = new Set<string>();
    for (const entry of props.rosterItems ?? []) {
      if (entry.kind !== 'bot' || entry.id === props.selectedBot) continue;
      if (props.entityState('bot', entry.id) !== 'idle') continue;
      ids.add(entry.id);
      if (ids.size >= AVATAR_PINNED_AMBIENT_LIMIT) break;
    }
    return ids;
  });

  const ambientFlowIds = createMemo(() => {
    const ids = new Set<string>();
    for (const entry of props.flows ?? []) {
      if (entry.id === props.selectedFlow) continue;
      if (props.entityState('flow', entry.id) !== 'idle') continue;
      ids.add(entry.id);
      if (ids.size >= AVATAR_PINNED_AMBIENT_LIMIT) break;
    }
    return ids;
  });

  function formatUnreadBadge(count: number): string {
    return count > 99 ? '99+' : String(count);
  }

  return (
    <section ref={dockEl} class="sidebar-pinned-dock" aria-label={t('desktop.nav.pinned')}>
      <div class="sidebar-group-label sidebar-pinned-header">
        <span class="sidebar-pinned-header-icon" aria-hidden="true">
          <Icon name="pin" size="xs" />
        </span>
        <span>{t('desktop.nav.pinned')}</span>
      </div>

      <div class="sidebar-pinned-grid" onPointerLeave={() => clearPreview()}>
        <Show
          when={props.mode === 'roster'}
          fallback={
            <For each={props.flows ?? []} keyed={(flow) => flow.id}>
              {(flow) => {
                const key = () => `flow:${flow().id}`;
                const selected = () => props.selectedFlow === flow().id;
                const state = () => props.entityState('flow', flow().id);
                const menuOpen = () => props.isMenuOpen('flow', flow().id);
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
                    onPointerEnter={(e) => scheduleHoverPreview(key(), e.currentTarget)}
                    onPointerLeave={() => clearPreview(key())}
                    onDragStart={(e) => {
                      if (!props.canReorderPins) return;
                      clearPreview();
                      props.drag.setDraggingFlowId(flow().id);
                      e.dataTransfer?.setData('text/plain', `flow:${flow().id}`);
                    }}
                    onDragOver={(e) => props.drag.onFlowDragOver(e, flow().id, false, true)}
                    onDragLeave={(e) => props.drag.onRowDragLeave(e, key())}
                    onDrop={(e) => props.drag.onFlowDrop(e, flow().id, false, true)}
                    onDragEnd={props.drag.clearDrag}
                    onContextMenu={(e) => {
                      if (props.canOpenMenu) {
                        clearPreview();
                        const current = flow();
                        props.onOpenMenu(e, { kind: 'flow', id: current.id, groupId: current.groupId });
                      }
                    }}
                  >
                    <a
                      class="sidebar-pinned-link"
                      href={href(`flows/${flow().id}`)}
                      aria-current={selected() ? 'page' : undefined}
                      aria-describedby={activePreview()?.key === key() ? tooltipId : undefined}
                      onFocus={(e) => {
                        const tile = e.currentTarget.closest<HTMLElement>('.sidebar-pinned-tile');
                        if (tile && e.currentTarget.matches(':focus-visible')) {
                          showImmediatePreview(key(), tile);
                        }
                      }}
                      onBlur={() => clearPreview(key())}
                      onClick={() => {
                        clearPreview();
                        props.onNavigate();
                      }}
                    >
                      <span class="sidebar-pinned-avatar-wrap">
                        <FlowAvatar
                          flow={flow()}
                          size="lg"
                          state={state()}
                          alive={selected()}
                          ambientBreath={!selected() && ambientFlowIds().has(flow().id)}
                          hoverWake
                        />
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
                          clearPreview();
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
                  onPointerEnter={(e) => scheduleHoverPreview(key(), e.currentTarget)}
                  onPointerLeave={() => clearPreview(key())}
                  onDragStart={(e) => {
                    if (!props.canReorderPins) return;
                    clearPreview();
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
                      clearPreview();
                      const current = item();
                      props.onOpenMenu(e, { kind: current.kind, id: current.id, groupId: current.groupId });
                    }
                  }}
                >
                  <a
                    class="sidebar-pinned-link"
                    href={linkHref()}
                    aria-current={selected() ? 'page' : undefined}
                    aria-describedby={activePreview()?.key === key() ? tooltipId : undefined}
                    onFocus={(e) => {
                      const tile = e.currentTarget.closest<HTMLElement>('.sidebar-pinned-tile');
                      if (tile && e.currentTarget.matches(':focus-visible')) {
                        showImmediatePreview(key(), tile);
                      }
                    }}
                    onBlur={() => clearPreview(key())}
                    onClick={() => {
                      clearPreview();
                      props.onNavigate();
                    }}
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
                          alive={selected()}
                          ambientBreath={!selected() && ambientBotIds().has(item().id)}
                          hoverWake
                        />
                      </Show>
                      <Show when={unread() > 0}>
                        <span class="sidebar-pinned-unread" aria-hidden="true">
                          {formatUnreadBadge(unread())}
                        </span>
                      </Show>
                    </span>
                    <span class={['sidebar-pinned-name', { 'is-unread': unread() > 0 }]}>{item().name}</span>
                    <Show when={unread() > 0}>
                      <span class="sr-only">{t('desktop.nav.collapsedGroupUnread', { count: unread() })}</span>
                    </Show>
                  </a>

                  <Show when={props.canOpenMenu}>
                    <button
                      type="button"
                      class="sidebar-pinned-menu-btn"
                      aria-label={t('common.action.moreActions')}
                      title={t('desktop.nav.organize')}
                      aria-expanded={menuOpen() ? 'true' : 'false'}
                      onClick={(e) => {
                        clearPreview();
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

      {/* Floating non-shifting hover/focus preview tooltip anchored to the triggering tile */}
      <Show when={activePreview()}>
        {(preview) => (
          <div
            id={tooltipId}
            class={['sidebar-pinned-preview', { 'is-above': previewPlacement().placement === 'above' }]}
            style={{ top: `${previewPlacement().top}px` }}
            role="tooltip"
          >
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
