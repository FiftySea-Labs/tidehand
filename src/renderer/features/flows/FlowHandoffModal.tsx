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
  const { i18nT } = usePreferences();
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
    <Modal title={i18nT('desktop.flows.continueInConversation')} onClose={props.onClose}>
      <Loading active={bots.loading()} />
      <ErrorNotice error={bots.error() ?? groupChats.error()} onRetry={bots.refresh} />
      <Show
        when={activeBots().length > 0 || activeGroups().length > 0}
        fallback={
          <Show when={!bots.loading()}>
            <p class="muted">
              {i18nT('desktop.flows.createAnActiveBotFirst')}
            </p>
          </Show>
        }
      >
        <LiveForm
          label={i18nT('desktop.flows.handoffOpen')}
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
            {i18nT('desktop.flows.bringsThisRunsGoalRedacted')}
          </p>
          <Show when={activeGroups().length > 0 && activeBots().length > 0}>
            <ChoiceGroup<'bot' | 'group'>
              label={i18nT('desktop.flows.destination')}
              value={targetKind()}
              items={[
                { value: 'bot', label: i18nT('domain.nav.bot') },
                { value: 'group', label: i18nT('desktop.bots.groupChat') },
              ]}
              onChange={setTargetKind}
            />
          </Show>
          <Show
            when={targetKind() === 'group'}
            fallback={
              <SelectField
                label={i18nT('desktop.flows.targetBot')}
                required
                value={botId()}
                items={activeBots().map((bot) => ({ value: bot.id, label: bot.name }))}
                onChange={setBotId}
              />
            }
          >
            <SelectField
              label={i18nT('desktop.flows.targetGroupChat')}
              required
              value={groupChatId()}
              items={activeGroups().map((gc) => ({ value: gc.id, label: gc.name }))}
              onChange={setGroupChatId}
            />
          </Show>
          <ChoiceGroup<'new' | 'latest'>
            label={i18nT('desktop.flows.conversation')}
            value={sessionMode()}
            items={[
              { value: 'new', label: i18nT('desktop.flows.newConversation') },
              { value: 'latest', label: i18nT('desktop.flows.latestConversation') },
            ]}
            onChange={setSessionMode}
          />
          <Field
            label={i18nT('desktop.flows.followUpQuestionOptional')}
            multiline
            value={note()}
            onInput={setNote}
          />
        </LiveForm>
      </Show>
    </Modal>
  );
}
