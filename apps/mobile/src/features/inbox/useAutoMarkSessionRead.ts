import { useEffect } from 'react';
import { useAppLockLocked } from '../../components/AppLockGate';
import { shouldAutoMarkSessionRead } from './unreadSyncHelpers';
import { useAppIsActive } from './useAppIsActive';

/**
 * Automatically marks a BOT or Group Chat session read when the screen is active in the
 * foreground (`AppState === 'active'`), unlocked (biometric AppLock veil dismissed),
 * and navigation-focused. Works both online and offline (via durable read queue).
 */
export function useAutoMarkSessionRead(params: {
  isFocused: boolean;
  online?: boolean;
  entityId: string | undefined;
  sessionId: string | undefined;
  session: Parameters<typeof shouldAutoMarkSessionRead>[0];
  markRead: (entityId: string, sessionId: string) => Promise<void> | void;
}): void {
  const appIsActive = useAppIsActive();
  const appLocked = useAppLockLocked();
  const shouldMark = shouldAutoMarkSessionRead(params.session);
  const { isFocused, entityId, sessionId, markRead } = params;

  useEffect(() => {
    if (!appIsActive || appLocked || !isFocused || !entityId || !sessionId || !shouldMark) return;
    void markRead(entityId, sessionId);
  }, [appIsActive, appLocked, entityId, isFocused, markRead, sessionId, shouldMark]);
}
