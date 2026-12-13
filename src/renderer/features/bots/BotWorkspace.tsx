import { createSignal, For, Show } from 'solid-js';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Empty, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { useToastBottomAnchor } from '../../ui/toast';
import type { ExampleSchedule } from '../operations/examples';
import { Avatar } from './Avatar';
import { BotDetails } from './BotDetails';
import type { ExampleBot } from './examples';
import './bots.css';

type Dialog = 'artifact' | 'attachments';

const plan = [
  ['desktop.base.planOne', 'desktop.base.planOneTime'],
  ['desktop.base.planTwo', 'desktop.base.planTwoTime'],
  ['desktop.base.planThree', 'desktop.base.planThreeTime'],
] as const;

export function BotWorkspace(props: { bot: ExampleBot; panel: WorkspacePanel; schedules: readonly ExampleSchedule[] }) {
  const { t } = usePreferences();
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

  const atTime = () => t('desktop.bots.exampleTime', { time: props.bot.time });

  return (
    <>
      <WorkspaceLayout
        panel={props.panel}
        name={t(props.bot.name)}
        inspectorLabel={t('desktop.base.details')}
        mark={<Avatar bot={props.bot} size="small" />}
        actions={
          <>
            <button
              class="icon-button outlined"
              type="button"
              popovertarget="bot-conversations"
              aria-label={t('desktop.base.conversations')}
              title={t('desktop.base.conversations')}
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
                <span>
                  {t(draftConversation() ? 'desktop.base.draftConversation' : 'desktop.base.newConversation')}
                </span>
              </button>
            </div>
          </>
        }
        inspector={<BotDetails bot={props.bot} schedules={props.schedules} />}
        footer={
          <div ref={useToastBottomAnchor('bot-workspace-composer')} class="composer-wrap">
            <div class="composer">
              <IconButton icon="plus" label={t('desktop.base.attachments')} onClick={() => setDialog('attachments')} />
              <textarea
                ref={draft}
                rows={1}
                aria-label={t('desktop.base.message')}
                placeholder={t('desktop.base.message')}
              />
              <IconButton class="send-button" icon="send" label={t('desktop.base.send')} disabled />
            </div>
          </div>
        }
      >
        <Show when={!draftConversation()} fallback={<Empty icon="chat" label={t('desktop.base.noConversation')} />}>
          <div class="transcript">
            <div class="message-date">{t('desktop.base.today')}</div>
            <div class="message-user">
              <span class="sr-only">{t('desktop.base.user')}</span>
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
                    <h2>{t('desktop.base.planTitle')}</h2>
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
                      <strong>{t('desktop.base.briefFile')}</strong>
                      <span>{t('desktop.base.markdown')}</span>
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
        <Modal title={t('desktop.base.briefFile')} onClose={() => setDialog(undefined)}>
          <div class="artifact-copy">
            <p class="preview-label">{t('desktop.base.exampleOutput')}</p>
            <h2>{t('desktop.base.brief')}</h2>
            <ul>
              <For each={plan}>{([item]) => <li>{t(item)}</li>}</For>
            </ul>
          </div>
        </Modal>
      </Show>
      <Show when={dialog() === 'attachments'}>
        <Modal title={t('desktop.base.attachments')} onClose={() => setDialog(undefined)}>
          <Empty icon="attachment" compact label={t('desktop.base.unavailable')} />
        </Modal>
      </Show>
    </>
  );
}
