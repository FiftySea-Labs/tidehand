import * as LocalAuthentication from 'expo-local-authentication';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useAppLockLocked } from '../../components/AppLockGate';
import { useHostSessionStore, type HostSessionStoreState } from '../../stores/remoteStores';
import { resolveProjectCacheFence } from './projectOfflineCache';
import { createProjectUnlocks } from './projectUnlocks';

const unlocks = createProjectUnlocks();
function scope(state: HostSessionStoreState) {
  return resolveProjectCacheFence(state.activeHost?.hostId, state.effectiveAcl);
}

function currentFence() {
  return scope(useHostSessionStore.getState());
}

function clearMobileSecondaryProjectUnlocks() {
  unlocks.clear();
}

export function isMobileProjectUnlocked(projectId: string) {
  return unlocks.has(currentFence(), projectId);
}

export function captureMobileProjectUnlock(projectId: string) {
  const ticket = unlocks.capture(currentFence(), projectId);
  return () => AppState.currentState !== 'background' && ticket.unlock(currentFence());
}

export function lockMobileProjectNow(projectId: string) {
  unlocks.lock(currentFence(), projectId);
}

let bound = false;
function ensureListeners() {
  if (bound) return;
  bound = true;
  AppState.addEventListener('change', (next) => {
    // Transient inactive states also occur while the native biometric prompt or picker is open.
    if (next === 'background') clearMobileSecondaryProjectUnlocks();
  });
  useHostSessionStore.subscribe((next, prev) => {
    if (next.activeHost === prev.activeHost && next.effectiveAcl === prev.effectiveAcl) return;
    if (JSON.stringify(scope(next)) !== JSON.stringify(scope(prev))) clearMobileSecondaryProjectUnlocks();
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
  const revision = useSyncExternalStore(unlocks.subscribe, unlocks.revision);
  const hostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  const fence = useMemo(() => resolveProjectCacheFence(hostId, acl), [hostId, acl]);
  const [authenticating, setAuthenticating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const generation = useRef(0);

  useLayoutEffect(() => {
    ensureListeners();
    if (appLocked) unlocks.clear();
    return () => {
      generation.current++;
    };
  }, [appLocked, projectId, enabled]);
  useEffect(() => {
    setErrorMessage(null);
  }, [projectId, hostId]);

  const locked = Boolean(enabled && projectId && (appLocked || !unlocks.has(fence, projectId)));
  const unlock = useCallback(async () => {
    if (!projectId || !locked || appLocked || authenticating || revision !== unlocks.revision()) return false;
    const start = generation.current;
    const ticket = unlocks.capture(fence, projectId);
    setAuthenticating(true);
    setErrorMessage(null);
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage,
        cancelLabel,
        disableDeviceFallback: false,
      });
      if (start !== generation.current || AppState.currentState === 'background' || !ticket.current(currentFence()))
        return false;
      if (result.success) return ticket.unlock(currentFence());
      if (result.error !== 'user_cancel' && result.error !== 'system_cancel') {
        setErrorMessage(result.error || 'Authentication failed');
      }
      return false;
    } catch (err) {
      if (start === generation.current && ticket.current(currentFence()))
        setErrorMessage(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setAuthenticating(false);
    }
  }, [appLocked, authenticating, cancelLabel, fence, locked, projectId, promptMessage, revision]);

  const lockNow = useCallback(() => {
    if (projectId) lockMobileProjectNow(projectId);
  }, [projectId]);

  const isCurrent = () => !appLocked && revision === unlocks.revision();
  return { locked, authenticating, errorMessage, unlock, lockNow, revision, isCurrent };
}
