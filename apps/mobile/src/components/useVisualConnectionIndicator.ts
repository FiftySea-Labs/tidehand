import { useEffect, useState } from 'react';
import {
  type ConnectionIndicator,
  type ConnectionState,
  resolveClientConnectionIndicator,
  type TransportMode,
} from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { useHostSessionStore, type WorkspaceHydrationState } from '../stores/remoteStores';

/**
 * Returns true while transient first-attempt connect/reconnect states should stay
 * visually calm (cold-start cached grace or foreground resume from a live online host).
 */
export function isWithinQuietConnectionGrace(params: {
  state: ConnectionState | null | undefined;
  hydrationState: WorkspaceHydrationState;
  quietStartUntil: number;
  quietFallbackRoute?: TransportMode | null;
  now?: number;
}): boolean {
  const { state, hydrationState, quietStartUntil, quietFallbackRoute } = params;
  if (!state) return false;
  if (hydrationState === 'live') {
    if (!quietFallbackRoute) return false;
  } else if (hydrationState !== 'cached') {
    return false;
  }
  if (quietStartUntil <= (params.now ?? Date.now())) return false;
  return (state.kind === 'connecting' && state.attempt <= 1) || (state.kind === 'reconnecting' && state.attempt <= 1);
}

/**
 * Resolves the active host connection indicator while honoring the foreground
 * quiet grace window so brief background-to-foreground socket rebuilds do not
 * flash yellow across header dots.
 */
export function useVisualConnectionIndicator(stateOverride?: ConnectionState): ConnectionIndicator {
  const { storeState, hydrationState, quietStartUntil, quietFallbackRoute } = useHostSessionStore(
    useShallow((s) => ({
      storeState: s.connectionState,
      hydrationState: s.hydrationState,
      quietStartUntil: s.quietStartUntil,
      quietFallbackRoute: s.quietFallbackRoute,
    })),
  );
  const [quietTick, setQuietTick] = useState(0);
  const effectiveState = stateOverride ?? storeState;
  const inQuietGrace = isWithinQuietConnectionGrace({
    state: effectiveState,
    hydrationState,
    quietStartUntil,
    quietFallbackRoute,
  });

  useEffect(() => {
    if (!inQuietGrace) return;
    const remaining = Math.max(50, quietStartUntil - Date.now() + 20);
    const timer = setTimeout(() => setQuietTick((t) => t + 1), remaining);
    return () => clearTimeout(timer);
  }, [inQuietGrace, quietStartUntil, quietTick]);

  return resolveClientConnectionIndicator(effectiveState, {
    quietFallbackRoute: inQuietGrace ? quietFallbackRoute : null,
  });
}
