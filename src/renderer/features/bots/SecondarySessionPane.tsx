import type { Run } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import type { ModelDirectory } from '../settings/model-types';
import { EmbeddedBotChatPane } from './EmbeddedBotChatPane';
import type { AttachmentMeta, Bot, Conversation, TurnChangeSetSummary } from './live-types';

/**
 * Self-contained secondary conversation pane for wide-viewport (main area >= 1040px)
 * side-by-side comparison within the same BOT. Delegates transcript, streaming overlay,
 * approvals, and composer directly to `EmbeddedBotChatPane`.
 */
export function SecondarySessionPane(props: {
  bot: Bot;
  botsById?: ReadonlyMap<string, Bot>;
  sessionId: string;
  primarySessionId?: string;
  sessions: Conversation[];
  runs: Run[];
  models?: ModelDirectory;
  focused: boolean;
  onFocus: () => void;
  onSelectSession: (sessionId: string) => void;
  onSwapWithPrimary: () => void;
  onClose: () => void;
  onPreviewAttachment: (attachment: AttachmentMeta, annotate?: boolean) => void;
  onInspectDiff: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion: (quote?: string) => void;
  onNotice: (text: string) => void;
}) {
  const { t } = usePreferences();
  const switchableSessions = () => props.sessions.filter((s) => !s.archived && s.id !== props.primarySessionId);

  return (
    <section
      class={['bot-split-pane bot-split-secondary', { 'is-focused': props.focused }]}
      aria-label={t('desktop.bots.comparisonConversationPane')}
      onPointerDown={props.onFocus}
      onFocusIn={props.onFocus}
    >
      <div class="split-pane-head">
        <div class="split-pane-title-wrap">
          <Icon name="split" />
          <SelectMenu
            variant="ghost"
            class="split-pane-select"
            ariaLabel={t('desktop.bots.selectComparisonConversation')}
            value={props.sessionId}
            options={switchableSessions().map((item) => ({ value: item.id, label: item.title }))}
            onChange={(nextId) => props.onSelectSession(nextId)}
          />
        </div>
        <div class="split-pane-actions">
          <IconButton icon="swap" label={t('desktop.bots.swapPanes')} onClick={props.onSwapWithPrimary} />
          <IconButton icon="close" label={t('desktop.bots.closeSplitView')} onClick={props.onClose} />
        </div>
      </div>

      <EmbeddedBotChatPane
        bot={props.bot}
        botsById={props.botsById}
        sessionId={props.sessionId}
        sessions={props.sessions}
        runs={props.runs}
        models={props.models}
        compactMode
        registerGlobalJump={false}
        toastAnchorId=""
        showSpeechCollar={false}
        onSelectSession={props.onSelectSession}
        onPreviewAttachment={props.onPreviewAttachment}
        onInspectDiff={props.onInspectDiff}
        onSideQuestion={props.onSideQuestion}
        onNotice={props.onNotice}
      />
    </section>
  );
}
