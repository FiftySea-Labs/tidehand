import { createSignal, For, Show } from 'solid-js';
import { createKeyedEffect } from '../ui/reactivity';
import { Portal } from '@solidjs/web';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { invoke, refreshHostViews } from './host';
import { go } from './navigation';
import { useRemoteContext } from './remote-context';
import { canCreateBotSessionForHost, canCreateGroupSessionForHost } from './remote-privilege-gates';
import { toast } from '../ui/toast';
import { useEntityActions, type EntityActionTarget } from './EntityActionsContext';
import { isPointInSafetyTriangle, type Point2D } from './submenu-safety-triangle';

const SUBMENU_OPEN_DELAY_MS = 120;
const SUBMENU_CLOSE_DELAY_MS = 180;
const MENU_EST_WIDTH = 228;
const SUBMENU_EST_WIDTH = 216;
const MENU_EDGE_MARGIN = 10;

export interface EntityActionMenuProps {
  target: EntityActionTarget;
  anchor: { x: number; y: number };
  sourceSessionId?: string;
  hasPendingDecision?: boolean;
  onClose: () => void;
}

/**
 * Single unified desktop entity action menu shared across:
 * 1. Left sidebar right-click context menu
 * 2. Left sidebar hover `···` button
 * 3. Right inspector header `···` button
 *
 * Implements a multi-level `Move to group` submenu with opening/closing delays
 * and a pointer safety triangle so diagonal movement toward submenu items never
 * accidentally dismisses the submenu.
 */
