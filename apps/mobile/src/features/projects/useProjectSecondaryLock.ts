import * as LocalAuthentication from 'expo-local-authentication';
import { useCallback, useEffect, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useAppLockLocked } from '../../components/AppLockGate';

// Process-scoped in-memory set of unlocked secondary-locked project IDs.
// Automatically wiped whenever the app moves to the background or whole-app lock triggers.
const unlockedProjectIds = new Set<string>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) fn();
}

export function clearMobileSecondaryProjectUnlocks(): void {
  if (unlockedProjectIds.size === 0) return;
  unlockedProjectIds.clear();
  notifyListeners();
}

export function markMobileProjectUnlocked(projectId: string): void {
  if (!projectId || unlockedProjectIds.has(projectId)) return;
  unlockedProjectIds.add(projectId);
  notifyListeners();
}

export function lockMobileProjectNow(projectId: string): void {
  if (!projectId || !unlockedProjectIds.has(projectId)) return;
  unlockedProjectIds.delete(projectId);
  notifyListeners();
}

let appStateBound = false;
function ensureAppStateListener(): void {
  if (appStateBound) return;
  appStateBound = true;
  AppState.addEventListener('change', (nextState: AppStateStatus) => {
    // Only clear per-project secondary unlocks on true background transitions (or whole-app lock).
    // Transient 'inactive' transitions (iPad Split View / Stage Manager focus shifts, iOS system
    // sheets, document scanner, photo picker, share sheet) must not re-lock and unmount active work.
    if (nextState === 'background') {
      clearMobileSecondaryProjectUnlocks();
    }
  });
}

export function useProjectSecondaryLock(params: {
  projectId: string | undefined;
  enabled: boolean;
  promptMessage: string;
  cancelLabel: string;
}) {
  const { projectId, enabled, promptMessage, cancelLabel } = params;
  const appLocked = useAppLockLocked();
  const [, setTick] = useState(0);
  const [authenticating, setAuthenticating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setErrorMessage(null);
  }, [projectId]);

  useEffect(() => {
    if (appLocked) clearMobileSecondaryProjectUnlocks();
  }, [appLocked]);

  useEffect(() => {
    ensureAppStateListener();
    const bump = () => setTick((v) => v + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);

  const locked = Boolean(enabled && projectId && !unlockedProjectIds.has(projectId));

  const unlock = useCallback(async () => {
    if (!projectId || authenticating) return false;
    setAuthenticating(true);
    setErrorMessage(null);
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage,
        cancelLabel,
        disableDeviceFallback: false,
      });
      if (result.success) {
        markMobileProjectUnlocked(projectId);
        return true;
      }
      if (result.error !== 'user_cancel' && result.error !== 'system_cancel') {
        setErrorMessage(result.error || 'Authentication failed');
      }
      return false;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setAuthenticating(false);
    }
  }, [authenticating, cancelLabel, projectId, promptMessage]);

  const lockNow = useCallback(() => {
    if (projectId) lockMobileProjectNow(projectId);
  }, [projectId]);

  return { locked, authenticating, errorMessage, unlock, lockNow };
}
