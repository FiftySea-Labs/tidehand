import { useKeyCommand } from '../keyboard/useKeyCommand';
import type { MobileChatNavController } from '../bots/useMobileChatNavigation';

export interface UseGroupChatKeyCommandsOptions {
  isFocused: boolean;
  anyModalOpen: boolean;
  writable: boolean;
  sending: boolean;
  composerFocused: boolean;
  decodedId: string;
  hasDraftOrRefs: boolean;
  chatNav: MobileChatNavController;
  onSend: () => void;
  onCreateSession: () => void;
}

/**
 * Registers hardware keyboard shortcuts (Send, New Session, Turn Navigation,
 * Outline Toggle) for Multi-BOT Group Chats, mirroring `useBotChatKeyCommands`.
 */
export function useGroupChatKeyCommands(options: UseGroupChatKeyCommandsOptions): void {
  const {
    isFocused,
    anyModalOpen,
    writable,
    sending,
    composerFocused,
    decodedId,
    hasDraftOrRefs,
    chatNav,
    onSend,
    onCreateSession,
  } = options;

  useKeyCommand(
    'send',
    () => {
      if (!isFocused || anyModalOpen || !writable || sending || !hasDraftOrRefs) return false;
      onSend();
      return true;
    },
    isFocused && !anyModalOpen && writable,
  );

  useKeyCommand(
    'newSession',
    () => {
      if (!isFocused || anyModalOpen || !writable || !decodedId) return false;
      onCreateSession();
      return true;
    },
    isFocused && !anyModalOpen && writable,
  );

  useKeyCommand(
    'prevTurn',
    () => {
      if (!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) return false;
      return chatNav.stepTurn(-1);
    },
    isFocused && !anyModalOpen && !composerFocused,
  );

  useKeyCommand(
    'nextTurn',
    () => {
      if (!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) return false;
      return chatNav.stepTurn(1);
    },
    isFocused && !anyModalOpen && !composerFocused,
  );

  useKeyCommand(
    'toggleOutline',
    () => {
      if (!isFocused || anyModalOpen) return false;
      chatNav.toggleSheet();
      return true;
    },
    isFocused && !anyModalOpen,
  );
}
