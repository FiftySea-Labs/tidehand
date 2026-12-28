import { usePreferences } from '../../i18n/preferences';

/**
 * Quiet L1 hairline divider rendered directly above the first unread message
 * upon opening an unread conversation.
 */
export function ChatUnreadDivider(props: { messageId: string }) {
  const { t } = usePreferences();
  return (
    <div
      class="chat-unread-divider"
      data-unread-anchor={props.messageId}
      role="separator"
      aria-label={t('common.chat.unreadDivider')}
    >
      <span>{t('common.chat.unreadDivider')}</span>
    </div>
  );
}
