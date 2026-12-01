import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading, timestamp } from '../../ui/live';
import type { Bot, Conversation, ConversationMessage } from './live-types';

export function ConversationPicker(props: {
  bot: Bot;
  sessions: Conversation[];
  selected?: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { t, tr, language } = usePreferences();
  const [view, setView] = createSignal<'active' | 'archived'>('active');
  const [query, setQuery] = createSignal('');
  const [editing, setEditing] = createSignal<string>();
  const [title, setTitle] = createSignal('');
  const [deleting, setDeleting] = createSignal<Conversation>();
  const search = createHostQuery<{ session: Conversation; message?: ConversationMessage }[]>(
    'conversations.search',
    () =>
      query().trim()
        ? { botId: props.bot.id, query: query().trim(), includeArchived: view() === 'archived' }
        : undefined,
  );
  const matches = () => search.data()?.filter((item) => item.session.archived === (view() === 'archived')) ?? [];
  const visible = () =>
    props.sessions.filter(
      (session) =>
        session.archived === (view() === 'archived') &&
        session.title.toLocaleLowerCase().includes(query().trim().toLocaleLowerCase()),
    );
  return (
    <Modal title={t('conversations')} onClose={props.onClose}>
      <div class="live-stack">
        <Action icon="plus" primary disabled={props.bot.archived} onClick={() => props.onSelect('new')}>
          {t('newConversation')}
        </Action>
        <Field label={t('search')} type="search" value={query()} onInput={setQuery} />
        <ChoiceGroup
          label={t('conversations')}
          items={[
            { value: 'active', label: t('active') },
            { value: 'archived', label: t('archived') },
          ]}
          value={view()}
          onChange={setView}
        />
        <Show when={query().trim()}>
          <Loading active={search.loading()} />
          <ErrorNotice error={search.error()} onRetry={search.refresh} />
          <Show when={matches().length}>
            <ul class="live-rows">
              <For each={matches()}>
                {(item) => (
                  <li class="live-row">
                    <button type="button" class="entry session-entry" onClick={() => props.onSelect(item.session.id)}>
                      <Icon name="search" />
                      <span class="entry-copy">
                        <strong>{item.session.title}</strong>
                        <Show when={item.message}>
                          <span>{item.message?.text}</span>
                        </Show>
                      </span>
                      <Icon name="next" />
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
        <Show
          when={!query().trim() && visible().length}
          fallback={
            <Show when={!search.loading() && !matches().length}>
              <Empty icon="chat" label={t('noResults')} compact />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={visible()}>
              {(session) => (
                <li class="live-row">
                  <button
                    type="button"
                    class="entry session-entry"
                    aria-current={session.id === props.selected ? 'true' : undefined}
                    onClick={() => props.onSelect(session.id)}
                  >
                    <Icon name="chat" />
                    <span class="entry-copy">
                      <strong>{session.title}</strong>
                      <span>{timestamp(session.updatedAt, language())}</span>
                    </span>
                    <Icon name="next" />
                  </button>
                  <Show
                    when={editing() === session.id}
                    fallback={
                      <div class="live-actions row-secondary">
                        <Show when={!session.archived}>
                          <Action
                            onClick={() => {
                              setEditing(session.id);
                              setTitle(session.title);
                            }}
                          >
                            {t('edit')}
                          </Action>
                        </Show>
                        <CommandButton
                          action={session.archived ? 'conversations.restore' : 'conversations.archive'}
                          label={session.archived ? tr('Restore', '恢复') : tr('Archive', '归档')}
                          input={() => ({
                            botId: props.bot.id,
                            sessionId: session.id,
                            expectedVersion: session.version,
                          })}
                        />
                        <Show when={session.archived}>
                          <Action onClick={() => setDeleting(session)}>{tr('Delete', '删除')}</Action>
                        </Show>
                      </div>
                    }
                  >
                    <LiveForm
                      disabled={!title().trim()}
                      onSubmit={() =>
                        invoke('conversations.rename', {
                          botId: props.bot.id,
                          sessionId: session.id,
                          expectedVersion: session.version,
                          title: title().trim(),
                        })
                      }
                      onSuccess={() => setEditing(undefined)}
                    >
                      <Field label={t('name')} required value={title()} onInput={setTitle} />
                      <button type="button" class="text-link" onClick={() => setEditing(undefined)}>
                        {t('cancel')}
                      </button>
                    </LiveForm>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
      <Show when={deleting()} keyed>
        {(session) => (
          <DeleteConversation
            botId={props.bot.id}
            session={session}
            onCancel={() => setDeleting(undefined)}
            onDelete={() => {
              setDeleting(undefined);
              if (session.id === props.selected) props.onSelect('new');
            }}
          />
        )}
      </Show>
    </Modal>
  );
}

function DeleteConversation(props: {
  botId: string;
  session: Conversation;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { t, tr } = usePreferences();
  const impact = createHostQuery<{ version: number; messages: number; memoryIds: string[]; scheduleIds: string[] }>(
    'conversations.deletePreview',
    () => ({ botId: props.botId, sessionId: props.session.id }),
  );
  return (
    <Modal title={tr('Delete conversation', '删除会话')} onClose={props.onCancel}>
      <Loading active={impact.loading()} />
      <ErrorNotice error={impact.error()} onRetry={impact.refresh} />
      <Show when={impact.data()}>
        {(preview) => (
          <div class="live-stack">
            <p>
              {tr(
                'This permanently deletes messages and invalidates linked memory sources.',
                '这会永久删除消息，并让关联的记忆来源失效。',
              )}
            </p>
            <p class="muted">
              {preview().messages} {tr('messages', '条消息')} · {preview().memoryIds.length} {t('memory')} ·{' '}
              {preview().scheduleIds.length} {t('schedules')}
            </p>
            <CommandButton
              action="conversations.delete"
              label={tr('Delete conversation', '删除会话')}
              input={() => ({
                botId: props.botId,
                sessionId: props.session.id,
                expectedVersion: preview().version,
                confirmed: true,
              })}
              onSuccess={props.onDelete}
            />
          </div>
        )}
      </Show>
    </Modal>
  );
}
