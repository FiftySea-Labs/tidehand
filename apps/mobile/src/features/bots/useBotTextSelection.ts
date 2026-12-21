import { useIsFocused } from '@react-navigation/native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRetainedModalValue } from '../../components/SafeModal';
import type { MobileTextSelectionRequest } from '../../components/selection/MobileTextSelectionSheet';
import type { MobileChatMessage } from './botChatStore';

export interface UseBotTextSelectionOptions {
  botId: string | undefined;
  botName: string | undefined;
  resolvedSessionId: string | undefined;
  messages: readonly MobileChatMessage[];
  canChat: boolean;
  allowManageV1: boolean;
  resolveMessageSelectableText: (msg: MobileChatMessage) => string;
  onQuoteSelection: (msg: MobileChatMessage, excerpt: string) => void;
  queueModalAfterDismiss: (openNext: () => void) => void;
  onBlurDismissExtra?: (val: null) => void;
}

/**
 * Encapsulates free text selection sheet state, side-question modal state,
 * and excerpt quote / side-question handoff callbacks for 1:1 BOT chats.
 */
export function useBotTextSelection(options: UseBotTextSelectionOptions) {
  const {
    botId,
    botName,
    resolvedSessionId,
    messages,
    canChat,
    allowManageV1,
    resolveMessageSelectableText,
    onQuoteSelection,
    queueModalAfterDismiss,
    onBlurDismissExtra,
  } = options;
  const isFocused = useIsFocused();

  const [sideQuestionAnchor, setSideQuestionAnchor] = useState<MobileChatMessage | null>(null);
  const [sideQuestionExcerpt, setSideQuestionExcerpt] = useState<string | null>(null);
  const [sideQuestionInput, setSideQuestionInput] = useState('');
  const [sideQuestionAnswer, setSideQuestionAnswer] = useState<string | null>(null);
  const [sideQuestionBusy, setSideQuestionBusy] = useState(false);
  const [retainedSideQuestionAnchor, clearRetainedSideQuestionAnchor] = useRetainedModalValue(sideQuestionAnchor);

  const [selectionSheetRequest, setSelectionSheetRequest] = useState<MobileTextSelectionRequest | null>(null);
  const selectionSourceMsgRef = useRef<MobileChatMessage | null>(null);

  const handleOpenSelectText = useCallback(
    (msg: MobileChatMessage) => {
      const text = resolveMessageSelectableText(msg);
      if (!text.trim()) return;
      selectionSourceMsgRef.current = msg;
      setSelectionSheetRequest({
        text,
        title: msg.role === 'assistant' ? botName : undefined,
        mode: msg.role === 'assistant' ? 'markdown' : 'plain',
        surface: 'bot_chat',
        canChat,
        allowManageV1,
        hasBotAndSession: Boolean(botId && resolvedSessionId),
        sourceId: msg.id,
      });
    },
    [allowManageV1, botId, botName, canChat, resolveMessageSelectableText, resolvedSessionId],
  );

  const handleSideQuestionSelection = useCallback((msg: MobileChatMessage, excerpt: string) => {
    const clean = excerpt.trim();
    if (!clean) return;
    setSideQuestionExcerpt(clean);
    setSideQuestionInput('');
    setSideQuestionAnswer(null);
    setSideQuestionAnchor(msg);
  }, []);

  const handleQuoteSelectionExcerpt = useCallback(
    (selectedText: string, req: MobileTextSelectionRequest) => {
      const sourceMsg =
        selectionSourceMsgRef.current?.id === req.sourceId
          ? selectionSourceMsgRef.current
          : messages.find((m) => m.id === req.sourceId);
      if (!sourceMsg) return;
      queueModalAfterDismiss(() => onQuoteSelection(sourceMsg, selectedText));
    },
    [messages, onQuoteSelection, queueModalAfterDismiss],
  );

  const handleSideQuestionSelectionExcerpt = useCallback(
    (selectedText: string, req: MobileTextSelectionRequest) => {
      const sourceMsg =
        selectionSourceMsgRef.current?.id === req.sourceId
          ? selectionSourceMsgRef.current
          : messages.find((m) => m.id === req.sourceId);
      if (!sourceMsg) return;
      queueModalAfterDismiss(() => handleSideQuestionSelection(sourceMsg, selectedText));
    },
    [handleSideQuestionSelection, messages, queueModalAfterDismiss],
  );

  const closeSelectionSheet = useCallback(() => setSelectionSheetRequest(null), []);

  useEffect(() => {
    if (isFocused) return;
    setSideQuestionAnchor(null);
    setSideQuestionExcerpt(null);
    setSelectionSheetRequest(null);
    onBlurDismissExtra?.(null);
  }, [isFocused, onBlurDismissExtra]);

  return {
    sideQuestionAnchor,
    selectionSheetRequest,
    setSideQuestionAnchor,
    setSideQuestionInput,
    setSideQuestionAnswer,
    handleSideQuestionSelection,
    modalProps: {
      sideQuestionAnchor,
      retainedSideQuestionAnchor,
      setSideQuestionAnchor,
      clearRetainedSideQuestionAnchor,
      sideQuestionExcerpt,
      setSideQuestionExcerpt,
      sideQuestionInput,
      setSideQuestionInput,
      sideQuestionAnswer,
      setSideQuestionAnswer,
      sideQuestionBusy,
      setSideQuestionBusy,
      selectionSheetRequest,
      onOpenSelectText: handleOpenSelectText,
      onCloseSelectionSheet: closeSelectionSheet,
      onQuoteSelectionExcerpt: handleQuoteSelectionExcerpt,
      onSideQuestionSelectionExcerpt: handleSideQuestionSelectionExcerpt,
    },
  };
}
