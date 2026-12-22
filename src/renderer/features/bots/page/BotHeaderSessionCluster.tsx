import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { SessionPopover, type SessionProjectRef } from '../SessionPopover';
import type { Bot, Conversation } from '../live-types';

/**
 * Centered BOT workspace header cluster pairing the session switcher pill
 * with the dedicated 34px `squarePen` one-click "New conversation" control.
 */
export function BotHeaderSessionCluster(props: {
  bot: Bot;
  session?: Conversation;
  sessions: Conversation[];
  projects?: readonly SessionProjectRef[];
  selected?: string;
  draftSessionId?: string;
  canCreate: boolean;
  canSplit: boolean;
  secondarySessionId?: string;
  newConvTooltip: string;
  mark: JSX.Element;
  onSelect: (id: string) => void;
  onQuickNew: () => void;
  onOpenSplit: (id: string) => void;
  onStopSession: (sid: string) => void;
  onCompactSession: (sid: string) => void;
  onExport: (sid: string) => void;
  onPromoteToFlow: () => void;
}) {
  const { t } = usePreferences();
  return (
    <div class="header-session-cluster">
      <SessionPopover
        triggerVariant="titlePill"
        titleLabel={props.bot.name}
        sessionTitle={props.session?.title}
        sessionTitleSource={props.session?.titleSource}
        titleNaming={props.session?.titleNaming}
        canCreate={props.canCreate}
        mark={props.mark}
        bot={props.bot}
        sessions={props.sessions}
        projects={props.projects}
        selected={props.selected}
        draftSessionId={props.draftSessionId}
        canSplit={props.canSplit}
        secondarySessionId={props.secondarySessionId}
        onSelect={props.onSelect}
        onOpenSplit={props.onOpenSplit}
        onStopSession={props.onStopSession}
        onCompactSession={props.onCompactSession}
        onExport={props.onExport}
        onPromoteToFlow={props.onPromoteToFlow}
      />
      <Show when={props.canCreate}>
        <button
          type="button"
          class="icon-button outlined session-quick-new-btn"
          data-testid="bot-header-new-conversation"
          aria-label={t('desktop.base.newConversation')}
          title={props.newConvTooltip}
          onClick={props.onQuickNew}
        >
          <Icon name="squarePen" size="md" />
        </button>
      </Show>
    </div>
  );
}
