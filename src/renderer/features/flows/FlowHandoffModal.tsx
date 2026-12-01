import { createEffect, createSignal, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup, Field, Modal } from '../../ui/components';
import { ErrorNotice, LiveForm, Loading, SelectField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import type { Flow } from './live-types';

/**
 * Hands off a completed Flow run's summary, redacted inputs, and output to an active BOT
 * or multi-BOT group chat for open-ended follow-up discussion while preserving Flow's stateless boundary.
 */
export function FlowHandoffModal(props: { flow: Flow; run: Run; onClose: () => void }) {
  const { tr } = usePreferences();
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}));
  const groupChats = createHostQuery<GroupChat[]>('groupChats.list', () => ({}));
  const activeBots = () => (bots.data() ?? []).filter((bot) => !bot.archived);
  const activeGroups = () => (groupChats.data() ?? []).filter((gc) => !gc.archived);
  const [targetKind, setTargetKind] = createSignal<'bot' | 'group'>('bot');
  const [botId, setBotId] = createSignal('');
  const [groupChatId, setGroupChatId] = createSignal('');
  const [sessionMode, setSessionMode] = createSignal<'new' | 'latest'>('new');
  const [note, setNote] = createSignal('');

  createEffect(
    () => activeBots(),
    (list) => {
      if (!botId() && list.length > 0) setBotId(list[0].id);
    },
  );
  createEffect(
    () => activeGroups(),
    (list) => {
      if (!groupChatId() && list.length > 0) setGroupChatId(list[0].id);
    },
  );

  const hasTarget = () => (targetKind() === 'group' ? Boolean(groupChatId()) : Boolean(botId()));

  return (
    <Modal title={tr('Continue in conversation', '转交继续聊')} onClose={props.onClose}>
      <Loading active={bots.loading()} />
      <ErrorNotice error={bots.error() ?? groupChats.error()} onRetry={bots.refresh} />
      <Show
        when={activeBots().length > 0 || activeGroups().length > 0}
        fallback={
          <Show when={!bots.loading()}>
            <p class="muted">
              {tr(
                'Create an active BOT first to continue discussing this result.',
                '请先创建一个活跃的助手再转交继续讨论。',
              )}
            </p>
          </Show>
        }
      >
        <LiveForm
          label={tr('Handoff & open', '转交并打开对话')}
          disabled={!hasTarget()}
          onSubmit={() =>
            invoke<{ targetKind?: 'bot' | 'group'; botId?: string; groupChatId?: string; sessionId: string }>(
              'flows.handoffToBot',
              {
                runId: props.run.id,
                targetKind: targetKind(),
                ...(targetKind() === 'group' ? { groupChatId: groupChatId() } : { botId: botId() }),
                sessionMode: sessionMode(),
                requestId: requestId(),
                ...(note().trim() ? { note: note().trim() } : {}),
              },
            )
          }
          onSuccess={(res) => {
            const target = res as {
              targetKind?: 'bot' | 'group';
              botId?: string;
              groupChatId?: string;
              sessionId?: string;
            };
            props.onClose();
            refreshHostViews();
            if (target.targetKind === 'group' && target.groupChatId) {
              go(
                target.sessionId ? `groups/${target.groupChatId}/${target.sessionId}` : `groups/${target.groupChatId}`,
              );
            } else if (target.botId) {
              go(target.sessionId ? `bots/${target.botId}/${target.sessionId}` : `bots/${target.botId}`);
            }
          }}
        >
          <p class="muted">
            {tr(
              'Brings this run’s goal, redacted inputs, and result into a conversation while keeping the Flow stateless.',
              '将携带本次运行的目标、脱敏输入与结果进入对话讨论，不会污染流程自身的独立上下文。',
            )}
          </p>
          <Show when={activeGroups().length > 0 && activeBots().length > 0}>
            <ChoiceGroup<'bot' | 'group'>
              label={tr('Destination', '转交对象类型')}
              value={targetKind()}
              items={[
                { value: 'bot', label: tr('BOT', '助手') },
                { value: 'group', label: tr('Group chat', '多助手群聊') },
              ]}
              onChange={setTargetKind}
            />
          </Show>
          <Show
            when={targetKind() === 'group'}
            fallback={
              <SelectField
                label={tr('Target BOT', '目标助手')}
                required
                value={botId()}
                items={activeBots().map((bot) => ({ value: bot.id, label: bot.name }))}
                onChange={setBotId}
              />
            }
          >
            <SelectField
              label={tr('Target group chat', '目标群聊')}
              required
              value={groupChatId()}
              items={activeGroups().map((gc) => ({ value: gc.id, label: gc.name }))}
              onChange={setGroupChatId}
            />
          </Show>
          <ChoiceGroup<'new' | 'latest'>
            label={tr('Conversation', '对话方式')}
            value={sessionMode()}
            items={[
              { value: 'new', label: tr('New conversation', '新建对话') },
              { value: 'latest', label: tr('Latest conversation', '追加到最近对话') },
            ]}
            onChange={setSessionMode}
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
