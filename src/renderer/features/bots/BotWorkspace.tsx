import { createSignal, For, Show } from 'solid-js';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Empty, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { ExampleSchedule } from '../operations/examples';
import { Avatar } from './Avatar';
import { BotDetails } from './BotDetails';
import type { ExampleBot } from './examples';
import './bots.css';

type Dialog = 'artifact' | 'attachments';

const plan = [
  ['planOne', 'planOneTime'],
  ['planTwo', 'planTwoTime'],
  ['planThree', 'planThreeTime'],
] as const;

export function BotWorkspace(props: { bot: ExampleBot; panel: WorkspacePanel; schedules: readonly ExampleSchedule[] }) {
  const { t, language } = usePreferences();
  const [dialog, setDialog] = createSignal<Dialog>();
  const [draftConversation, setDraftConversation] = createSignal(false);
  let draft!: HTMLTextAreaElement;
  let conversationMenu!: HTMLDivElement;

  function showConversation(isDraft: boolean) {
    if (draftConversation() !== isDraft) draft.value = '';
    setDraftConversation(isDraft);
    conversationMenu.hidePopover();
    queueMicrotask(() => draft.focus());
  }

  const atTime = () => (language() === 'zh-CN' ? props.bot.time : `${props.bot.time} AM`);

  return (
    <>
      <WorkspaceLayout
        panel={props.panel}
        name={t(props.bot.name)}
        inspectorLabel={t('details')}
        mark={<Avatar bot={props.bot} size="small" />}
        actions={
          <>
            <button
              class="icon-button outlined"
              type="button"
              popovertarget="bot-conversations"
              aria-label={t('conversations')}
              title={t('conversations')}
            >
              <Icon name="more" />
            </button>
            <div ref={conversationMenu} class="action-popover conversation-menu" id="bot-conversations" popover="auto">
              <button
                type="button"
                class="nav-link"
                aria-current={!draftConversation() ? 'true' : undefined}
                onClick={() => showConversation(false)}
              >
                <Icon name="chat" />
                <span>{t(props.bot.title)}</span>
              </button>
              <button
                type="button"
                class="nav-link"
                aria-current={draftConversation() ? 'true' : undefined}
                onClick={() => showConversation(true)}
              >
                <Icon name="plus" />
                <span>{t(draftConversation() ? 'draftConversation' : 'newConversation')}</span>
              </button>
            </div>
          </>
        }
        inspector={<BotDetails bot={props.bot} schedules={props.schedules} />}
        footer={
          <div class="composer-wrap">
            <div class="composer">
              <IconButton icon="plus" label={t('attachments')} onClick={() => setDialog('attachments')} />
              <textarea ref={draft} rows={1} aria-label={t('message')} placeholder={t('message')} />
              <IconButton class="send-button" icon="send" label={t('send')} disabled />
            </div>
          </div>
        }
      >
        <Show when={!draftConversation()} fallback={<Empty icon="chat" label={t('noConversation')} />}>
          <div class="transcript">
            <div class="message-date">{t('today')}</div>
            <div class="message-user">
              <span class="sr-only">{t('user')}</span>
              <p>{t(props.bot.prompt)}</p>
            </div>
            <article class="message-bot">
              <div class="message-copy">
                <div class="message-author">
                  <Avatar bot={props.bot} size="small" />
                  <strong>{t(props.bot.name)}</strong>
                  <time>{atTime()}</time>
                </div>
                <p>{t(props.bot.reply)}</p>
                <Show when={props.bot.id === 'harbor'}>
                  <section class="plan">
                    <h2>{t('planTitle')}</h2>
                    <ul>
                      <For each={plan}>
                        {([item, day]) => (
                          <li>
                            <span class="plan-item">
                              <span class="plan-check" aria-hidden="true" />
                              {t(item)}
                            </span>
                            <span>{t(day)}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                  <button class="file-link" type="button" onClick={() => setDialog('artifact')}>
                    <span class="file-mark">
                      <Icon name="file" />
                    </span>
                    <span class="entry-copy">
                      <strong>{t('briefFile')}</strong>
                      <span>{t('markdown')}</span>
                    </span>
                    <Icon name="next" />
                  </button>
                </Show>
              </div>
            </article>
          </div>
        </Show>
      </WorkspaceLayout>
      <Show when={dialog() === 'artifact'}>
        <Modal title={t('briefFile')} onClose={() => setDialog(undefined)}>
          <div class="artifact-copy">
            <p class="preview-label">{t('exampleOutput')}</p>
            <h2>{t('brief')}</h2>
            <ul>
              <For each={plan}>{([item]) => <li>{t(item)}</li>}</For>
            </ul>
          </div>
        </Modal>
      </Show>
      <Show when={dialog() === 'attachments'}>
        <Modal title={t('attachments')} onClose={() => setDialog(undefined)}>
          <Empty icon="attachment" compact label={t('unavailable')} />
        </Modal>
      </Show>
    </>
  );
}
