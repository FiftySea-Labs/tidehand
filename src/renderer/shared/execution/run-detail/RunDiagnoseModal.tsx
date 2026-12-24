import { createEffect, createSignal, Show } from 'solid-js';
import type { Bot } from '../../../features/bots/live-types';
import { createHostQuery } from '../../../app/host';
import { go } from '../../../app/navigation';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../../ui/components';
import { ErrorNotice, Loading, SelectField } from '../../../ui/live';
import { stageBotDraft } from './run-detail-utils';

/**
 * Lets the user pick an active BOT and session mode, then stages a redacted failure
 * diagnosis prompt into that BOT's composer so the user can review before sending.
 */
export function RunDiagnoseModal(props: { defaultBotId?: string; prompt: string; onClose: () => void }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}));
  const activeBots = () => (bots.data() ?? []).filter((b) => !b.archived);
  const [botId, setBotId] = createSignal(props.defaultBotId ?? '');
  const [sessionMode, setSessionMode] = createSignal<'new' | 'latest'>('new');

  createEffect(
    () => activeBots(),
    (list) => {
      if (!list.length) return;
      if (!botId() || !list.some((b) => b.id === botId())) {
        const preferred = props.defaultBotId && list.find((b) => b.id === props.defaultBotId);
        setBotId(preferred ? preferred.id : list[0]!.id);
      }
    },
  );

  function openInComposer() {
    const target = botId();
    if (!target) return;
    stageBotDraft(target, props.prompt, remote.activeHost()?.hostId ?? 'local');
    props.onClose();
    go(sessionMode() === 'new' ? `bots/${target}/new` : `bots/${target}`);
  }

  return (
    <Modal title={t('desktop.operations.diagnoseModalTitle')} onClose={props.onClose}>
      <Loading active={bots.loading()} />
      <ErrorNotice error={bots.error()} onRetry={bots.refresh} />
      <Show
        when={activeBots().length > 0}
        fallback={
          <Show when={!bots.loading()}>
            <p class="muted">{t('desktop.flows.createAnActiveBotFirst')}</p>
          </Show>
        }
      >
        <div class="live-stack">
          <p class="muted">{t('desktop.operations.diagnoseModalHint')}</p>
          <SelectField
            label={t('desktop.flows.targetBot')}
            required
            value={botId()}
            items={activeBots().map((b) => ({ value: b.id, label: b.name }))}
            onChange={setBotId}
          />
          <ChoiceGroup<'new' | 'latest'>
            label={t('desktop.flows.conversation')}
            value={sessionMode()}
            items={[
              { value: 'new', label: t('desktop.flows.newConversation') },
              { value: 'latest', label: t('desktop.flows.latestConversation') },
            ]}
            onChange={setSessionMode}
          />
          <pre class="run-code-mini run-code-bounded">{props.prompt}</pre>
          <div class="actions" style={{ 'justify-content': 'flex-end' }}>
            <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
            <Action primary icon="chat" disabled={!botId()} onClick={openInComposer}>
              {t('desktop.operations.openComposer')}
            </Action>
          </div>
        </div>
      </Show>
    </Modal>
  );
}
