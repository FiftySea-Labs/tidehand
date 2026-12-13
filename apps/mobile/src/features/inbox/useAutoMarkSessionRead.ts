import { useEffect } from 'react';
import { shouldAutoMarkSessionRead } from './unreadSyncHelpers';
import { useAppIsActive } from './useAppIsActive';

/**
 * Automatically marks a BOT or Group Chat session read when the screen is active in the
 * foreground (`AppState === 'active'`), navigation-focused, and online.
 */
export function useAutoMarkSessionRead(params: {
  isFocused: boolean;
  online: boolean;
  entityId: string | undefined;
  sessionId: string | undefined;
  session: Parameters<typeof shouldAutoMarkSessionRead>[0];
  markRead: (entityId: string, sessionId: string) => Promise<void> | void;
}): void {
  const appIsActive = useAppIsActive();
  const shouldMark = shouldAutoMarkSessionRead(params.session);
  const { isFocused, online, entityId, sessionId, markRead } = params;

  useEffect(() => {
    if (!appIsActive || !isFocused || !online || !entityId || !sessionId || !shouldMark) return;
    void markRead(entityId, sessionId);
  }, [appIsActive, entityId, isFocused, markRead, online, sessionId, shouldMark]);
}
