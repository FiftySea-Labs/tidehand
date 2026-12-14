import { useEffect, useState } from 'react';
import { getEffectiveAppState, subscribeEffectiveAppState } from '../../context/remote-app/appForegroundState';
import { isForegroundAppState } from './inboxListHelpers';

/**
 * Tracks whether the mobile app is currently active in the foreground (`effectiveAppState === 'active'`).
 * Consumes `appForegroundState` so iOS UIScene foreground reconciliation heals stuck `'background'` states
 * while still preventing backgrounded or locked chat screens from silently marking replies as read.
 */
export function useAppIsActive(): boolean {
  const [active, setActive] = useState<boolean>(() => isForegroundAppState(getEffectiveAppState()));

  useEffect(() => {
    setActive(isForegroundAppState(getEffectiveAppState()));
    return subscribeEffectiveAppState((nextState) => {
      setActive(isForegroundAppState(nextState));
    });
  }, []);

  return active;
}
