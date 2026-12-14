import { createSignal, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';

export type CollapsedPaste = {
  id: string;
  text: string;
  lines: number;
};

export function ComposerHelpModal(props: { open: boolean; voiceInputEnabled: boolean; onClose: () => void }) {
  const { t } = usePreferences();

  return (
    <Show when={props.open}>
      <Modal title={t('desktop.bots.commandsShortcuts')} onClose={props.onClose}>
        <dl class="help-shortcuts">
          <div>
            <dt>
              <code>/new</code>
            </dt>
            <dd>{t('desktop.bots.startANewConversation')}</dd>
          </div>
          <div>
            <dt>
              <code>/compact [focus]</code>
            </dt>
            <dd>{t('desktop.bots.compactOlderTurnsIntoA')}</dd>
          </div>
          <div>
            <dt>
              <code>/model</code>
            </dt>
            <dd>{t('desktop.bots.switchModelOrReasoningEffort')}</dd>
          </div>
          <div>
            <dt>
              <code>/plan</code>
            </dt>
            <dd>{t('desktop.bots.togglePlanModeHelp')}</dd>
          </div>
          <div>
            <dt>
              <code>/export</code>
            </dt>
            <dd>{t('desktop.bots.exportConversationToMarkdown')}</dd>
          </div>
          <div>
            <dt>
              <code>/side [question]</code>
            </dt>
            <dd>{t('desktop.bots.askAnEphemeralSideQuestion')}</dd>
          </div>
          <div>
            <dt>
              <code>/to-flow [focus]</code>
            </dt>
            <dd>{t('desktop.bots.promoteThisConversationIntoA')}</dd>
          </div>
          <div>
            <dt>
              <code>/skill</code>
            </dt>
            <dd>{t('common.composer.help.slashSkill')}</dd>
          </div>
          <div>
            <dt>
              <code>@</code>
            </dt>
            <dd>{t('common.composer.help.mentionAll')}</dd>
          </div>
          <Show when={props.voiceInputEnabled}>
            <div>
              <dt>
                <kbd>⌥Space</kbd>
              </dt>
              <dd>{t('desktop.bots.toggleVoiceDictation')}</dd>
            </div>
          </Show>
          <div>
            <dt>
              <kbd>⌘F</kbd>
            </dt>
            <dd>{t('desktop.bots.findWithinCurrentConversation')}</dd>
          </div>
          <div>
            <dt>
              <kbd>Enter</kbd> / <kbd>⇧Enter</kbd>
            </dt>
            <dd>{t('desktop.bots.sendOrInsertANewline')}</dd>
          </div>
          <div>
            <dt>
              <kbd>Tab</kbd>
            </dt>
            <dd>{t('desktop.bots.steerActiveTurnOrPrioritize')}</dd>
          </div>
          <div>
            <dt>
              <kbd>⌥↑</kbd> / <kbd>⌥↓</kbd>
            </dt>
            <dd>{t('desktop.bots.reorderFocusedQueuedMessage')}</dd>
          </div>
          <div>
            <dt>
              <kbd>↑</kbd> / <kbd>↓</kbd>
            </dt>
            <dd>{t('desktop.bots.browsePreviousMessagesWhenEmpty')}</dd>
          </div>
        </dl>
      </Modal>
    </Show>
  );
}

export function CollapsedPasteModal(props: {
  paste?: CollapsedPaste;
  onSave: (id: string, nextText: string) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.paste} keyed>
      {(paste) => {
        const [value, setValue] = createSignal(paste.text);
        return (
          <Modal title={t('desktop.bots.editPastedText')} class="modal-wide" onClose={props.onClose}>
            <div class="live-stack">
              <textarea
                class="paste-editor-area"
                rows={12}
                value={value()}
                onInput={(e) => setValue(e.currentTarget.value)}
              />
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
                <Action primary onClick={() => props.onSave(paste.id, value().trim())}>
                  {t('desktop.base.save')}
                </Action>
              </div>
            </div>
          </Modal>
        );
      }}
    </Show>
  );
}
