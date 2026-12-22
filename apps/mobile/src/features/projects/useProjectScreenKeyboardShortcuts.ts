import { hasActiveModalKeyScope } from '../keyboard/keyCommands';
import { useKeyCommand } from '../keyboard/useKeyCommand';

interface UseProjectScreenKeyboardShortcutsParams {
  isFocused: boolean;
  canChatInProject: boolean;
  useWideSplit: boolean;
  hasOpenedFile: boolean;
  onNewSession: () => void;
  onFocusFiles: () => void;
  onCloseOpenedFile: () => void;
}

/**
 * Registers hardware keyboard shortcuts (new session, focus files/search, escape)
 * for the Mobile/iPad Project detail screen while respecting active modal scopes.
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
    'escape',
    () => {
      if (hasActiveModalKeyScope()) return false;
      if (params.hasOpenedFile) {
        params.onCloseOpenedFile();
        return true;
      }
      return false;
    },
    params.isFocused && params.hasOpenedFile,
  );
}
