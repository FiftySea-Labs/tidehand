import { hasActiveModalKeyScope } from '../keyboard/keyCommands';
import { useKeyCommand } from '../keyboard/useKeyCommand';

interface UseProjectScreenKeyboardShortcutsParams {
  isFocused: boolean;
  canChatInProject: boolean;
  useWideSplit: boolean;
  hasOpenedFile: boolean;
  canHistoryBack?: boolean;
  canHistoryForward?: boolean;
  onNewSession: () => void;
  onFocusFiles: () => void;
  onCloseOpenedFile: () => void;
  onHistoryBack?: () => void;
  onHistoryForward?: () => void;
}

/**
 * Registers hardware keyboard shortcuts (new session, focus files/search, close tab Cmd+W,
 * and document history Cmd+[ / Cmd+]) for the Mobile/iPad Project detail screen while
 * respecting active modal scopes. Never binds unmodified Escape to close the active document.
 */
export function useProjectScreenKeyboardShortcuts(params: UseProjectScreenKeyboardShortcutsParams): void {
  useKeyCommand(
    'newSession',
    () => {
      if (hasActiveModalKeyScope() || !params.canChatInProject) return false;
      params.onNewSession();
      return true;
    },
    params.isFocused,
  );

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      params.onFocusFiles();
      return true;
    },
    params.isFocused,
  );

  useKeyCommand(
    'closeDocTab',
    () => {
      if (hasActiveModalKeyScope() || !params.hasOpenedFile) return false;
      params.onCloseOpenedFile();
      return true;
    },
    params.isFocused && params.hasOpenedFile,
  );

  useKeyCommand(
    'historyBack',
    () => {
      if (hasActiveModalKeyScope() || !params.canHistoryBack || !params.onHistoryBack) return false;
      params.onHistoryBack();
      return true;
    },
    params.isFocused && Boolean(params.canHistoryBack),
  );

  useKeyCommand(
    'historyForward',
    () => {
      if (hasActiveModalKeyScope() || !params.canHistoryForward || !params.onHistoryForward) return false;
      params.onHistoryForward();
      return true;
    },
    params.isFocused && Boolean(params.canHistoryForward),
  );
}
