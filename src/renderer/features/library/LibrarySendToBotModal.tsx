import { createEffect, createSignal, Show } from 'solid-js';
import type { LibraryItem, LibraryStageToTargetResult } from '../../../shared/library';
import { invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup, Field, Modal } from '../../ui/components';
import { LiveForm, SelectField } from '../../ui/live';
import type { Bot, Conversation } from '../bots/live-types';
import { stashComposerHandoff } from './library-helpers';

/**
 * Lets users send any Library file into an active BOT's composer draft without auto-sending.
 * Copies the verified payload under the target BOT's attachment scope via `library.stageToTarget`.
 */
export function LibrarySendToBotModal(props: { item: LibraryItem; bots: readonly Bot[]; onClose: () => void }) {
  const { t } = usePreferences();
  const activeBots = () => props.bots.filter((bot) => !bot.archived);
  const preferredBotId = () => {
    const list = activeBots();
    if (props.item.provenance.sourceKind === 'bot') {
      const match = list.find((b) => b.id === props.item.provenance.sourceId);
      if (match) return match.id;
    }
    return list[0]?.id ?? '';
  };

  const [botId, setBotId] = createSignal(preferredBotId());
  const [sessionMode, setSessionMode] = createSignal<'latest' | 'new'>('latest');
  const [note, setNote] = createSignal('');

  createEffect(
    () => preferredBotId(),
    (fallbackId) => {
      if (!botId() && fallbackId) setBotId(fallbackId);
    },
  );

  return (
    <Modal title={t('desktop.library.sendModalTitle')} onClose={props.onClose}>
      <Show when={activeBots().length > 0} fallback={<p class="muted">{t('desktop.library.noActiveBots')}</p>}>
        <LiveForm
          label={t('desktop.library.sendConfirm')}
          disabled={!botId()}
          onSubmit={async () => {
            const targetBotId = botId();
            const staged = await invoke<LibraryStageToTargetResult>('library.stageToTarget', {
              itemId: props.item.id,
              targetKind: 'bot',
              targetId: targetBotId,
            });
            let targetSessionId: string | undefined;
            if (sessionMode() === 'new') {
              const created = await invoke<Conversation>('conversations.create', {
                botId: targetBotId,
                title: props.item.name.slice(0, 48),
              });
              targetSessionId = created.id;
            }
            return { staged, targetSessionId };
          }}
          onSuccess={(res) => {
            const result = res as { staged: LibraryStageToTargetResult; targetSessionId?: string };
            stashComposerHandoff({
              botId: result.staged.targetId,
              ...(result.targetSessionId ? { sessionId: result.targetSessionId } : {}),
              attachment: result.staged.attachment,
              ...(note().trim() ? { note: note().trim() } : {}),
            });
            props.onClose();
            refreshHostViews();
            go(
              result.targetSessionId
                ? `bots/${result.staged.targetId}/${result.targetSessionId}`
                : `bots/${result.staged.targetId}`,
            );
          }}
        >
          <p class="muted">{t('desktop.library.sendModalHint')}</p>
          <SelectField
            label={t('desktop.library.targetBot')}
            required
            value={botId()}
            items={activeBots().map((bot) => ({ value: bot.id, label: bot.name }))}
            onChange={setBotId}
          />
          <ChoiceGroup<'latest' | 'new'>
            label={t('desktop.library.conversationMode')}
            value={sessionMode()}
            items={[
              { value: 'latest', label: t('desktop.library.conversationLatest') },
              { value: 'new', label: t('desktop.library.conversationNew') },
            ]}
            onChange={setSessionMode}
          />
          <Field
            label={t('desktop.library.optionalPrompt')}
            multiline
            value={note()}
            placeholder={t('desktop.library.optionalPromptPlaceholder')}
            onInput={setNote}
          />
        </LiveForm>
      </Show>
    </Modal>
  );
}
