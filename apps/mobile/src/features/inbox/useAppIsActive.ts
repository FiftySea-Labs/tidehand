import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { isForegroundAppState } from './inboxListHelpers';

/**
 * Tracks whether the mobile app is currently active in the foreground (`AppState === 'active'`).
 * Prevents backgrounded or locked chat screens from silently marking newly arriving replies as read.
 */
export function useAppIsActive(): boolean {
  const [active, setActive] = useState<boolean>(() => isForegroundAppState(AppState.currentState));

  useEffect(() => {
    setActive(isForegroundAppState(AppState.currentState));
    const sub = AppState.addEventListener('change', (nextState) => {
      setActive(isForegroundAppState(nextState));
    });
    return () => sub.remove();
  }, []);

  return active;
}
