import { useEffect } from 'react';
import { useAppLockLocked } from '../../components/AppLockGate';
import { shouldAutoMarkSessionRead } from './unreadSyncHelpers';
import { useAppIsActive } from './useAppIsActive';

/**
 * Automatically marks a BOT or Group Chat session read when the screen is active in the
 * foreground (`AppState === 'active'`), unlocked (biometric AppLock veil dismissed),
 * navigation-focused, and online.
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
  const appLocked = useAppLockLocked();
  const shouldMark = shouldAutoMarkSessionRead(params.session);
  const { isFocused, online, entityId, sessionId, markRead } = params;

  useEffect(() => {
    if (!appIsActive || appLocked || !isFocused || !online || !entityId || !sessionId || !shouldMark) return;
    void markRead(entityId, sessionId);
  }, [appIsActive, appLocked, entityId, isFocused, markRead, online, sessionId, shouldMark]);
}
