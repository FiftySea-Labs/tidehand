import { useCallback, useRef, useState } from 'react';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  formatCardActionDisplayText,
  resolveUserMessageCardActionView,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import type { MobileTextSelectionRequest } from '../../components/selection/MobileTextSelectionSheet';
import type { MobileLanguage } from '../../i18n';
import type { MobileGroupMessage } from './groupChatStore';

export interface UseGroupTextSelectionOptions {
  language: MobileLanguage;
  writable: boolean;
  messages: readonly MobileGroupMessage[];
  sessionA2uiBlocks: readonly A2uiSurfaceLookupBlock[];
  onQuoteSelection: (targetMsg: MobileGroupMessage, excerpt: string) => void;
  scheduleAfterDismiss: (openNext: () => void) => void;
}

/**
 * Encapsulates free text selection sheet state and excerpt quote handoff
 * callbacks for Multi-BOT Group Chats.
 */
export function useGroupTextSelection(options: UseGroupTextSelectionOptions) {
  const { language, writable, messages, sessionA2uiBlocks, onQuoteSelection, scheduleAfterDismiss } = options;
  const [selectionSheetRequest, setSelectionSheetRequest] = useState<MobileTextSelectionRequest | null>(null);
  const selectionSourceMsgRef = useRef<MobileGroupMessage | null>(null);

  const handleOpenSelectTextMessage = useCallback(
    (targetMsg: MobileGroupMessage) => {
      const cardOpts = { ...createCardActionDisplayOptions(language), surfaceBlocks: sessionA2uiBlocks };
      const cardMeta = targetMsg.sender.kind === 'user' ? resolveUserMessageCardActionView(targetMsg, cardOpts) : null;
      const text = cardMeta ? formatCardActionDisplayText(cardMeta, cardOpts) : targetMsg.text;
      if (!text.trim()) return;
      selectionSourceMsgRef.current = targetMsg;
      setSelectionSheetRequest({
        text,
        title: targetMsg.sender.displayName,
        mode: targetMsg.sender.kind === 'bot' ? 'markdown' : 'plain',
        surface: 'group_chat',
        writable,
        sourceId: targetMsg.id,
      });
    },
    [language, sessionA2uiBlocks, writable],
  );

  const handleQuoteSelectionFromSheet = useCallback(
    (selectedText: string, req: MobileTextSelectionRequest) => {
      const sourceMsg =
        selectionSourceMsgRef.current?.id === req.sourceId
          ? selectionSourceMsgRef.current
          : messages.find((m) => m.id === req.sourceId);
      if (!sourceMsg) return;
      scheduleAfterDismiss(() => onQuoteSelection(sourceMsg, selectedText));
    },
    [messages, onQuoteSelection, scheduleAfterDismiss],
  );

  const closeSelectionSheet = useCallback(() => setSelectionSheetRequest(null), []);

  return {
    selectionSheetRequest,
    closeSelectionSheet,
    handleOpenSelectTextMessage,
    handleQuoteSelectionFromSheet,
  };
}
