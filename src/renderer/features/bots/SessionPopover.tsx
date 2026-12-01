import { createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading, timestamp } from '../../ui/live';
import type { Bot, Conversation, ConversationMessage } from './live-types';

/**
 * Lightweight header popover for switching, creating, searching, renaming, archiving,
 * and deleting conversations within a single BOT without covering the full workspace.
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
  const { t, language } = usePreferences();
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

  const activeChatSessions = () => props.sessions.filter((s) => !s.archived && (!s.purpose || s.purpose === 'chat'));
  const activeSystemSessions = () =>
    props.sessions.filter((s) => !s.archived && Boolean(s.purpose && s.purpose !== 'chat'));
  const archivedSessions = () => props.sessions.filter((s) => s.archived);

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
        class="icon-button outlined"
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
          <div class="session-popover-top">
            <div class="session-popover-top-row">
              <button type="button" class="session-new-btn" disabled={props.bot.archived} onClick={() => choose('new')}>
                <Icon name="plus" />
                <span>{t('desktop.base.newConversation')}</span>
              </button>
              <Show when={props.selected && props.onPromoteToFlow && !props.bot.archived}>
                <button
                  type="button"
                  class="icon-button outlined session-export-btn"
                  title={t('desktop.bots.saveAsFlow')}
                  aria-label={t('desktop.bots.saveAsFlow')}
                  onClick={() => {
                    setOpen(false);
                    props.onPromoteToFlow?.(props.selected!);
                  }}
                >
                  <Icon name="checklist" />
                </button>
              </Show>
              <Show when={props.selected && props.onExport}>
                <button
                  type="button"
                  class="icon-button outlined session-export-btn"
                  title={t('desktop.bots.exportMarkdown')}
                  aria-label={t('desktop.bots.exportMarkdown')}
                  onClick={() => {
                    setOpen(false);
                    props.onExport?.(props.selected!);
                  }}
                >
                  <Icon name="upload" />
                </button>
              </Show>
            </div>
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={t('desktop.base.search')}
                placeholder={t('desktop.bots.searchConversations')}
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
            </label>
          </div>

          <div class="session-popover-list">
            <Show
              when={query().trim()}
              fallback={
                <>
                  <Show
                    when={activeChatSessions().length}
                    fallback={<Empty icon="chat" compact label={t('desktop.base.noConversation')} />}
                  >
                    <div class="session-group-label">{t('desktop.bots.conversations')}</div>
                    <For each={activeChatSessions()}>
                      {(item) => (
                        <SessionRow
                          botId={props.bot.id}
                          session={item}
                          current={item.id === props.selected}
                          canSplit={props.canSplit && item.id !== props.selected && !item.archived}
                          isSecondary={item.id === props.secondarySessionId}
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
                    <button type="button" class="session-row-btn" onClick={() => choose(hit.session.id)}>
                      <Icon name="search" />
                      <span class="session-row-copy">
                        <strong>{hit.session.title}</strong>
                        <Show
                          when={hit.message}
                          fallback={<small class="muted">{timestamp(hit.session.updatedAt, language())}</small>}
                        >
                          {(msg) => <small class="muted">{msg().text}</small>}
                        </Show>
                      </span>
                    </button>
                  )}
                </For>
              </Show>
            </Show>
          </div>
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
  onSelect: () => void;
  onOpenSplit?: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { t, language } = usePreferences();
  const isSystem = () =>
    props.systemRecord === true || Boolean(props.session.purpose && props.session.purpose !== 'chat');
  const sourceBadge = () => {
    if (props.session.purpose === 'schedule') return t('desktop.nav.schedule');
    if (props.session.purpose === 'call') return t('desktop.bots.delegation');
    if (props.session.purpose === 'channel') return t('desktop.bots.channel');
    return undefined;
  };
  return (
    <div class={['session-row', { 'is-current': props.current }]}>
      <button
        type="button"
        class="session-row-btn"
        aria-current={props.current ? 'true' : undefined}
        onClick={props.onSelect}
      >
        <Icon name={props.session.purpose === 'schedule' ? 'clock' : 'chat'} />
        <span class="session-row-copy">
          <span class="session-row-title-line">
            <strong>{props.session.title}</strong>
            <Show when={sourceBadge()}>{(badge) => <span class="session-fork-badge">{badge()}</span>}</Show>
            <Show when={props.session.forkedFromSessionId}>
              <span class="session-fork-badge">{t('desktop.bots.fork')}</span>
            </Show>
            <Show when={props.isSecondary}>
              <span class="session-fork-badge">{t('desktop.bots.split')}</span>
            </Show>
          </span>
          <small class="muted">{timestamp(props.session.updatedAt, language())}</small>
        </span>
      </button>
      <div class="session-row-actions">
        <Show when={!isSystem() && props.canSplit && props.onOpenSplit}>
          <button
            type="button"
            class="mini-icon-btn"
            title={t('desktop.bots.openSideBySide')}
            aria-label={t('desktop.bots.openSideBySide')}
            onClick={props.onOpenSplit}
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
            onClick={props.onRename}
          >
            <Icon name="edit" />
          </button>
        </Show>
        <Show when={!isSystem() || props.session.archived}>
          <CommandButton
            action={props.session.archived ? 'conversations.restore' : 'conversations.archive'}
            label={props.session.archived ? t('common.action.restore') : t('common.action.archive')}
            input={() => ({ botId: props.botId, sessionId: props.session.id, expectedVersion: props.session.version })}
          />
        </Show>
        <Show when={props.session.archived}>
          <button
            type="button"
            class="mini-icon-btn danger"
            title={t('common.action.delete')}
            aria-label={t('common.action.delete')}
            onClick={props.onDelete}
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
          <div class="live-stack">
            <p>{t('desktop.bots.thisPermanentlyDeletesMessagesAnd')}</p>
            <p class="muted">
              {preview().messages} {t('desktop.bots.messages2')} · {preview().memoryIds.length}{' '}
              {t('desktop.base.memory')} · {preview().scheduleIds.length} {t('desktop.base.schedules')}
            </p>
            <div class="dialog-footer-actions">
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
            </div>
          </div>
        )}
      </Show>
    </Modal>
  );
}
