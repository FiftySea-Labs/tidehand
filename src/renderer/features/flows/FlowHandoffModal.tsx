import { createEffect, createSignal, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Field, Modal } from '../../ui/components';
import { ErrorNotice, LiveForm, Loading, SelectField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from './live-types';

/**
 * Hands off a completed Flow run's summary, redacted inputs, and output to an active BOT
 * for open-ended follow-up discussion while preserving Flow's stateless execution boundary.
 */
export function FlowHandoffModal(props: { flow: Flow; run: Run; onClose: () => void }) {
  const { tr } = usePreferences();
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}));
  const activeBots = () => (bots.data() ?? []).filter((bot) => !bot.archived);
  const [botId, setBotId] = createSignal('');
  const [note, setNote] = createSignal('');

  createEffect(
    () => activeBots(),
    (list) => {
      if (!botId() && list.length > 0) setBotId(list[0].id);
    },
  );

  return (
    <Modal title={tr('Continue in BOT', '转给 BOT 继续聊')} onClose={props.onClose}>
      <Loading active={bots.loading()} />
      <ErrorNotice error={bots.error()} onRetry={bots.refresh} />
      <Show
        when={activeBots().length > 0}
        fallback={
          <Show when={!bots.loading()}>
            <p class="muted">
              {tr(
                'Create an active BOT first to continue discussing this result.',
                '请先创建一个活跃的 BOT 再转交继续讨论。',
              )}
            </p>
          </Show>
        }
      >
        <LiveForm
          label={tr('Open in BOT', '转交并打开对话')}
          disabled={!botId()}
          onSubmit={() =>
            invoke<{ botId: string; sessionId: string }>('flows.handoffToBot', {
              runId: props.run.id,
              botId: botId(),
              requestId: requestId(),
              ...(note().trim() ? { note: note().trim() } : {}),
            })
          }
          onSuccess={(res) => {
            const target = res as { botId: string; sessionId: string };
            props.onClose();
            refreshHostViews();
            go(`bots/${target.botId}/${target.sessionId}`);
          }}
        >
          <p class="muted">
            {tr(
              'Starts a BOT conversation with this run’s goal, redacted inputs, and result. The Flow itself remains stateless.',
              '将携带本次运行的目标、脱敏输入与结果开启新 BOT 对话，不会污染流程自身的独立上下文。',
            )}
          </p>
          <SelectField
            label={tr('Target BOT', '目标 BOT')}
            required
            value={botId()}
            items={activeBots().map((bot) => ({ value: bot.id, label: bot.name }))}
            onChange={setBotId}
          />
          <Field
            label={tr('Follow-up question (optional)', '附言 / 想继续追问的问题（可选）')}
            multiline
            value={note()}
            onInput={setNote}
          />
        </LiveForm>
      </Show>
    </Modal>
  );
}
