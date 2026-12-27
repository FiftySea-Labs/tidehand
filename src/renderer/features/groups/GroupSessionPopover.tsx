import { matchesSessionFilter, type ConversationRuntimeState, type SessionFilterTab } from '@tidehand/composer-kit';
import {
  formatEntitySessionSubtitle,
  formatSessionDisplayTitle,
  type SessionTitleSource,
} from '@tidehand/remote-protocol';
import { toast } from '../../ui/toast';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canRegenerateSessionTitleForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { AnchoredMenuPortal, computeAnchoredMenuPosition, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { ErrorNotice, LiveForm } from '../../ui/live';
import { formatCompactSessionTime } from '../bots/session-grouping';
import type { GroupChat, GroupSession } from './live-types';

/**
 * Top-bar session switcher popover for Multi-BOT Group Chats, providing 1:1
 * parity with single-BOT `SessionPopover` (status filters, Pinned group, 6-state
 * indicator dots, Stop/Pin/Rename/Archive/Restore/Direct Delete).
 */
export function GroupSessionPopover(props: {
  groupChat: GroupChat;
  sessions: GroupSession[];
  projectNamesById?: ReadonlyMap<string, string>;
  selected?: string;
  readOnly?: boolean;
  triggerVariant?: 'icon' | 'titlePill';
  titleLabel?: string;
  sessionTitle?: string;
  sessionTitleSource?: SessionTitleSource;
  titleNaming?: boolean;
  mark?: JSX.Element;
  onSelect: (sessionId: string) => void;
  onCreate: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  let wrapRef: HTMLDivElement | undefined;
  let triggerBtnRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [filterTab, setFilterTab] = createSignal<SessionFilterTab>('all');
  const [menuSessionId, setMenuSessionId] = createSignal<string>();
  const [menuAnchorEl, setMenuAnchorEl] = createSignal<HTMLElement | undefined>(undefined);
  const [menuPoint, setMenuPoint] = createSignal<AnchorPoint | undefined>(undefined);
  const [renaming, setRenaming] = createSignal<GroupSession>();
  const [titleDraft, setTitleDraft] = createSignal('');
  const [deleting, setDeleting] = createSignal<GroupSession>();
  const [kbIdx, setKbIdx] = createSignal(-1);
  const [portalStyle, setPortalStyle] = createSignal<{
    top: string;
    left: string;
    width: string;
    'max-height': string;
  }>();
  const action = createHostAction();

  function updatePopoverPosition() {
    if (!triggerBtnRef) return;
    const rect = triggerBtnRef.getBoundingClientRect();
    const width = Math.min(isTitlePill() ? 380 : 360, Math.max(260, window.innerWidth - 24));
    const maxHeight = Math.min(520, Math.round(window.innerHeight * 0.68));
    const pos = computeAnchoredMenuPosition({
      anchorRect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      menuWidth: width,
      menuHeight: maxHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      align: isTitlePill() ? 'center' : 'end',
      maxHeight,
    });
    setPortalStyle({
      top: `${pos.top}px`,
      left: `${pos.left}px`,
      width: `${width}px`,
      'max-height': `${pos.maxHeight}px`,
    });
  }

  function closePopover(restoreFocus = false) {
    setOpen(false);
    setMenuSessionId(undefined);
    setKbIdx(-1);
    if (restoreFocus) queueMicrotask(() => triggerBtnRef?.focus());
  }

  const onPointerDown = (event: PointerEvent) => {
    if (!open()) return;
    const target = event.target as Element | null;
    if (target?.closest('[data-anchored-menu-portal="true"]')) return;
    if (popoverRef && popoverRef.contains(target as Node)) return;
    if (wrapRef && !wrapRef.contains(target as Node)) {
      closePopover(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open() || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (menuSessionId()) setMenuSessionId(undefined);
      else closePopover(true);
      return;
    }
    if (menuSessionId()) return;
    const items = visibleSessions();
    if (event.key === 'ArrowDown' && items.length > 0) {
      event.preventDefault();
      setKbIdx((cur) => (cur + 1) % items.length);
    } else if (event.key === 'ArrowUp' && items.length > 0) {
      event.preventDefault();
      setKbIdx((cur) => (cur <= 0 ? items.length - 1 : cur - 1));
    } else if (event.key === 'Enter' && items.length > 0 && document.activeElement === searchInputRef) {
      const target = kbIdx() >= 0 ? items[kbIdx()] : items[0];
      if (target) {
        event.preventDefault();
        closePopover(false);
        props.onSelect(target.id);
      }
    }
  };
  const onResize = () => {
    if (open()) updatePopoverPosition();
  };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResize);
  onCleanup(() => {
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onResize);
  });

  createEffect(open, (isOpen) => {
    if (!isOpen) {
      setMenuSessionId(undefined);
      setKbIdx(-1);
    } else {
      setKbIdx(-1);
      updatePopoverPosition();
      queueMicrotask(() => searchInputRef?.focus());
    }
  });

  const activeSessions = createMemo(() => props.sessions.filter((s) => !s.archived));
  const archivedSessions = createMemo(() => props.sessions.filter((s) => s.archived));

  const counts = createMemo(() => {
    let active = 0;
    let attention = 0;
    for (const s of activeSessions()) {
      const st = s.runtimeSummary?.state ?? 'idle';
      if (matchesSessionFilter({ archived: false, state: st }, 'active')) active += 1;
      if (matchesSessionFilter({ archived: false, state: st }, 'attention')) attention += 1;
    }
    return { all: activeSessions().length, active, attention, archived: archivedSessions().length };
  });

  const triggerBadgeState = createMemo<ConversationRuntimeState>(() => {
    let best: ConversationRuntimeState = 'idle';
    for (const s of activeSessions()) {
      const st = s.runtimeSummary?.state ?? 'idle';
      if (st === 'awaiting') return 'awaiting';
      if (st === 'error') best = 'error';
      else if (st === 'running' && best !== 'error') best = 'running';
      else if (st === 'unread_done' && best === 'idle') best = 'unread_done';
    }
    return best;
  });

  const visibleSessions = createMemo(() => {
    const q = query().trim().toLowerCase();
    const tab = filterTab();
    const base =
      tab === 'archived'
        ? archivedSessions()
        : activeSessions().filter((s) =>
            matchesSessionFilter({ archived: s.archived, state: s.runtimeSummary?.state ?? 'idle' }, tab),
          );
    const filtered = q ? base.filter((s) => s.title.toLowerCase().includes(q)) : base;
    return [...filtered].sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return b.updatedAt - a.updatedAt;
    });
  });

  const kbFocusedSessionId = createMemo(() => {
    const idx = kbIdx();
    const list = visibleSessions();
    return idx >= 0 && idx < list.length ? list[idx]!.id : undefined;
  });

  createEffect(
    () => ({ isOpen: open(), id: kbFocusedSessionId() }),
    ({ isOpen, id }) => {
      if (!isOpen || !id || !listRef) return;
      const el = listRef.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    },
  );

  const compactTimeLabels = () => ({
    justNow: t('format.relative.justNow'),
    yesterday: t('common.time.yesterday'),
  });

  const filterTabs = (): Array<{ id: SessionFilterTab; label: string; count: number }> => [
    { id: 'all', label: t('common.session.filterAll'), count: counts().all },
    { id: 'active', label: t('common.session.filterActive'), count: counts().active },
    { id: 'attention', label: t('common.session.filterAttention'), count: counts().attention },
    { id: 'archived', label: t('common.session.filterArchived'), count: counts().archived },
  ];

  function togglePin(sess: GroupSession) {
    setMenuSessionId(undefined);
    void action.execute(
      () =>
        invoke('groupChats.sessions.setPinned', {
          groupChatId: props.groupChat.id,
          groupSessionId: sess.id,
          pinned: !sess.pinned,
        }),
      () => refreshHostViews(),
    );
  }

  function toggleArchive(sess: GroupSession) {
    setMenuSessionId(undefined);
    const rpc = sess.archived ? 'groupChats.sessions.restore' : 'groupChats.sessions.archive';
    void action.execute(
      () =>
        invoke(rpc, {
          groupChatId: props.groupChat.id,
          groupSessionId: sess.id,
        }),
      () => refreshHostViews(),
    );
  }

  function confirmDelete(sess: GroupSession) {
    void action.execute(
      () =>
        invoke('groupChats.sessions.delete', {
          groupChatId: props.groupChat.id,
          groupSessionId: sess.id,
          confirmed: true,
          confirmedHighRisk: true,
        }),
      () => {
        setDeleting(undefined);
        refreshHostViews();
        if (sess.id === props.selected) {
          const fallback = activeSessions().find((s) => s.id !== sess.id);
          if (fallback) {
            props.onSelect(fallback.id);
          } else {
            props.onCreate();
          }
        }
      },
    );
  }

  const isTitlePill = () => props.triggerVariant === 'titlePill';
  // Pass props.groupChat.name (not the member-count decorated titleLabel) so legacy sessions
  // titled identically to the group name do not duplicate as "Group · 3 · Group".
  const activeSessionSubtitle = () =>
    formatEntitySessionSubtitle(props.groupChat.name, props.sessionTitle, props.sessionTitleSource);

  async function regenerateGroupTitle(sess: GroupSession) {
    setMenuSessionId(undefined);
    try {
      await invoke('groupChats.sessions.regenerateTitle', {
        groupChatId: props.groupChat.id,
        groupSessionId: sess.id,
      });
      refreshHostViews();
      toast.success(t('common.session.titleRegenerated'));
    } catch {
      toast.error(t('common.session.titleRegenerateFailed'));
    }
  }

  return (
    <div ref={wrapRef} class={['session-popover-wrap', { 'is-title-pill': isTitlePill() }]}>
      <Show
        when={isTitlePill()}
        fallback={
          <button
            ref={triggerBtnRef}
            type="button"
            class={['icon-button outlined session-trigger-btn', { 'is-active': open() }]}
            aria-expanded={open() ? 'true' : 'false'}
            aria-haspopup="dialog"
            aria-label={t('desktop.base.conversations')}
            title={t('desktop.base.conversations')}
            onClick={() => setOpen((v) => !v)}
          >
            <Icon name="history" />
            <Show when={triggerBadgeState() !== 'idle'}>
              <span class={`session-trigger-dot is-${triggerBadgeState()}`} aria-hidden="true" />
            </Show>
          </button>
        }
      >
        <button
          ref={triggerBtnRef}
          type="button"
          class={['entity-title session-title-pill', { 'is-open': open() }]}
          aria-expanded={open() ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-label={t('desktop.base.conversations')}
          title={t('desktop.base.conversations')}
          onClick={() => setOpen((v) => !v)}
        >
          {props.mark}
          <span class="session-title-pill-name">{props.titleLabel ?? props.groupChat.name}</span>
          <Show when={activeSessionSubtitle()}>
            {(subtitle) => (
              <>
                <span class="session-title-pill-sep" aria-hidden="true">
                  ·
                </span>
                <span class={['session-title-pill-session', { 'is-title-naming': Boolean(props.titleNaming) }]}>
                  {subtitle()}
                </span>
              </>
            )}
          </Show>
          <Show when={triggerBadgeState() !== 'idle'}>
            <span class={`session-title-pill-dot is-${triggerBadgeState()}`} aria-hidden="true" />
          </Show>
          <span class="session-title-pill-chevron" aria-hidden="true">
            <Icon name="down" size="xs" />
          </span>
        </button>
      </Show>

      <Show when={open()}>
        <Portal mount={document.body}>
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t('desktop.base.conversations')}
            class={['action-popover session-popover is-portal', { 'is-centered': isTitlePill() }]}
            style={portalStyle()}
          >
            <div class="session-popover-head">
              <label class="session-popover-search">
                <Icon name="search" />
                <input
                  ref={searchInputRef}
                  type="search"
                  aria-label={t('desktop.base.search')}
                  placeholder={t('desktop.bots.searchConversations')}
                  value={query()}
                  onInput={(e) => setQuery(e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                class="session-new-btn"
                disabled={props.readOnly}
                title={t('desktop.base.newConversation')}
                onClick={() => {
                  setOpen(false);
                  props.onCreate();
                }}
              >
                <Icon name="squarePen" size="sm" />
                <span>{t('desktop.base.new')}</span>
              </button>
            </div>

            <div class="session-filter-tabs" role="tablist">
              <For each={filterTabs()}>
                {(tab) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filterTab() === tab.id ? 'true' : 'false'}
                    class={['session-filter-tab', { 'is-active': filterTab() === tab.id }]}
                    onClick={() => setFilterTab(tab.id)}
                  >
                    <span>{tab.label}</span>
                    <Show when={tab.count > 0}>
                      <span class="session-filter-count">{tab.count}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>

            <div ref={listRef} class="session-popover-list">
              <Show
                when={visibleSessions().length > 0}
                fallback={<Empty icon="chat" compact label={t('desktop.base.noConversation')} />}
              >
                <For each={visibleSessions()}>
                  {(sess) => {
                    const st = () => sess.runtimeSummary?.state ?? 'idle';
                    const queuedCount = () => sess.runtimeSummary?.queuedCount ?? 0;
                    const isCurrent = () => sess.id === props.selected;
                    const menuOpen = () => menuSessionId() === sess.id;
                    return (
                      <div
                        data-session-id={sess.id}
                        class={[
                          'session-row',
                          {
                            'is-current': isCurrent(),
                            'is-menu-open': menuOpen(),
                            'is-kb-focused': kbFocusedSessionId() === sess.id,
                          },
                        ]}
                        onContextMenu={(e) => {
                          if (props.readOnly) return;
                          e.preventDefault();
                          setMenuAnchorEl(undefined);
                          setMenuPoint({ x: e.clientX, y: e.clientY });
                          setMenuSessionId(sess.id);
                        }}
                      >
                        <button
                          type="button"
                          class="session-row-btn"
                          aria-current={isCurrent() ? 'true' : undefined}
                          onClick={() => {
                            setOpen(false);
                            props.onSelect(sess.id);
                          }}
                        >
                          <Show when={st() !== 'idle'}>
                            <Show
                              when={st() === 'error'}
                              fallback={<span class={`session-state-dot is-${st()}`} aria-hidden="true" />}
                            >
                              <span class="session-row-leading-icon is-error" aria-hidden="true">
                                <Icon name="alertCircle" size="xs" />
                              </span>
                            </Show>
                          </Show>
                          <span class="session-row-title-line">
                            <Show when={isCurrent() && st() === 'idle'}>
                              <span class="session-current-dot" aria-hidden="true" />
                            </Show>
                            <strong class={{ 'is-title-naming': Boolean(sess.titleNaming) }}>
                              {formatSessionDisplayTitle(
                                sess.title,
                                t('common.session.defaultTitle'),
                                sess.titleSource,
                                props.groupChat.name,
                              )}
                            </strong>
                            <Show when={sess.projectId ? props.projectNamesById?.get(sess.projectId) : undefined}>
                              {(projectName) => (
                                <span class="session-project-badge" title={projectName()}>
                                  <Icon name="folder" />
                                  <span class="session-project-badge-name">{projectName()}</span>
                                </span>
                              )}
                            </Show>
                            <Show when={st() === 'awaiting'}>
                              <span class="session-status-pill is-awaiting">{t('common.session.statusAwaiting')}</span>
                            </Show>
                            <Show when={st() === 'running' && queuedCount() > 0}>
                              <span class="session-status-pill is-queue">+{queuedCount()}</span>
                            </Show>
                            <Show when={sess.pinned}>
                              <span class="session-fork-badge">{t('common.session.groupPinned')}</span>
                            </Show>
                          </span>
                          <span class="session-row-time">
                            {formatCompactSessionTime(sess.updatedAt, Date.now(), compactTimeLabels())}
                          </span>
                        </button>

                        <Show when={!props.readOnly}>
                          <div class="session-row-actions">
                            <button
                              type="button"
                              class="mini-icon-btn"
                              aria-expanded={menuOpen() ? 'true' : 'false'}
                              aria-haspopup="menu"
                              title={t('common.action.moreActions')}
                              onClick={(e) => {
                                e.stopPropagation();
                                setMenuPoint(undefined);
                                setMenuAnchorEl(e.currentTarget);
                                setMenuSessionId((cur) => (cur === sess.id ? undefined : sess.id));
                              }}
                            >
                              <Icon name="more" />
                            </button>
                          </div>
                        </Show>

                        <AnchoredMenuPortal
                          open={menuOpen()}
                          anchorEl={menuAnchorEl()}
                          anchorPoint={menuPoint()}
                          class="session-row-more-menu"
                          onClose={() => {
                            setMenuPoint(undefined);
                            setMenuSessionId(undefined);
                          }}
                        >
                          <Show when={!sess.archived}>
                            <button
                              type="button"
                              role="menuitem"
                              class={['nav-link', { 'is-pinned': sess.pinned }]}
                              onClick={() => togglePin(sess)}
                            >
                              <Icon name="pin" size="sm" filled={sess.pinned} />
                              <span>
                                {sess.pinned ? t('common.session.actionUnpin') : t('common.session.actionPin')}
                              </span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link"
                              onClick={() => {
                                setOpen(false);
                                setMenuSessionId(undefined);
                                setRenaming(sess);
                                setTitleDraft(
                                  formatSessionDisplayTitle(
                                    sess.title,
                                    t('common.session.defaultTitle'),
                                    sess.titleSource,
                                    props.groupChat.name,
                                  ),
                                );
                              }}
                            >
                              <Icon name="edit" size="sm" />
                              <span>{t('common.session.actionRename')}</span>
                            </button>
                            <Show
                              when={
                                !props.readOnly &&
                                !props.groupChat.archived &&
                                canRegenerateSessionTitleForHost(remote.activeHost(), sess) &&
                                (sess.completedSeq > 0 || sess.nextSeq > 0)
                              }
                            >
                              <button
                                type="button"
                                role="menuitem"
                                class="nav-link"
                                onClick={() => void regenerateGroupTitle(sess)}
                              >
                                <Icon name="sparkles" size="sm" />
                                <span>{t('common.session.actionRegenerateTitle')}</span>
                              </button>
                            </Show>
                          </Show>
                          <button type="button" role="menuitem" class="nav-link" onClick={() => toggleArchive(sess)}>
                            <Icon name={sess.archived ? 'restore' : 'archive'} size="sm" />
                            <span>
                              {sess.archived ? t('common.session.actionRestore') : t('common.session.actionArchive')}
                            </span>
                          </button>
                          <div class="msg-more-divider" />
                          <button
                            type="button"
                            role="menuitem"
                            class="nav-link danger-link"
                            onClick={() => {
                              setOpen(false);
                              setMenuSessionId(undefined);
                              setDeleting(sess);
                            }}
                          >
                            <Icon name="trash" size="sm" />
                            <span>{t('common.session.actionDelete')}</span>
                          </button>
                        </AnchoredMenuPortal>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </div>
          </div>
        </Portal>
      </Show>

      <Show when={renaming()} keyed>
        {(sess) => (
          <Modal title={t('desktop.bots.renameConversation')} onClose={() => setRenaming(undefined)}>
            <LiveForm
              disabled={!titleDraft().trim()}
              onSubmit={() =>
                invoke('groupChats.sessions.rename', {
                  groupChatId: props.groupChat.id,
                  groupSessionId: sess.id,
                  title: titleDraft().trim(),
                })
              }
              onSuccess={() => {
                setRenaming(undefined);
                refreshHostViews();
              }}
            >
              <Field label={t('desktop.base.name')} required value={titleDraft()} onInput={setTitleDraft} />
            </LiveForm>
          </Modal>
        )}
      </Show>

      <Show when={deleting()} keyed>
        {(sess) => (
          <Modal title={t('desktop.bots.deleteConversation')} onClose={() => setDeleting(undefined)}>
            <div class="live-form">
              <ErrorNotice error={action.error()} />
              <p>{t('desktop.bots.thisPermanentlyDeletesMessagesAnd')}</p>
              <footer>
                <Action onClick={() => setDeleting(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={action.pending()} onClick={() => confirmDelete(sess)}>
                  {t('desktop.bots.deleteConversation')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>
    </div>
  );
}
