import { createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostQuery, invoke, requestId } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Status, timestamp } from '../../ui/live';
import type { Bot, Conversation, FollowUp } from './live-types';

const OPEN_FOLLOW_UP_STATUSES = new Set(['pending', 'queued', 'awaiting', 'failed']);

/**
 * Activity panel for the BOT inspector.
 * Legacy Follow-Up creation has been retired in favor of one-shot BOT schedules;
 * existing open Follow-Up items are rendered only when present so users can close them cleanly.
 */
export function FollowUpPanel(props: { bot: Bot; session?: Conversation }) {
  const { t, language } = usePreferences();
  const [response, setResponse] = createSignal<FollowUp>();
  const items = createHostQuery<FollowUp[]>('followUps.list', () => ({ botId: props.bot.id }), true);
  const history = createHostQuery<Run[]>('runs.list', () => ({}), true);
  const openLegacyFollowUps = () => (items.data() ?? []).filter((item) => OPEN_FOLLOW_UP_STATUSES.has(item.status));
  const botActivity = () =>
    history
      .data()
      ?.filter((item) => item.request.executor.kind === 'bot' && item.request.executor.id === props.bot.id)
      .slice(0, 10) ?? [];

  return (
    <>
      <Show when={openLegacyFollowUps().length > 0}>
        <section class="detail-section">
          <h3>{t('desktop.bots.legacyFollowUps')}</h3>
          <ErrorNotice error={items.error()} onRetry={items.refresh} />
          <ul class="live-rows">
            <For each={openLegacyFollowUps()}>
              {(item) => (
                <li class="live-row">
                  <strong>{item.title}</strong>
                  <p>{item.reason}</p>
                  <Status value={item.status} />
                  <Show when={item.dueAt}>
                    <time class="muted">{timestamp(item.dueAt, language())}</time>
                  </Show>
                  <a class="text-link" href={href(`bots/${props.bot.id}/${item.sessionId}`)}>
                    {t('desktop.base.session')}
                  </a>
                  <Show when={item.runId}>
                    <a class="text-link" href={href(`runs/${item.runId}`)}>
                      {t('desktop.base.runDetails')}
                    </a>
                  </Show>
                  <div class="live-actions row-secondary">
                    <Show when={item.status === 'awaiting'}>
                      <Action onClick={() => setResponse(item)}>{t('desktop.bots.answer')}</Action>
                    </Show>
                    <CommandButton
                      action="followUps.ignore"
                      label={t('desktop.bots.ignore')}
                      input={() => ({ botId: props.bot.id, id: item.id, expectedVersion: item.version })}
                    />
                    <CommandButton
                      action="followUps.close"
                      label={t('desktop.bots.end')}
                      input={() => ({ botId: props.bot.id, id: item.id, expectedVersion: item.version })}
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <section class="detail-section">
        <h3>{t('desktop.base.activity')}</h3>
        <ErrorNotice error={history.error()} onRetry={history.refresh} />
        <Show when={botActivity().length} fallback={<p class="muted">{t('desktop.base.noActivity')}</p>}>
          <For each={botActivity()}>
            {(run) => (
              <a class="detail-row" href={href(`runs/${run.id}`)}>
                <span class="entry-copy">
                  <strong>
                    <Status value={run.status} />
                  </strong>
                  <span>{timestamp(run.createdAt, language())}</span>
                </span>
              </a>
            )}
          </For>
        </Show>
      </section>
      <Show when={response()} keyed>
        {(item) => <FollowUpResponse botId={props.bot.id} item={item} onClose={() => setResponse(undefined)} />}
      </Show>
    </>
  );
}

function FollowUpResponse(props: { botId: string; item: FollowUp; onClose: () => void }) {
  const { t } = usePreferences();
  const [body, setBody] = createSignal('');
  return (
    <Modal title={t('desktop.bots.answerFollowUp')} onClose={props.onClose}>
      <LiveForm
        disabled={!body().trim()}
        label={t('desktop.base.send')}
        onSubmit={() =>
          invoke('followUps.respond', {
            botId: props.botId,
            id: props.item.id,
            expectedVersion: props.item.version,
            requestId: requestId(),
            text: body().trim(),
          })
        }
        onSuccess={props.onClose}
      >
        <Field label={t('desktop.base.message')} required multiline value={body()} onInput={setBody} />
      </LiveForm>
    </Modal>
  );
}
