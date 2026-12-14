import { useCallback, useState } from 'react';
import type React from 'react';
import type { TextInput } from 'react-native';
import type { BotChatComposerQuote } from '../../components/bot-chat/BotChatComposerAttachmentsBar';
import { getCachedAttachmentThumbnailUri, isImageAttachment } from '../../components/ChatAttachmentGallery';
import { useRetainedModalValue } from '../../components/SafeModal';
import type { MobileLanguage } from '../../i18n';
import type { useMobileComposerKit } from '../composer/useMobileComposerKit';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileChatMessage } from './botChatStore';

export interface UseBotMessageRowActionsOptions {
  botId: string | undefined;
  resolvedSessionId: string | undefined;
  activeHostId: string | undefined;
  language: MobileLanguage;
  inputRef: React.RefObject<TextInput | null>;
  setQuotedMessage: React.Dispatch<React.SetStateAction<BotChatComposerQuote | null>>;
  setEditingMessageId: React.Dispatch<React.SetStateAction<string | null>>;
  restoreComposerState: ReturnType<typeof useMobileComposerKit>['restoreComposerState'];
  retryBotMessage: (botId: string, sessionId: string, messageId: string, runId: string) => Promise<unknown>;
  flashNotice: (text: string) => void;
}

/**
 * Encapsulates settled message action callbacks (Quote reply, Edit & resend,
 * Regenerate, and More overflow sheet state) for the 1:1 BOT chat screen.
 */
export function useBotMessageRowActions(options: UseBotMessageRowActionsOptions) {
  const {
    botId,
    resolvedSessionId,
    activeHostId,
    language,
    inputRef,
    setQuotedMessage,
    setEditingMessageId,
    restoreComposerState,
    retryBotMessage,
    flashNotice,
  } = options;

  const [actionMenuMsg, setActionMenuMsg] = useState<MobileChatMessage | null>(null);
  const [retainedActionMenuMsg, clearRetainedActionMenuMsg] = useRetainedModalValue(actionMenuMsg);

  const handleQuoteMessage = useCallback(
    (msg: MobileChatMessage) => {
      const firstImg = msg.attachments?.find((a) => isImageAttachment(a));
      const cachedImgUri = firstImg
        ? (firstImg.localUri ?? getCachedAttachmentThumbnailUri(firstImg.id, activeHostId))
        : undefined;
      setEditingMessageId(null);
      setQuotedMessage({
        id: msg.id,
        text: msg.text,
        ...(cachedImgUri ? { imageUri: cachedImgUri } : {}),
        ...(firstImg ? { imageName: firstImg.name } : {}),
      });
      inputRef.current?.focus();
    },
    [activeHostId, inputRef, setEditingMessageId, setQuotedMessage],
  );

  const handleEditMessage = useCallback(
    (msg: MobileChatMessage) => {
      setQuotedMessage(null);
      setEditingMessageId(msg.id);
      restoreComposerState(msg.text, [], []);
      inputRef.current?.focus();
    },
    [inputRef, restoreComposerState, setEditingMessageId, setQuotedMessage],
  );

  const handleRegenerateMessage = useCallback(
    (msg: MobileChatMessage) => {
      if (!botId || !resolvedSessionId || !msg.runId) return;
      void retryBotMessage(botId, resolvedSessionId, msg.id, msg.runId).catch((err) =>
        flashNotice(formatRemoteErrorMessage(err, language)),
      );
    },
    [botId, flashNotice, language, resolvedSessionId, retryBotMessage],
  );

  const handleOpenMessageMore = useCallback((msg: MobileChatMessage) => {
    setActionMenuMsg(msg);
  }, []);

  return {
    actionMenuMsg,
    setActionMenuMsg,
    retainedActionMenuMsg,
    clearRetainedActionMenuMsg,
    handleQuoteMessage,
    handleEditMessage,
    handleRegenerateMessage,
    handleOpenMessageMore,
  };
}
