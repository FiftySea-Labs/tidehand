import {
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  type ConversationRuntimeState,
  type SessionFilterTab,
} from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  formatEntitySessionSubtitle,
  formatSessionDisplayTitle,
  resolveUserMessagePlainDisplayText,
  type SessionTitleSource,
} from '@tidehand/remote-protocol';
import { toast } from '../../ui/toast';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canRegenerateSessionTitleForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { AnchoredMenuPortal, computeAnchoredMenuPosition, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { createKeyedEffect } from '../../ui/reactivity';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading } from '../../ui/live';
import type { Bot, Conversation, ConversationMessage } from './live-types';
import { formatCompactSessionTime, groupSessionsByRecency, type SessionRecencyBucket } from './session-grouping';

export type SessionProjectRef = { id: string; name: string };

/**
 * Quiet Command Popover for switching, filtering, pinning, creating, searching,
 * splitting, stopping, compacting, renaming, archiving, exporting, and directly
 * deleting conversations within a single BOT.
 */
export function SessionPopover(props: {
  bot: Bot;
  sessions: Conversation[];
  projects?: readonly SessionProjectRef[];
  selected?: string;
  draftSessionId?: string;
  canSplit?: boolean;
  canCreate?: boolean;
  secondarySessionId?: string;
  triggerVariant?: 'icon' | 'titlePill';
  titleLabel?: string;
  sessionTitle?: string;
  sessionTitleSource?: SessionTitleSource;
  titleNaming?: boolean;
  mark?: JSX.Element;
  onSelect: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onStopSession?: (sessionId: string) => void;
  onCompactSession?: (sessionId: string) => void;
  onExport?: (sessionId: string, copyOnly?: boolean) => void;
  onPromoteToFlow?: (sessionId: string) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const projectNamesById = createMemo(() => new Map((props.projects ?? []).map((p) => [p.id, p.name])));
  let wrapRef: HTMLDivElement | undefined;
  let triggerBtnRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [filterTab, setFilterTab] = createSignal<SessionFilterTab>('all');
  const [showSystem, setShowSystem] = createSignal(false);
  const [renaming, setRenaming] = createSignal<Conversation>();
  const [titleDraft, setTitleDraft] = createSignal('');
  const [deleting, setDeleting] = createSignal<Conversation>();
  const [menuSessionId, setMenuSessionId] = createSignal<string>();
  const [kbIdx, setKbIdx] = createSignal(-1);
  const [portalStyle, setPortalStyle] = createSignal<{
    top: string;
    left: string;
    width: string;
    'max-height': string;
  }>();

  createKeyedEffect(
    () => props.bot.id,
    () => {
      setOpen(false);
      setQuery('');
      setFilterTab('all');
      setShowSystem(false);
      setRenaming(undefined);
      setTitleDraft('');
      setDeleting(undefined);
      setMenuSessionId(undefined);
      setKbIdx(-1);
    },
  );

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
    if (restoreFocus) {
      queueMicrotask(() => triggerBtnRef?.focus());
    }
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
      if (menuSessionId()) {
        setMenuSessionId(undefined);
      } else {
        closePopover(true);
      }
      return;
    }
    if (menuSessionId()) return;
    const ids = navigableSessionIds();
    if (event.key === 'ArrowDown' && ids.length > 0) {
      event.preventDefault();
      setKbIdx((cur) => (cur + 1) % ids.length);
    } else if (event.key === 'ArrowUp' && ids.length > 0) {
      event.preventDefault();
      setKbIdx((cur) => (cur <= 0 ? ids.length - 1 : cur - 1));
    } else if (event.key === 'Enter' && ids.length > 0) {
      const targetId = kbIdx() >= 0 ? ids[kbIdx()] : ids[0];
      if (targetId && document.activeElement === searchInputRef) {
        event.preventDefault();
        choose(targetId);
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

  const search = createHostQuery<{ session: Conversation; message?: ConversationMessage }[]>(
    'conversations.search',
    () =>
      open() && query().trim()
        ? { botId: props.bot.id, query: query().trim(), includeArchived: filterTab() === 'archived' }
        : undefined,
  );

  function effectiveState(session: Conversation): ConversationRuntimeState {
    return mergeLocalDraftIntoRuntimeState(
      session.runtimeSummary,
      Boolean(props.draftSessionId && props.draftSessionId === session.id),
    );
  }

  const chatSessions = createMemo(() => props.sessions.filter((s) => !s.purpose || s.purpose === 'chat'));
  const activeChatSessions = createMemo(() => chatSessions().filter((s) => !s.archived));
  const activeSystemSessions = createMemo(() =>
    props.sessions.filter((s) => !s.archived && Boolean(s.purpose && s.purpose !== 'chat')),
  );
  const archivedSessions = createMemo(() => props.sessions.filter((s) => s.archived));

  const counts = createMemo(() => {
    let active = 0;
    let attention = 0;
    for (const s of activeChatSessions()) {
      const st = effectiveState(s);
      if (matchesSessionFilter({ archived: false, state: st }, 'active')) active += 1;
      if (matchesSessionFilter({ archived: false, state: st }, 'attention')) attention += 1;
    }
    return {
      all: activeChatSessions().length,
      active,
      attention,
      archived: archivedSessions().length,
    };
  });

  // Highest-priority background indicator badge for the top-right history button.
  const triggerBadgeState = createMemo<ConversationRuntimeState>(() => {
    let best: ConversationRuntimeState = 'idle';
    for (const s of activeChatSessions()) {
      const st = effectiveState(s);
      if (st === 'awaiting') return 'awaiting';
      if (st === 'error' && best !== 'error') best = 'error';
      else if (st === 'running' && best !== 'error') best = 'running';
      else if (st === 'unread_done' && best === 'idle') best = 'unread_done';
    }
    return best;
  });

  const filteredChatSessions = createMemo(() => {
    const tab = filterTab();
    if (tab === 'archived') return archivedSessions();
    return activeChatSessions().filter((s) =>
      matchesSessionFilter({ archived: s.archived, state: effectiveState(s) }, tab),
    );
  });

  const pinnedSessions = createMemo(() =>
    filterTab() === 'archived'
      ? []
      : filteredChatSessions()
          .filter((s) => s.pinned)
          .sort((a, b) => b.updatedAt - a.updatedAt),
  );

  const unpinnedGrouped = createMemo(() =>
    groupSessionsByRecency(
      filterTab() === 'archived' ? filteredChatSessions() : filteredChatSessions().filter((s) => !s.pinned),
    ),
  );

  const navigableSessionIds = createMemo(() => {
    if (query().trim()) {
      return (search.data() ?? []).map((hit) => hit.session.id);
    }
    return [...pinnedSessions().map((s) => s.id), ...unpinnedGrouped().flatMap((g) => g.items.map((s) => s.id))];
  });

  const kbFocusedSessionId = createMemo(() => {
    const idx = kbIdx();
    const ids = navigableSessionIds();
    return idx >= 0 && idx < ids.length ? ids[idx] : undefined;
  });

  createEffect(
    () => ({ isOpen: open(), id: kbFocusedSessionId() }),
    ({ isOpen, id }) => {
      if (!isOpen || !id || !listRef) return;
      const el = listRef.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    },
  );

  const showFooter = () =>
    Boolean(props.selected && ((props.onPromoteToFlow && !props.bot.archived) || props.onExport));
  const showSaveAsFlow = () => Boolean(props.selected && props.onPromoteToFlow && !props.bot.archived);
  const showExport = () => Boolean(props.selected && props.onExport);

  const bucketLabel = (bucket: SessionRecencyBucket) => {
    if (bucket === 'today') return t('common.time.today');
    if (bucket === 'last7Days') return t('desktop.bots.previous7Days');
    return t('desktop.bots.earlier');
  };

  const compactTimeLabels = () => ({
    justNow: t('format.relative.justNow'),
    yesterday: t('common.time.yesterday'),
  });

  function choose(sessionId: string) {
    setOpen(false);
    setMenuSessionId(undefined);
    props.onSelect(sessionId);
  }

  function startRename(session: Conversation) {
    setOpen(false);
    setMenuSessionId(undefined);
    setRenaming(session);
    setTitleDraft(session.title);
  }

  function startDelete(session: Conversation) {
    setOpen(false);
    setMenuSessionId(undefined);
    setDeleting(session);
  }

  const filterTabs = (): Array<{ id: SessionFilterTab; label: string; count: number }> => [
    { id: 'all', label: t('common.session.filterAll'), count: counts().all },
    { id: 'active', label: t('common.session.filterActive'), count: counts().active },
    { id: 'attention', label: t('common.session.filterAttention'), count: counts().attention },
    { id: 'archived', label: t('common.session.filterArchived'), count: counts().archived },
  ];

  const isTitlePill = () => props.triggerVariant === 'titlePill';
  const activeSessionSubtitle = () =>
    formatEntitySessionSubtitle(props.titleLabel ?? props.bot.name, props.sessionTitle, props.sessionTitleSource);
  const canCreateSession = () => (props.canCreate ?? !props.bot.archived) && !props.bot.archived;

  function canRegenerateForSession(session: Conversation): boolean {
    if (props.bot.archived || session.archived) return false;
    if (!canRegenerateSessionTitleForHost(remote.activeHost(), session)) return false;
    // Hide on empty pre-created sessions that have not received any message yet.
    const looksEmpty =
      session.titleSource === 'default' &&
      !session.lastAssistantMessageAt &&
      session.runtimeSummary?.state !== 'running' &&
      session.runtimeSummary?.state !== 'awaiting' &&
      (session.runtimeSummary?.queuedCount ?? 0) === 0;
    return !looksEmpty;
  }

  async function regenerateSessionTitle(session: Conversation) {
    setMenuSessionId(undefined);
    try {
      await invoke('conversations.regenerateTitle', { botId: props.bot.id, sessionId: session.id });
      refreshHostViews();
      toast.success(t('common.session.titleRegenerated'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      toast.error(msg || t('common.session.titleRegenerateFailed'));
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
          <span class="session-title-pill-name">{props.titleLabel ?? props.bot.name}</span>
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
            {/* Flush top command bar: borderless search + soft-accent New button */}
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
                disabled={!canCreateSession()}
                title={t('desktop.base.newConversation')}
                onClick={() => choose('new')}
              >
                <Icon name="squarePen" size="sm" />
                <span>{t('desktop.base.new')}</span>
              </button>
            </div>

            {/* 4-way status filter pills */}
            <Show when={!query().trim()}>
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
            </Show>

            {/* Scrollable recency-grouped session list or live search results */}
            <div ref={listRef} class="session-popover-list">
              <Show
                when={query().trim()}
                fallback={
                  <>
                    <Show when={pinnedSessions().length > 0}>
                      <div class="session-group">
                        <div class="session-group-label">{t('common.session.groupPinned')}</div>
                        <For each={pinnedSessions()}>
                          {(item) => (
                            <SessionRow
                              botId={props.bot.id}
                              session={item}
                              projectName={item.projectId ? projectNamesById().get(item.projectId) : undefined}
                              runtimeState={effectiveState(item)}
                              current={item.id === props.selected}
                              kbFocused={kbFocusedSessionId() === item.id}
                              canSplit={props.canSplit && item.id !== props.selected && !item.archived}
                              isSecondary={item.id === props.secondarySessionId}
                              menuOpen={menuSessionId() === item.id}
                              onToggleMenu={() => setMenuSessionId((cur) => (cur === item.id ? undefined : item.id))}
                              onCloseMenu={() => setMenuSessionId(undefined)}
                              compactTime={formatCompactSessionTime(item.updatedAt, Date.now(), compactTimeLabels())}
                              onSelect={() => choose(item.id)}
                              onOpenSplit={
                                props.onOpenSplit
                                  ? () => {
                                      setOpen(false);
                                      props.onOpenSplit?.(item.id);
                                    }
                                  : undefined
                              }
                              onStop={props.onStopSession ? () => props.onStopSession?.(item.id) : undefined}
                              onCompact={props.onCompactSession ? () => props.onCompactSession?.(item.id) : undefined}
                              onExport={
                                props.onExport
                                  ? (copyOnly) => {
                                      setOpen(false);
                                      props.onExport?.(item.id, copyOnly);
                                    }
                                  : undefined
                              }
                              onPromoteToFlow={
                                props.onPromoteToFlow && !props.bot.archived
                                  ? () => {
                                      setOpen(false);
                                      props.onPromoteToFlow?.(item.id);
                                    }
                                  : undefined
                              }
                              onRename={() => startRename(item)}
                              onRegenerateTitle={
                                canRegenerateForSession(item) ? () => void regenerateSessionTitle(item) : undefined
                              }
                              onDelete={() => startDelete(item)}
                            />
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show
                      when={unpinnedGrouped().length > 0 || pinnedSessions().length > 0}
                      fallback={<Empty icon="chat" compact label={t('desktop.base.noConversation')} />}
                    >
                      <For each={unpinnedGrouped()}>
                        {(group) => (
                          <div class="session-group">
                            <div class="session-group-label">{bucketLabel(group.bucket)}</div>
                            <For each={group.items}>
                              {(item) => (
                                <SessionRow
                                  botId={props.bot.id}
                                  session={item}
                                  projectName={item.projectId ? projectNamesById().get(item.projectId) : undefined}
                                  runtimeState={effectiveState(item)}
                                  current={item.id === props.selected}
                                  kbFocused={kbFocusedSessionId() === item.id}
                                  canSplit={props.canSplit && item.id !== props.selected && !item.archived}
                                  isSecondary={item.id === props.secondarySessionId}
                                  menuOpen={menuSessionId() === item.id}
                                  onToggleMenu={() =>
                                    setMenuSessionId((cur) => (cur === item.id ? undefined : item.id))
                                  }
                                  onCloseMenu={() => setMenuSessionId(undefined)}
                                  compactTime={formatCompactSessionTime(
                                    item.updatedAt,
                                    Date.now(),
                                    compactTimeLabels(),
                                  )}
                                  onSelect={() => choose(item.id)}
                                  onOpenSplit={
                                    props.onOpenSplit
                                      ? () => {
                                          setOpen(false);
                                          props.onOpenSplit?.(item.id);
                                        }
                                      : undefined
                                  }
                                  onStop={props.onStopSession ? () => props.onStopSession?.(item.id) : undefined}
                                  onCompact={
                                    props.onCompactSession ? () => props.onCompactSession?.(item.id) : undefined
                                  }
                                  onExport={
                                    props.onExport
                                      ? (copyOnly) => {
                                          setOpen(false);
                                          props.onExport?.(item.id, copyOnly);
                                        }
                                      : undefined
                                  }
                                  onPromoteToFlow={
                                    props.onPromoteToFlow && !props.bot.archived
                                      ? () => {
                                          setOpen(false);
                                          props.onPromoteToFlow?.(item.id);
                                        }
                                      : undefined
                                  }
                                  onRename={() => startRename(item)}
                                  onRegenerateTitle={
                                    canRegenerateForSession(item) ? () => void regenerateSessionTitle(item) : undefined
                                  }
                                  onDelete={() => startDelete(item)}
                                />
                              )}
                            </For>
                          </div>
                        )}
                      </For>
                    </Show>

                    <Show when={filterTab() === 'all' && activeSystemSessions().length > 0}>
                      <button
                        type="button"
                        class="session-archive-toggle"
                        aria-expanded={showSystem() ? 'true' : 'false'}
                        onClick={() => setShowSystem((v) => !v)}
                      >
                        <span>
                          {t('desktop.bots.automationSourceRecords')} ({activeSystemSessions().length})
                        </span>
                        <Icon name={showSystem() ? 'up' : 'down'} />
                      </button>
                      <Show when={showSystem()}>
                        <For each={activeSystemSessions()}>
                          {(item) => (
                            <SessionRow
                              botId={props.bot.id}
                              session={item}
                              projectName={item.projectId ? projectNamesById().get(item.projectId) : undefined}
                              runtimeState={effectiveState(item)}
                              current={item.id === props.selected}
                              kbFocused={kbFocusedSessionId() === item.id}
                              systemRecord
                              menuOpen={menuSessionId() === item.id}
                              onToggleMenu={() => setMenuSessionId((cur) => (cur === item.id ? undefined : item.id))}
                              onCloseMenu={() => setMenuSessionId(undefined)}
                              compactTime={formatCompactSessionTime(item.updatedAt, Date.now(), compactTimeLabels())}
                              onSelect={() => choose(item.id)}
                              onRename={() => startRename(item)}
                              onRegenerateTitle={
                                canRegenerateForSession(item) ? () => void regenerateSessionTitle(item) : undefined
                              }
                              onDelete={() => startDelete(item)}
                            />
                          )}
                        </For>
                      </Show>
                    </Show>
                  </>
                }
              >
                <Loading active={search.loading()} />
                <ErrorNotice error={search.error()} onRetry={search.refresh} />
                <Show
                  when={(search.data()?.length ?? 0) > 0}
                  fallback={
                    <Show when={!search.loading()}>
                      <Empty icon="search" compact label={t('desktop.base.noResults')} />
                    </Show>
                  }
                >
                  <For each={search.data()}>
                    {(hit) => {
                      const hitProjectName = () =>
                        hit.session.projectId ? projectNamesById().get(hit.session.projectId) : undefined;
                      return (
                        <button type="button" class="session-search-hit" onClick={() => choose(hit.session.id)}>
                          <span class="session-search-hit-head">
                            <span class="session-search-hit-title">
                              <strong>{hit.session.title}</strong>
                              <Show when={hitProjectName()}>
                                {(projectName) => (
                                  <span class="session-project-badge" title={projectName()}>
                                    <Icon name="folder" />
                                    <span class="session-project-badge-name">{projectName()}</span>
                                  </span>
                                )}
                              </Show>
                            </span>
                            <small class="session-row-time">
                              {formatCompactSessionTime(hit.session.updatedAt, Date.now(), compactTimeLabels())}
                            </small>
                          </span>
                          <Show when={hit.message}>
                            {(msg) => (
                              <small class="session-search-hit-snippet">
                                {msg().role === 'user'
                                  ? resolveUserMessagePlainDisplayText(
                                      msg(),
                                      createCardActionDisplayOptions(language()),
                                    )
                                  : msg().text}
                              </small>
                            )}
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </Show>
              </Show>
            </div>

            {/* Labeled current-conversation actions bar */}
            <Show when={showFooter()}>
              <div class="session-popover-footer">
                <Show when={showSaveAsFlow()}>
                  <button
                    type="button"
                    class="session-footer-btn"
                    onClick={() => {
                      setOpen(false);
                      props.onPromoteToFlow?.(props.selected!);
                    }}
                  >
                    <Icon name="checklist" />
                    <span>{t('desktop.bots.saveAsFlow')}</span>
                  </button>
                </Show>
                <Show when={showSaveAsFlow() && showExport()}>
                  <span class="session-footer-sep" aria-hidden="true" />
                </Show>
                <Show when={showExport()}>
                  <button
                    type="button"
                    class="session-footer-btn"
                    onClick={() => {
                      setOpen(false);
                      props.onExport?.(props.selected!);
                    }}
                  >
                    <Icon name="upload" />
                    <span>{t('desktop.bots.exportMarkdown')}</span>
                  </button>
                  <button
                    type="button"
                    class="session-footer-btn"
                    onClick={() => {
                      setOpen(false);
                      props.onExport?.(props.selected!, true);
                    }}
                  >
                    <Icon name="copy" />
                    <span>{t('desktop.bots.copyMarkdownTranscript')}</span>
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </Portal>
      </Show>

      <Show when={renaming()} keyed>
        {(session) => (
          <Modal title={t('desktop.bots.renameConversation')} onClose={() => setRenaming(undefined)}>
            <LiveForm
              disabled={!titleDraft().trim()}
              onSubmit={() =>
                invoke('conversations.rename', {
                  botId: props.bot.id,
                  sessionId: session.id,
                  expectedVersion: session.version,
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
        {(session) => (
          <DeleteSessionModal
            botId={props.bot.id}
            session={session}
            onCancel={() => setDeleting(undefined)}
            onDelete={() => {
              setDeleting(undefined);
              if (session.id === props.selected) props.onSelect('new');
              refreshHostViews();
            }}
          />
        )}
      </Show>
    </div>
  );
}

function SessionRow(props: {
  botId: string;
  session: Conversation;
  projectName?: string;
  runtimeState: ConversationRuntimeState;
  current: boolean;
  kbFocused?: boolean;
  systemRecord?: boolean;
  canSplit?: boolean;
  isSecondary?: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  compactTime: string;
  onSelect: () => void;
  onOpenSplit?: () => void;
  onStop?: () => void;
  onCompact?: () => void;
  onExport?: (copyOnly?: boolean) => void;
  onPromoteToFlow?: () => void;
  onRename: () => void;
  onRegenerateTitle?: () => void;
  onDelete: () => void;
}) {
  const { t, language } = usePreferences();
  const rowAction = createHostAction();
  let moreBtnRef: HTMLButtonElement | undefined;
  const [contextPoint, setContextPoint] = createSignal<AnchorPoint | undefined>(undefined);
  const isSystem = () =>
    props.systemRecord === true || Boolean(props.session.purpose && props.session.purpose !== 'chat');
  const sourceBadge = () => {
    if (props.session.purpose === 'schedule') return t('desktop.nav.schedule');
    if (props.session.purpose === 'call') return t('desktop.bots.delegation');
    if (props.session.purpose === 'channel') return t('desktop.bots.channel');
    return undefined;
  };
  const queuedCount = () => props.session.runtimeSummary?.queuedCount ?? 0;
  const contextPercent = () => props.session.runtimeSummary?.contextPercent;

  function toggleArchive(event?: MouseEvent) {
    event?.stopPropagation();
    props.onCloseMenu();
    const action = props.session.archived ? 'conversations.restore' : 'conversations.archive';
    void rowAction.execute(
      () =>
        invoke(action, {
          botId: props.botId,
          sessionId: props.session.id,
          expectedVersion: props.session.version,
        }),
      () => refreshHostViews(),
    );
  }

  function togglePin(event?: MouseEvent) {
    event?.stopPropagation();
    props.onCloseMenu();
    void rowAction.execute(
      () =>
        invoke('conversations.setPinned', {
          botId: props.botId,
          sessionId: props.session.id,
          pinned: !props.session.pinned,
        }),
      () => refreshHostViews(),
    );
  }

  return (
    <div
      data-session-id={props.session.id}
      class={[
        'session-row',
        { 'is-current': props.current, 'is-menu-open': props.menuOpen, 'is-kb-focused': props.kbFocused },
      ]}
      onContextMenu={(e) => {
        e.preventDefault();
        setContextPoint({ x: e.clientX, y: e.clientY });
        if (!props.menuOpen) props.onToggleMenu();
      }}
    >
      <button
        type="button"
        class="session-row-btn"
        aria-current={props.current ? 'true' : undefined}
        onClick={props.onSelect}
        onDblClick={(e) => {
          if (!isSystem() && !props.session.archived) {
            e.preventDefault();
            props.onRename();
          }
        }}
      >
        {/* Single highest-priority 6-state indicator */}
        <Show
          when={props.runtimeState !== 'idle'}
          fallback={
            <Show when={props.session.purpose === 'schedule'}>
              <span class="session-row-leading-icon">
                <Icon name="clock" />
              </span>
            </Show>
          }
        >
          <Show
            when={props.runtimeState === 'draft'}
            fallback={
              <Show
                when={props.runtimeState === 'error'}
                fallback={<span class={`session-state-dot is-${props.runtimeState}`} aria-hidden="true" />}
              >
                <span class="session-row-leading-icon is-error" aria-hidden="true">
                  <Icon name="alertCircle" size="xs" />
                </span>
              </Show>
            }
          >
            <span class="session-row-leading-icon is-draft">
              <Icon name="edit" />
            </span>
          </Show>
        </Show>

        <span class="session-row-title-line">
          <Show when={props.current && props.runtimeState === 'idle'}>
            <span class="session-current-dot" aria-hidden="true" />
          </Show>
          <strong class={{ 'is-title-naming': Boolean(props.session.titleNaming) }}>
            {formatSessionDisplayTitle(
              props.session.title,
              t('common.session.defaultTitle'),
              props.session.titleSource,
            )}
          </strong>
          <Show when={props.projectName}>
            {(projectName) => (
              <span class="session-project-badge" title={projectName()}>
                <Icon name="folder" />
                <span class="session-project-badge-name">{projectName()}</span>
              </span>
            )}
          </Show>
          <Show when={props.runtimeState === 'awaiting'}>
            <span class="session-status-pill is-awaiting">{t('common.session.statusAwaiting')}</span>
          </Show>
          <Show when={props.runtimeState === 'running' && queuedCount() > 0}>
            <span class="session-status-pill is-queue">+{queuedCount()}</span>
          </Show>
          <Show when={sourceBadge()}>{(badge) => <span class="session-fork-badge">{badge()}</span>}</Show>
          <Show when={props.session.forkedFromSessionId}>
            <span class="session-fork-badge">{t('desktop.bots.fork')}</span>
          </Show>
          <Show when={props.isSecondary}>
            <span class="session-fork-badge">{t('desktop.bots.split')}</span>
          </Show>
        </span>
        <Show when={typeof contextPercent() === 'number' && contextPercent()! >= 60}>
          <span class="session-ctx-pct">{contextPercent()}%</span>
        </Show>
        <span class="session-row-time">{props.compactTime}</span>
      </button>

      {/* Hover/focus-only overlay actions — zero layout width at rest */}
      <div class="session-row-actions">
        <Show when={props.runtimeState === 'running' && props.onStop}>
          <button
            type="button"
            class="session-row-action-chip is-danger"
            onClick={(e) => {
              e.stopPropagation();
              props.onStop?.();
            }}
          >
            {t('common.session.actionStop')}
          </button>
        </Show>
        <Show when={!isSystem() && props.canSplit && props.onOpenSplit}>
          <button
            type="button"
            class="mini-icon-btn"
            title={t('common.session.actionSplit')}
            aria-label={t('common.session.actionSplit')}
            onClick={(e) => {
              e.stopPropagation();
              props.onOpenSplit?.();
            }}
          >
            <Icon name="split" />
          </button>
        </Show>
        <button
          ref={moreBtnRef}
          type="button"
          class="mini-icon-btn"
          aria-expanded={props.menuOpen ? 'true' : 'false'}
          aria-haspopup="menu"
          title={t('common.action.moreActions')}
          aria-label={t('common.action.moreActions')}
          onClick={(e) => {
            e.stopPropagation();
            setContextPoint(undefined);
            props.onToggleMenu();
          }}
        >
          <Icon name="more" />
        </button>
      </div>

      {/* Unified per-conversation quick-action menu (… / right-click), rendered in a top-level Portal */}
      <AnchoredMenuPortal
        open={props.menuOpen}
        anchorEl={moreBtnRef}
        anchorPoint={contextPoint()}
        class="session-row-more-menu"
        onClose={() => {
          setContextPoint(undefined);
          props.onCloseMenu();
        }}
      >
        <Show when={props.runtimeState === 'running' && props.onStop}>
          <button
            type="button"
            role="menuitem"
            class="nav-link danger-link"
            onClick={() => {
              props.onCloseMenu();
              props.onStop?.();
            }}
          >
            <Icon name="close" size="sm" />
            <span>{t('common.session.actionStop')}</span>
          </button>
        </Show>
        <Show when={!isSystem() && !props.session.archived}>
          <button
            type="button"
            role="menuitem"
            class={['nav-link', { 'is-pinned': props.session.pinned }]}
            onClick={togglePin}
          >
            <Icon name="pin" size="sm" filled={props.session.pinned} />
            <span>{props.session.pinned ? t('common.session.actionUnpin') : t('common.session.actionPin')}</span>
          </button>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onRename}>
            <Icon name="edit" size="sm" />
            <span>{t('common.session.actionRename')}</span>
          </button>
          <Show when={props.onRegenerateTitle}>
            <button type="button" role="menuitem" class="nav-link" onClick={props.onRegenerateTitle}>
              <Icon name="sparkles" size="sm" />
              <span>{t('common.session.actionRegenerateTitle')}</span>
            </button>
          </Show>
        </Show>
        <Show when={!isSystem() && props.canSplit && props.onOpenSplit}>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onCloseMenu();
              props.onOpenSplit?.();
            }}
          >
            <Icon name="split" size="sm" />
            <span>{t('common.session.actionSplit')}</span>
          </button>
        </Show>
        <Show when={!isSystem() && !props.session.archived && props.onCompact}>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onCloseMenu();
              props.onCompact?.();
            }}
          >
            <Icon name="layers" size="sm" />
            <span>
              {t('common.session.actionCompact')}
              {typeof contextPercent() === 'number' ? ` (${contextPercent()}%)` : ''}
            </span>
          </button>
        </Show>
        <Show when={props.onExport}>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onCloseMenu();
              props.onExport?.();
            }}
          >
            <Icon name="upload" size="sm" />
            <span>{t('common.session.actionExport')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onCloseMenu();
              props.onExport?.(true);
            }}
          >
            <Icon name="copy" size="sm" />
            <span>{t('desktop.bots.copyMarkdownTranscript')}</span>
          </button>
        </Show>
        <Show when={!isSystem() && !props.session.archived && props.onPromoteToFlow}>
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              props.onCloseMenu();
              props.onPromoteToFlow?.();
            }}
          >
            <Icon name="checklist" size="sm" />
            <span>{t('common.session.actionSaveFlow')}</span>
          </button>
        </Show>
        <div class="msg-more-divider" />
        <Show when={!isSystem() || props.session.archived}>
          <button type="button" role="menuitem" class="nav-link" disabled={rowAction.pending()} onClick={toggleArchive}>
            <Icon name={props.session.archived ? 'restore' : 'archive'} size="sm" />
            <span>
              {props.session.archived ? t('common.session.actionRestore') : t('common.session.actionArchive')}
            </span>
          </button>
        </Show>
        <button type="button" role="menuitem" class="nav-link danger-link" onClick={props.onDelete}>
          <Icon name="trash" size="sm" />
          <span>{t('common.session.actionDelete')}</span>
        </button>
      </AnchoredMenuPortal>
    </div>
  );
}

function DeleteSessionModal(props: {
  botId: string;
  session: Conversation;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { t, language } = usePreferences();
  const [deleteError, setDeleteError] = createSignal<unknown>();
  const impact = createHostQuery<{ version: number; messages: number; memoryIds: string[]; scheduleIds: string[] }>(
    'conversations.deletePreview',
    () => ({ botId: props.botId, sessionId: props.session.id }),
  );
  return (
    <Modal title={t('desktop.bots.deleteConversation')} onClose={props.onCancel}>
      <Loading active={impact.loading()} />
      <ErrorNotice error={impact.error()} onRetry={impact.refresh} />
      <Show when={impact.data()}>
        {(preview) => (
          <div class="live-form">
            <p>{t('desktop.bots.thisPermanentlyDeletesMessagesAnd')}</p>
            <p class="muted">
              {preview().messages} {t('desktop.bots.messages2')} · {preview().memoryIds.length}{' '}
              {t('desktop.base.memory')} · {preview().scheduleIds.length} {t('desktop.base.schedules')}
            </p>
            <ErrorNotice error={deleteError()} />
            <footer>
              <Action onClick={props.onCancel}>{t('desktop.base.cancel')}</Action>
              <CommandButton
                primary
                suppressInlineError
                onError={setDeleteError}
                action="conversations.delete"
                label={t('desktop.bots.deleteConversation')}
                input={() => ({
                  botId: props.botId,
                  sessionId: props.session.id,
                  expectedVersion: preview().version,
                  confirmed: true,
                  confirmedHighRisk: true,
                })}
                onSuccess={props.onDelete}
              />
            </footer>
          </div>
        )}
      </Show>
    </Modal>
  );
}
