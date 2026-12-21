import { useCallback, useMemo, useState } from 'react';
import type React from 'react';
import type { TextInput } from 'react-native';
import { createCardActionDisplayOptions, formatLocalizedSystemNotice, type SystemNoticePayload } from '@tidehand/i18n';
import {
  collectA2uiBlocksFromMessages,
  formatCardActionSingleLineSummary,
  resolveUserMessageCardActionView,
  resolveUserMessagePlainDisplayText,
} from '@tidehand/remote-protocol';
import type { BotChatComposerQuote } from '../../components/bot-chat/BotChatComposerAttachmentsBar';
import { getCachedAttachmentThumbnailUri, isImageAttachment } from '../../components/ChatAttachmentGallery';
import { useRetainedModalValue } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { useMobileComposerKit } from '../composer/useMobileComposerKit';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileChatMessage } from './botChatStore';
import { projectMobileBotShareMessages } from './mobileConversationShareModel';
import { useMobileConversationShare } from './useMobileConversationShare';

export interface UseBotMessageRowActionsOptions {
  botId: string | undefined;
  botName?: string;
  conversationTitle?: string;
  messages: readonly MobileChatMessage[];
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
    botName,
    conversationTitle,
    messages,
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
  const sessionA2uiBlocks = useMemo(() => collectA2uiBlocksFromMessages(messages), [messages]);

  const shareableMessages = useMemo(
    () =>
      projectMobileBotShareMessages(messages, {
        botName: botName ?? 'BOT',
        userLabel: tMobile(language, 'common.turnNav.you'),
        language,
      }),
    [botName, language, messages],
  );

  const share = useMobileConversationShare({
    messages: shareableMessages,
    conversationTitle: conversationTitle ?? botName,
    language,
    resetKey: `${botId ?? ''}:${resolvedSessionId ?? ''}`,
    onNotice: flashNotice,
  });

  const cardDisplayOpts = useMemo(
    () => ({ ...createCardActionDisplayOptions(language), surfaceBlocks: sessionA2uiBlocks }),
    [language, sessionA2uiBlocks],
  );

  const handleShareMessage = useCallback(
    (msg: MobileChatMessage) => {
      const displayText =
        msg.role === 'assistant'
          ? formatLocalizedSystemNotice(
              msg.text,
              (msg as { systemNotice?: SystemNoticePayload }).systemNotice,
              language,
            )
          : resolveUserMessagePlainDisplayText(msg, cardDisplayOpts);
      share.openShareChoice({
        id: msg.id,
        text: displayText,
        shareTitle: botName,
      });
    },
    [botName, cardDisplayOpts, language, share],
  );

  const resolveMessageSelectableText = useCallback(
    (msg: MobileChatMessage): string => {
      if (msg.role === 'assistant') {
        return formatLocalizedSystemNotice(
          msg.text,
          (msg as { systemNotice?: SystemNoticePayload }).systemNotice,
          language,
        );
      }
      return resolveUserMessagePlainDisplayText(msg, cardDisplayOpts);
    },
    [cardDisplayOpts, language],
  );

  const handleQuoteSelection = useCallback(
    (msg: MobileChatMessage, excerpt: string) => {
      const clean = excerpt.trim();
      if (!clean) return;
      setEditingMessageId(null);
      setQuotedMessage({
        id: msg.id,
        text: clean,
        isExcerpt: true,
      });
      inputRef.current?.focus();
    },
    [inputRef, setEditingMessageId, setQuotedMessage],
  );

  const handleQuoteMessage = useCallback(
    (msg: MobileChatMessage) => {
      const firstImg = msg.attachments?.find((a) => isImageAttachment(a));
      const cachedImgUri = firstImg
        ? (firstImg.localUri ?? getCachedAttachmentThumbnailUri(firstImg.id, activeHostId))
        : undefined;
      const cardMeta = msg.role === 'user' ? resolveUserMessageCardActionView(msg, cardDisplayOpts) : null;
      const quoteText = cardMeta
        ? formatCardActionSingleLineSummary(cardMeta, { ...cardDisplayOpts, includeCardTitle: true })
        : msg.text.trim()
          ? msg.text
          : (msg.location?.label ?? '');
      setEditingMessageId(null);
      setQuotedMessage({
        id: msg.id,
        text: quoteText,
        ...(cachedImgUri ? { imageUri: cachedImgUri } : {}),
        ...(firstImg ? { imageName: firstImg.name } : {}),
      });
      inputRef.current?.focus();
    },
    [activeHostId, cardDisplayOpts, inputRef, setEditingMessageId, setQuotedMessage],
  );

  const handleEditMessage = useCallback(
    (msg: MobileChatMessage) => {
      const editableText = msg.role === 'user' ? resolveUserMessagePlainDisplayText(msg, cardDisplayOpts) : msg.text;
      setQuotedMessage(null);
      setEditingMessageId(msg.id);
      restoreComposerState(editableText, [], []);
      inputRef.current?.focus();
    },
    [cardDisplayOpts, inputRef, restoreComposerState, setEditingMessageId, setQuotedMessage],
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
    resolveMessageSelectableText,
    handleQuoteMessage,
    handleQuoteSelection,
    handleEditMessage,
    handleRegenerateMessage,
    handleOpenMessageMore,
    handleShareMessage,
    share,
  };
}

export function buildBotHeaderMenuItems(options: {
  language: MobileLanguage;
  showWorkspaceFiles: boolean;
  canSwitchModel: boolean;
  onOpenInspector: () => void;
  onOpenSearch: () => void;
  onOpenFiles: () => void;
  onOpenModelPicker: () => void;
}) {
  const {
    language,
    showWorkspaceFiles,
    canSwitchModel,
    onOpenInspector,
    onOpenSearch,
    onOpenFiles,
    onOpenModelPicker,
  } = options;
  return [
    {
      key: 'inspector',
      icon: 'bots' as const,
      label: tMobile(language, 'mobile.bots.botDetailsMemory'),
      testID: 'chat.headerMenu.inspector',
      onPress: onOpenInspector,
    },
    {
      key: 'search',
      icon: 'search' as const,
      label: tMobile(language, 'mobile.bots.searchMessages'),
      testID: 'chat.headerMenu.search',
      onPress: onOpenSearch,
    },
    ...(showWorkspaceFiles
      ? [
          {
            key: 'files',
            icon: 'fileText' as const,
            label: tMobile(language, 'mobile.bots.workspaceFiles'),
            testID: 'chat.headerMenu.files',
            onPress: onOpenFiles,
          },
        ]
      : []),
    ...(canSwitchModel
      ? [
          {
            key: 'model',
            icon: 'sliders' as const,
            label: tMobile(language, 'mobile.bots.switchModel'),
            testID: 'chat.headerMenu.model',
            onPress: onOpenModelPicker,
          },
        ]
      : []),
  ];
}