export function EntityActionMenu(props: EntityActionMenuProps) {
  const { t } = usePreferences();
  const actions = useEntityActions();
  const remote = useRemoteContext();
  const [submenuOpen, setSubmenuOpen] = createSignal(false);
  const [submenuPos, setSubmenuPos] = createSignal<{ left: number; top: number; side: 'right' | 'left' }>({
    left: 0,
    top: 0,
    side: 'right',
  });
  let menuRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let submenuRef: HTMLDivElement | undefined;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let departurePoint: Point2D | undefined;

  const clampedPos = () => {
    const maxX = Math.max(MENU_EDGE_MARGIN, window.innerWidth - MENU_EST_WIDTH - MENU_EDGE_MARGIN);
    const maxY = Math.max(MENU_EDGE_MARGIN, window.innerHeight - 320 - MENU_EDGE_MARGIN);
    return {
      left: Math.min(Math.max(MENU_EDGE_MARGIN, props.anchor.x), maxX),
      top: Math.min(Math.max(MENU_EDGE_MARGIN, props.anchor.y), maxY),
    };
  };

  function clearTimers() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function computeSubmenuPosition() {
    const parentRect = menuRef?.getBoundingClientRect();
    const rowRect = triggerRef?.getBoundingClientRect();
    if (!parentRect || !rowRect) return;
    const fitsRight = parentRect.right + SUBMENU_EST_WIDTH + MENU_EDGE_MARGIN <= window.innerWidth;
    const side: 'right' | 'left' = fitsRight ? 'right' : 'left';
    const left = fitsRight ? parentRect.right + 4 : Math.max(MENU_EDGE_MARGIN, parentRect.left - SUBMENU_EST_WIDTH - 4);
    const maxTop = Math.max(MENU_EDGE_MARGIN, window.innerHeight - 240 - MENU_EDGE_MARGIN);
    const top = Math.min(Math.max(MENU_EDGE_MARGIN, rowRect.top - 6), maxTop);
    setSubmenuPos({ left, top, side });
  }

  function scheduleSubmenuOpen() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (submenuOpen()) return;
    if (openTimer) clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      openTimer = undefined;
      computeSubmenuPosition();
      setSubmenuOpen(true);
    }, SUBMENU_OPEN_DELAY_MS);
  }

  function openSubmenuNow() {
    clearTimers();
    computeSubmenuPosition();
    setSubmenuOpen(true);
  }

  function scheduleSubmenuClose() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    if (!submenuOpen()) return;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      departurePoint = undefined;
      setSubmenuOpen(false);
    }, SUBMENU_CLOSE_DELAY_MS);
  }

  function handleParentPointerMove(event: PointerEvent) {
    if (!submenuOpen() || !departurePoint || !submenuRef) return;
    const subRect = submenuRef.getBoundingClientRect();
    const edgeX = submenuPos().side === 'right' ? subRect.left : subRect.right;
    const insideTriangle = isPointInSafetyTriangle(
      { x: event.clientX, y: event.clientY },
      departurePoint,
      { x: edgeX, y: subRect.top },
      { x: edgeX, y: subRect.bottom },
    );
    if (insideTriangle) {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = undefined;
      }
    } else {
      scheduleSubmenuClose();
    }
  }

  function handleTriggerPointerLeave(event: PointerEvent) {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    if (!submenuOpen()) return;
    departurePoint = { x: event.clientX, y: event.clientY };
    scheduleSubmenuClose();
  }

  function handleSiblingPointerEnter(event: PointerEvent) {
    if (!submenuOpen()) return;
    if (departurePoint && submenuRef) {
      const subRect = submenuRef.getBoundingClientRect();
      const edgeX = submenuPos().side === 'right' ? subRect.left : subRect.right;
      if (
        isPointInSafetyTriangle(
          { x: event.clientX, y: event.clientY },
          departurePoint,
          { x: edgeX, y: subRect.top },
          { x: edgeX, y: subRect.bottom },
        )
      ) {
        return;
      }
    }
    scheduleSubmenuClose();
  }

  createKeyedEffect(
    () => props.target.id,
    () => {
      clearTimers();
      setSubmenuOpen(false);
      const onPointerDown = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (target && (menuRef?.contains(target) || submenuRef?.contains(target))) return;
        props.onClose();
      };
      const focusStep = (container: HTMLDivElement | undefined, delta: 1 | -1) => {
        if (!container) return;
        const items = Array.from(
          container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
        );
        if (items.length === 0) return;
        const active = document.activeElement as HTMLButtonElement | null;
        const idx = active ? items.indexOf(active) : -1;
        const nextIdx = idx === -1 ? (delta > 0 ? 0 : items.length - 1) : (idx + delta + items.length) % items.length;
        items[nextIdx]?.focus();
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          if (submenuOpen()) {
            e.preventDefault();
            setSubmenuOpen(false);
            triggerRef?.focus();
          } else {
            e.preventDefault();
            props.onClose();
          }
        } else if (e.key === 'ArrowLeft' && submenuOpen()) {
          e.preventDefault();
          setSubmenuOpen(false);
          triggerRef?.focus();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const inSubmenu = Boolean(submenuOpen() && submenuRef?.contains(document.activeElement));
          focusStep(inSubmenu ? submenuRef : menuRef, e.key === 'ArrowDown' ? 1 : -1);
        }
      };
      const onScrollOrResize = () => props.onClose();
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onScrollOrResize);
      return () => {
        clearTimers();
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('resize', onScrollOrResize);
      };
    },
    { skipInitial: false },
  );

  if (!actions) return null;

  const targetBot = () =>
    props.target.kind === 'bot' ? actions.bots().find((b) => b.id === props.target.id) : undefined;
  const targetFlow = () =>
    props.target.kind === 'flow' ? actions.flows().find((f) => f.id === props.target.id) : undefined;
  const targetGroupChat = () =>
    props.target.kind === 'group' ? actions.groupChats().find((g) => g.id === props.target.id) : undefined;

  const isPinned = () => actions.isPinned(props.target.kind, props.target.id);
  const canManage = () => actions.desktop && actions.canManage();
  const canManageTargetGroup = () =>
    props.target.kind === 'flow'
      ? actions.desktop && (actions.canManageFlowGroups ? actions.canManageFlowGroups() : actions.canManage())
      : canManage();
  const currentGroupId = () =>
    targetBot()?.groupId ?? targetFlow()?.groupId ?? targetGroupChat()?.groupId ?? props.target.groupId;
  const isArchived = () =>
    targetBot()?.archived ?? targetFlow()?.archived ?? targetGroupChat()?.archived ?? Boolean(props.target.archived);
  const isFlowPaused = () => targetFlow()?.paused ?? Boolean(props.target.kind === 'flow' && props.target.paused);
  const availableGroups = () => (props.target.kind === 'flow' ? actions.flowGroups() : actions.botGroups());
  const canStartGroupChat = () =>
    props.target.kind === 'bot' && !isArchived() && actions.bots().filter((b) => !b.archived).length >= 2;
  const hasPendingDecision = () =>
    Boolean(props.hasPendingDecision || actions.hasPendingDecision(props.target.kind, props.target.id));
  const canMarkUnread = () => {
    if (isArchived() || hasPendingDecision()) return false;
    if (props.target.kind === 'bot') {
      const bot = targetBot();
      if (!bot || (bot.unreadCount ?? 0) > 0) return false;
      return Boolean(bot.lastMessagePreview || props.sourceSessionId);
    }
    if (props.target.kind === 'group') {
      const gc = targetGroupChat();
      if (!gc || (gc.unreadCount ?? 0) > 0) return false;
      return Boolean(gc.lastMessagePreview || props.sourceSessionId);
    }
    return false;
  };

  return (
    <Portal>
      <div
        ref={menuRef}
        role="menu"
        class="sidebar-context-popover entity-action-menu"
        style={{ left: `${clampedPos().left}px`, top: `${clampedPos().top}px` }}
        onClick={(e) => e.stopPropagation()}
        onPointerMove={handleParentPointerMove}
      >
        {/* 0. Quick New conversation (BOT or Group Chat) */}
        <Show
          when={
            !isArchived() &&
            ((props.target.kind === 'bot' &&
              canCreateBotSessionForHost(remote.activeHost(), { id: props.target.id, archived: isArchived() })) ||
              (props.target.kind === 'group' &&
                canCreateGroupSessionForHost(remote.activeHost(), { id: props.target.id, archived: isArchived() })))
          }
        >
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onPointerEnter={handleSiblingPointerEnter}
            onClick={() => {
              const target = props.target;
              props.onClose();
              if (target.kind === 'bot') {
                go(`bots/${target.id}/new`);
              } else if (target.kind === 'group') {
                void invoke<{ id?: string }>('groupChats.sessions.create', { groupChatId: target.id })
                  .then((created) => {
                    if (created?.id) {
                      go(`groups/${target.id}/${created.id}`);
                      refreshHostViews();
                    }
                  })
                  .catch((err) => {
                    toast.error(err instanceof Error && err.message ? err.message : t('common.list.chip.failed'));
                  });
              }
            }}
          >
            <Icon name="squarePen" size="sm" />
            <span>{t('desktop.base.newConversation')}</span>
          </button>
        </Show>

        {/* 1. Pin / Unpin */}
        <Show when={actions.desktop}>
          <button
            type="button"
            role="menuitem"
            class={['nav-link sidebar-context-pin-btn', { 'is-pinned': isPinned() }]}
            aria-pressed={isPinned() ? 'true' : 'false'}
            onPointerEnter={handleSiblingPointerEnter}
            onClick={() => {
              actions.togglePin(props.target.kind, props.target.id);
              props.onClose();
            }}
          >
            <Icon name="pin" size="sm" filled={isPinned()} />
            <span>{isPinned() ? t('common.action.unpin') : t('desktop.nav.pinToTop')}</span>
          </button>
        </Show>

        {/* 1b. Mark as unread (settled read BOT or Group Chat without pending decision) */}
        <Show when={canMarkUnread()}>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onPointerEnter={handleSiblingPointerEnter}
            onClick={() => {
              if (props.target.kind === 'bot' || props.target.kind === 'group') {
                actions.markUnread(props.target.kind, props.target.id, props.sourceSessionId);
              }
              props.onClose();
            }}
          >
            <Icon name="inbox" size="sm" />
            <span>{t('desktop.nav.markAsUnread')}</span>
          </button>
        </Show>

        {/* 2. Move to group submenu (BOT, Group Chat, AND Flow) */}
        <Show when={canManageTargetGroup() && !isArchived()}>
          <button
            ref={triggerRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={submenuOpen() ? 'true' : 'false'}
            class={['nav-link entity-submenu-trigger', { 'is-open': submenuOpen() }]}
            onPointerEnter={scheduleSubmenuOpen}
            onPointerLeave={handleTriggerPointerLeave}
            onClick={openSubmenuNow}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openSubmenuNow();
                queueMicrotask(() => {
                  submenuRef?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus();
                });
              }
            }}
          >
            <Icon name="folder" size="sm" />
            <span class="entity-menu-label">{t('desktop.nav.moveToGroup')}</span>
            <Icon name="next" size="xs" />
          </button>
        </Show>

        {/* 3. Entity-specific actions */}
        <Show when={canManage()}>
          <div class="sidebar-context-divider" role="separator" />

          {/* BOT actions */}
          <Show when={props.target.kind === 'bot'}>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openEditBot(props.target.id);
              }}
            >
              <Icon name="edit" size="sm" />
              <span>{t('desktop.base.edit')}</span>
            </button>
            <Show when={canStartGroupChat()}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onPointerEnter={handleSiblingPointerEnter}
                onClick={() => {
                  props.onClose();
                  actions.openStartGroupChat(props.target.id, props.sourceSessionId);
                }}
              >
                <Icon name="chat" size="sm" />
                <span>{t('desktop.bots.startGroupChatWithThis')}</span>
              </button>
            </Show>
            <div class="sidebar-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openArchiveBot(props.target.id);
              }}
            >
              <Icon name={isArchived() ? 'restore' : 'archive'} size="sm" />
              <span>{isArchived() ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="nav-link danger-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openDeleteBot(props.target.id);
              }}
            >
              <Icon name="trash" size="sm" />
              <span>{t('desktop.bots.deleteBotPermanently')}</span>
            </button>
          </Show>

          {/* Flow actions */}
          <Show when={props.target.kind === 'flow'}>
            <Show when={!isArchived()}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onPointerEnter={handleSiblingPointerEnter}
                onClick={() => {
                  props.onClose();
                  actions.openEditFlow(props.target.id);
                }}
              >
                <Icon name="edit" size="sm" />
                <span>{t('desktop.flows.editBasics')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onPointerEnter={handleSiblingPointerEnter}
                onClick={() => {
                  props.onClose();
                  actions.togglePauseFlow(props.target.id);
                }}
              >
                <Icon name={isFlowPaused() ? 'play' : 'pause'} size="sm" />
                <span>{isFlowPaused() ? t('desktop.flows.resume') : t('desktop.flows.pause')}</span>
              </button>
            </Show>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.exportFlowJson(props.target.id);
              }}
            >
              <Icon name="download" size="sm" />
              <span>{t('desktop.flows.exportFlowJson')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openImportFlow();
              }}
            >
              <Icon name="upload" size="sm" />
              <span>{t('desktop.flows.importFlowJson')}</span>
            </button>
            <div class="sidebar-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openArchiveFlow(props.target.id);
              }}
            >
              <Icon name={isArchived() ? 'restore' : 'archive'} size="sm" />
              <span>{isArchived() ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="nav-link danger-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openDeleteFlow(props.target.id);
              }}
            >
              <Icon name="trash" size="sm" />
              <span>{t('desktop.flows.deleteFlow')}</span>
            </button>
          </Show>

          {/* Group Chat actions */}
          <Show when={props.target.kind === 'group'}>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openArchiveGroupChat(props.target.id);
              }}
            >
              <Icon name={isArchived() ? 'restore' : 'archive'} size="sm" />
              <span>{isArchived() ? t('desktop.nav.restoreGroupChat') : t('desktop.nav.archiveGroupChat')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="nav-link danger-link"
              onPointerEnter={handleSiblingPointerEnter}
              onClick={() => {
                props.onClose();
                actions.openDeleteGroupChat(props.target.id);
              }}
            >
              <Icon name="trash" size="sm" />
              <span>{t('desktop.nav.deleteGroupChat')}</span>
            </button>
          </Show>
        </Show>
      </div>

      {/* Multi-level Move-to-group submenu */}
      <Show when={submenuOpen() && canManage() && !isArchived()}>
        <div
          ref={submenuRef}
          role="menu"
          class="sidebar-context-popover entity-action-submenu"
          style={{ left: `${submenuPos().left}px`, top: `${submenuPos().top}px` }}
          onClick={(e) => e.stopPropagation()}
          onPointerEnter={() => {
            if (closeTimer) {
              clearTimeout(closeTimer);
              closeTimer = undefined;
            }
          }}
          onPointerLeave={scheduleSubmenuClose}
        >
          <For each={availableGroups()}>
            {(grp) => {
              const selected = () => currentGroupId() === grp.id;
              return (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected() ? 'true' : 'false'}
                  class={['nav-link entity-submenu-row', { 'is-selected': selected() }]}
                  onClick={() => {
                    actions.assignGroup(props.target.kind, props.target.id, grp.id);
                    props.onClose();
                  }}
                >
                  <Icon name="folder" size="sm" />
                  <span class="entity-menu-label">{grp.name}</span>
                  <Show when={selected()}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              );
            }}
          </For>
          <Show when={currentGroupId()}>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onClick={() => {
                actions.assignGroup(props.target.kind, props.target.id, null);
                props.onClose();
              }}
            >
              <Icon name="close" size="sm" />
              <span>{t('desktop.nav.moveToUngrouped')}</span>
            </button>
          </Show>
          <Show when={availableGroups().length > 0 || currentGroupId()}>
            <div class="sidebar-context-divider" role="separator" />
          </Show>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onClose();
              actions.openCreateGroup(props.target.kind === 'flow' ? 'flow' : 'bot');
            }}
          >
            <Icon name="plus" size="sm" />
            <span>{props.target.kind === 'flow' ? t('desktop.nav.newFlowGroup') : t('desktop.nav.newGroup')}</span>
          </button>
        </div>
      </Show>
    </Portal>
  );
}
