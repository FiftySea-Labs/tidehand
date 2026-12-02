import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading } from '../../ui/live';
import type { Bot, Conversation, ConversationMessage } from './live-types';
import { formatCompactSessionTime, groupSessionsByRecency, type SessionRecencyBucket } from './session-grouping';

/**
 * Quiet Command Popover for switching, creating, searching, splitting, renaming,
 * archiving, exporting, and deleting conversations within a single BOT.
 */
export function SessionPopover(props: {
  bot: Bot;
  sessions: Conversation[];
  selected?: string;
  canSplit?: boolean;
  secondarySessionId?: string;
  onSelect: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onExport?: (sessionId: string) => void;
  onPromoteToFlow?: (sessionId: string) => void;
}) {
  const { t } = usePreferences();
  let wrapRef: HTMLDivElement | undefined;
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [showSystem, setShowSystem] = createSignal(false);
  const [showArchived, setShowArchived] = createSignal(false);
  const [renaming, setRenaming] = createSignal<Conversation>();
  const [titleDraft, setTitleDraft] = createSignal('');
  const [deleting, setDeleting] = createSignal<Conversation>();

  const onPointerDown = (event: PointerEvent) => {
    if (!open()) return;
    if (wrapRef && !wrapRef.contains(event.target as Node)) setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (open() && event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  onCleanup(() => {
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('keydown', onKeyDown);
  });

  const search = createHostQuery<{ session: Conversation; message?: ConversationMessage }[]>(
    'conversations.search',
    () =>
      open() && query().trim()
        ? { botId: props.bot.id, query: query().trim(), includeArchived: showArchived() }
        : undefined,
  );

  const activeChatSessions = createMemo(() =>
    props.sessions.filter((s) => !s.archived && (!s.purpose || s.purpose === 'chat')),
  );
  const groupedChatSessions = createMemo(() => groupSessionsByRecency(activeChatSessions()));
  const activeSystemSessions = createMemo(() =>
    props.sessions.filter((s) => !s.archived && Boolean(s.purpose && s.purpose !== 'chat')),
  );
  const archivedSessions = createMemo(() => props.sessions.filter((s) => s.archived));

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
    props.onSelect(sessionId);
  }

  function startRename(session: Conversation) {
    setOpen(false);
    setRenaming(session);
    setTitleDraft(session.title);
  }

  function startDelete(session: Conversation) {
    setOpen(false);
    setDeleting(session);
  }

  return (
    <div ref={wrapRef} class="session-popover-wrap">
      <button
        type="button"
        class={['icon-button outlined', { 'is-active': open() }]}
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="dialog"
        aria-label={t('desktop.base.conversations')}
        title={t('desktop.base.conversations')}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="history" />
      </button>

      <Show when={open()}>
        <div role="dialog" aria-label={t('desktop.base.conversations')} class="action-popover session-popover">
          {/* Flush top command bar: borderless search + soft-accent New button */}
          <div class="session-popover-head">
            <label class="session-popover-search">
              <Icon name="search" />
              <input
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
              disabled={props.bot.archived}
              title={t('desktop.base.newConversation')}
              onClick={() => choose('new')}
            >
              <Icon name="plus" />
              <span>{t('desktop.base.new')}</span>
            </button>
          </div>

          {/* Scrollable recency-grouped session list or live search results */}
          <div class="session-popover-list">
            <Show
              when={query().trim()}
              fallback={
                <>
                  <Show
                    when={groupedChatSessions().length}
                    fallback={<Empty icon="chat" compact label={t('desktop.base.noConversation')} />}
                  >
                    <For each={groupedChatSessions()}>
                      {(group) => (
                        <div class="session-group">
                          <div class="session-group-label">{bucketLabel(group.bucket)}</div>
                          <For each={group.items}>
                            {(item) => (
                              <SessionRow
                                botId={props.bot.id}
                                session={item}
                                current={item.id === props.selected}
                                canSplit={props.canSplit && item.id !== props.selected && !item.archived}
                                isSecondary={item.id === props.secondarySessionId}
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
                                onRename={() => startRename(item)}
                                onDelete={() => startDelete(item)}
                              />
                            )}
                          </For>
                        </div>
                      )}
                    </For>
                  </Show>

                  <Show when={activeSystemSessions().length}>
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
                            current={item.id === props.selected}
                            systemRecord
                            compactTime={formatCompactSessionTime(item.updatedAt, Date.now(), compactTimeLabels())}
                            onSelect={() => choose(item.id)}
                            onRename={() => startRename(item)}
                            onDelete={() => startDelete(item)}
                          />
                        )}
                      </For>
                    </Show>
                  </Show>

                  <Show when={archivedSessions().length}>
                    <button
                      type="button"
                      class="session-archive-toggle"
                      aria-expanded={showArchived() ? 'true' : 'false'}
                      onClick={() => setShowArchived((v) => !v)}
                    >
                      <span>
                        {t('desktop.base.archived')} ({archivedSessions().length})
                      </span>
                      <Icon name={showArchived() ? 'up' : 'down'} />
                    </button>
                    <Show when={showArchived()}>
                      <For each={archivedSessions()}>
                        {(item) => (
                          <SessionRow
                            botId={props.bot.id}
                            session={item}
                            current={item.id === props.selected}
                            compactTime={formatCompactSessionTime(item.updatedAt, Date.now(), compactTimeLabels())}
                            onSelect={() => choose(item.id)}
                            onRename={() => startRename(item)}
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
                  {(hit) => (
                    <button type="button" class="session-search-hit" onClick={() => choose(hit.session.id)}>
                      <span class="session-search-hit-head">
                        <strong>{hit.session.title}</strong>
                        <small class="session-row-time">
                          {formatCompactSessionTime(hit.session.updatedAt, Date.now(), compactTimeLabels())}
                        </small>
                      </span>
                      <Show when={hit.message}>
                        {(msg) => <small class="session-search-hit-snippet">{msg().text}</small>}
                      </Show>
                    </button>
                  )}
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
              </Show>
            </div>
          </Show>
        </div>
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
  current: boolean;
  systemRecord?: boolean;
  canSplit?: boolean;
  isSecondary?: boolean;
  compactTime: string;
  onSelect: () => void;
  onOpenSplit?: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { t } = usePreferences();
  const archiveAction = createHostAction();
  const isSystem = () =>
    props.systemRecord === true || Boolean(props.session.purpose && props.session.purpose !== 'chat');
  const sourceBadge = () => {
    if (props.session.purpose === 'schedule') return t('desktop.nav.schedule');
    if (props.session.purpose === 'call') return t('desktop.bots.delegation');
    if (props.session.purpose === 'channel') return t('desktop.bots.channel');
    return undefined;
  };

  function toggleArchive(event: MouseEvent) {
    event.stopPropagation();
    const action = props.session.archived ? 'conversations.restore' : 'conversations.archive';
    void archiveAction.execute(
      () =>
        invoke(action, {
          botId: props.botId,
          sessionId: props.session.id,
          expectedVersion: props.session.version,
        }),
      () => refreshHostViews(),
    );
  }

  return (
    <div class={['session-row', { 'is-current': props.current }]}>
      <button
        type="button"
        class="session-row-btn"
        aria-current={props.current ? 'true' : undefined}
        onClick={props.onSelect}
      >
        <Show when={props.session.purpose === 'schedule'}>
          <span class="session-row-leading-icon">
            <Icon name="clock" />
          </span>
        </Show>
        <span class="session-row-title-line">
          <Show when={props.current}>
            <span class="session-current-dot" aria-hidden="true" />
          </Show>
          <strong>{props.session.title}</strong>
          <Show when={sourceBadge()}>{(badge) => <span class="session-fork-badge">{badge()}</span>}</Show>
          <Show when={props.session.forkedFromSessionId}>
            <span class="session-fork-badge">{t('desktop.bots.fork')}</span>
          </Show>
          <Show when={props.isSecondary}>
            <span class="session-fork-badge">{t('desktop.bots.split')}</span>
          </Show>
        </span>
        <span class="session-row-time">{props.compactTime}</span>
      </button>

      {/* Hover/focus-only overlay actions — zero layout width at rest */}
      <div class="session-row-actions">
        <Show when={!isSystem() && props.canSplit && props.onOpenSplit}>
          <button
            type="button"
            class="mini-icon-btn"
            title={t('desktop.bots.openSideBySide')}
            aria-label={t('desktop.bots.openSideBySide')}
            onClick={(e) => {
              e.stopPropagation();
              props.onOpenSplit?.();
            }}
          >
            <Icon name="split" />
          </button>
        </Show>
        <Show when={!isSystem() && !props.session.archived}>
          <button
            type="button"
            class="mini-icon-btn"
            title={t('desktop.base.edit')}
            aria-label={t('desktop.base.edit')}
            onClick={(e) => {
              e.stopPropagation();
              props.onRename();
            }}
          >
            <Icon name="edit" />
          </button>
        </Show>
        <Show when={!isSystem() || props.session.archived}>
          <button
            type="button"
            class="session-row-action-chip"
            disabled={archiveAction.pending()}
            onClick={toggleArchive}
          >
            {props.session.archived ? t('common.action.restore') : t('common.action.archive')}
          </button>
        </Show>
        <Show when={props.session.archived}>
          <button
            type="button"
            class="mini-icon-btn danger"
            title={t('common.action.delete')}
            aria-label={t('common.action.delete')}
            onClick={(e) => {
              e.stopPropagation();
              props.onDelete();
            }}
          >
            <Icon name="trash" />
          </button>
        </Show>
      </div>
    </div>
  );
}

function DeleteSessionModal(props: {
  botId: string;
  session: Conversation;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { t } = usePreferences();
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
            <footer>
              <Action onClick={props.onCancel}>{t('desktop.base.cancel')}</Action>
              <CommandButton
                primary
                action="conversations.delete"
                label={t('desktop.bots.deleteConversation')}
                input={() => ({
                  botId: props.botId,
                  sessionId: props.session.id,
                  expectedVersion: preview().version,
                  confirmed: true,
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
