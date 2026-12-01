import { createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostQuery, invoke, requestId } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, SelectField, Status, timestamp } from '../../ui/live';
import type { Bot, Conversation, FollowUp } from './live-types';

export function FollowUpPanel(props: { bot: Bot; session?: Conversation }) {
  const { t, tr, language } = usePreferences();
  const remote = useRemoteContext();
  const [editor, setEditor] = createSignal(false);
  const [response, setResponse] = createSignal<FollowUp>();
  const settings = createHostQuery<{ enabled: boolean; version?: number }>('followUps.settings', () =>
    remote.isRemote() ? undefined : { botId: props.bot.id },
  );
  const items = createHostQuery<FollowUp[]>('followUps.list', () => ({ botId: props.bot.id }), true);
  const history = createHostQuery<Run[]>('runs.list', () => ({}), true);
  const botActivity = () =>
    history
      .data()
      ?.filter((item) => item.request.executor.kind === 'bot' && item.request.executor.id === props.bot.id)
      .slice(0, 10) ?? [];

  return (
    <>
      <section class="detail-section">
        <h3>{t('followUps')}</h3>
        <ErrorNotice
          error={items.error() ?? settings.error()}
          onRetry={() => {
            items.refresh();
            settings.refresh();
          }}
        />
        <div class="live-actions">
          <Show when={settings.data()}>
            {(state) => (
              <CommandButton
                action="followUps.setEnabled"
                label={state().enabled ? tr('Pause follow-ups', '暂停跟进') : tr('Enable follow-ups', '启用跟进')}
                input={() => ({ botId: props.bot.id, enabled: !state().enabled, expectedVersion: state().version })}
              />
            )}
          </Show>
          <Show when={props.session && !props.session?.archived && !props.bot.archived}>
            <Action icon="plus" onClick={() => setEditor(true)}>
              {tr('Add follow-up', '添加跟进')}
            </Action>
          </Show>
        </div>
        <ul class="live-rows">
          <For each={items.data()}>
            {(item) => (
              <li class="live-row">
                <strong>{item.title}</strong>
                <p>{item.reason}</p>
                <Status value={item.status} />
                <Show when={item.dueAt}>
                  <time class="muted">{timestamp(item.dueAt, language())}</time>
                </Show>
                <a class="text-link" href={href(`bots/${props.bot.id}/${item.sessionId}`)}>
                  {t('session')}
                </a>
                <Show when={item.runId}>
                  <a class="text-link" href={href(`runs/${item.runId}`)}>
                    {t('runDetails')}
                  </a>
                </Show>
                <Show when={['pending', 'queued', 'awaiting', 'failed'].includes(item.status)}>
                  <div class="live-actions row-secondary">
                    <Show when={item.status === 'awaiting'}>
                      <Action onClick={() => setResponse(item)}>{tr('Answer', '回答')}</Action>
                    </Show>
                    <CommandButton
                      action="followUps.ignore"
                      label={tr('Ignore', '忽略')}
                      input={() => ({ botId: props.bot.id, id: item.id, expectedVersion: item.version })}
                    />
                    <CommandButton
                      action="followUps.close"
                      label={tr('End', '结束')}
                      input={() => ({ botId: props.bot.id, id: item.id, expectedVersion: item.version })}
                    />
                  </div>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </section>
      <section class="detail-section">
        <h3>{t('activity')}</h3>
        <ErrorNotice error={history.error()} onRetry={history.refresh} />
        <Show when={botActivity().length} fallback={<p class="muted">{t('noActivity')}</p>}>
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
      <Show when={editor() && props.session} keyed>
        {(session) => (
          <FollowUpEditor
            botId={props.bot.id}
            sessionId={session.id}
            sourceRuns={botActivity().filter((run) => run.request.target.sessionId === session.id)}
            onClose={() => setEditor(false)}
          />
        )}
      </Show>
      <Show when={response()} keyed>
        {(item) => <FollowUpResponse botId={props.bot.id} item={item} onClose={() => setResponse(undefined)} />}
      </Show>
    </>
  );
}

function FollowUpEditor(props: { botId: string; sessionId: string; sourceRuns: Run[]; onClose: () => void }) {
  const { t, tr, language } = usePreferences();
  const [title, setTitle] = createSignal('');
  const [reason, setReason] = createSignal('');
  const [condition, setCondition] = createSignal<FollowUp['condition']>('time');
  const [due, setDue] = createSignal('');
  const [sourceRunId, setSourceRunId] = createSignal('');
  return (
    <Modal title={tr('Add follow-up', '添加跟进')} onClose={props.onClose}>
      <LiveForm
        disabled={!title().trim() || (condition() === 'time' ? !due() : !sourceRunId())}
        onSubmit={() =>
          invoke('followUps.save', {
            botId: props.botId,
            sessionId: props.sessionId,
            title: title().trim(),
            reason: reason().trim(),
            condition: condition(),
            dueAt: condition() === 'time' ? new Date(due()).getTime() : undefined,
            sourceRunId: sourceRunId() || undefined,
          })
        }
        onSuccess={props.onClose}
      >
        <Field label={t('name')} required value={title()} onInput={setTitle} />
        <Field label={tr('Reason', '原因')} multiline value={reason()} onInput={setReason} />
        <SelectField
          label={t('trigger')}
          value={condition()}
          items={[
            { value: 'time', label: tr('Agreed time', '约定时间') },
            { value: 'blocked', label: tr('On a blocker', '遇到障碍') },
            { value: 'missing_input', label: tr('Missing input', '缺少输入') },
          ]}
          onChange={(value) => setCondition(value as FollowUp['condition'])}
        />
        <Show
          when={condition() === 'time'}
          fallback={
            <SelectField
              label={tr('Source run', '来源运行')}
              required
              value={sourceRunId()}
              items={[
                { value: '', label: '—' },
                ...props.sourceRuns.map((run) => ({
                  value: run.id,
                  label: timestamp(run.createdAt, language()),
                })),
              ]}
              onChange={setSourceRunId}
            />
          }
        >
          <Field label={t('time')} type="datetime-local" required value={due()} onInput={setDue} />
        </Show>
      </LiveForm>
    </Modal>
  );
}

function FollowUpResponse(props: { botId: string; item: FollowUp; onClose: () => void }) {
  const { t, tr } = usePreferences();
  const [body, setBody] = createSignal('');
  return (
    <Modal title={tr('Answer follow-up', '回答跟进')} onClose={props.onClose}>
      <LiveForm
        disabled={!body().trim()}
        label={t('send')}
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
        <Field label={t('message')} required multiline value={body()} onInput={setBody} />
      </LiveForm>
    </Modal>
  );
}
