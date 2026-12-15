import { useKeyCommand } from '../keyboard/useKeyCommand';

/**
 * Registers core hardware-keyboard session shortcuts (send, search, newSession)
 * for the 1:1 BOT conversation screen.
 */
export function useBotChatKeyCommands(params: {
  isFocused: boolean;
  anyModalOpen: boolean;
  canChat: boolean;
  canSend: boolean;
  canCreateSession: boolean;
  onSend: () => void;
  onOpenSearch: () => void;
  onCreateSession: () => void;
}): void {
  const { isFocused, anyModalOpen, canChat, canSend, canCreateSession, onSend, onOpenSearch, onCreateSession } = params;

  useKeyCommand(
    'send',
    () => {
      if (!isFocused || anyModalOpen || !canChat || !canSend) return false;
      onSend();
      return true;
    },
    isFocused && !anyModalOpen && canChat && canSend,
  );

  useKeyCommand(
    'search',
    () => {
      if (!isFocused || anyModalOpen) return false;
      onOpenSearch();
      return true;
    },
    isFocused && !anyModalOpen,
  );

  useKeyCommand(
    'newSession',
    () => {
      if (!isFocused || anyModalOpen || !canCreateSession) return false;
      onCreateSession();
      return true;
    },
    isFocused && !anyModalOpen && canCreateSession,
  );
}
