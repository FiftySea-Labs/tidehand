import type { ConnectionState } from './recovery';
import { isDirectTransportMode, type TransportMode } from './transport';

export type ConnectionIndicatorStatus = 'disconnected' | 'connecting' | 'lan' | 'relay';
export type ConnectionIndicatorTone = 'neutral' | 'warning' | 'success' | 'info';

export interface ConnectionIndicator {
  readonly status: ConnectionIndicatorStatus;
  readonly tone: ConnectionIndicatorTone;
  readonly pulse: boolean;
}

const INDICATOR_DISCONNECTED: ConnectionIndicator = {
  status: 'disconnected',
  tone: 'neutral',
  pulse: false,
};

const INDICATOR_CONNECTING: ConnectionIndicator = {
  status: 'connecting',
  tone: 'warning',
  pulse: true,
};

const INDICATOR_LAN: ConnectionIndicator = {
  status: 'lan',
  tone: 'success',
  pulse: false,
};

const INDICATOR_RELAY: ConnectionIndicator = {
  status: 'relay',
  tone: 'info',
  pulse: false,
};

export interface ResolveClientConnectionIndicatorOptions {
  readonly quietFallbackRoute?: TransportMode | null;
}

/**
 * Resolves a client-side remote `ConnectionState` into the unified 4-state
 * visual indicator contract shared by Desktop and Mobile:
 * - gray (static)   -> disconnected
 * - yellow (pulse)  -> connecting / reconnecting
 * - green (static)  -> LAN / direct overlay connected
 * - blue (static)   -> relay connected
 */
export function resolveClientConnectionIndicator(
  state: ConnectionState | null | undefined,
  options?: ResolveClientConnectionIndicatorOptions,
): ConnectionIndicator {
  if (!state) return INDICATOR_DISCONNECTED;
  if (state.kind === 'online') {
    return isDirectTransportMode(state.route) ? INDICATOR_LAN : INDICATOR_RELAY;
  }
  if (state.kind === 'connecting' || state.kind === 'reconnecting') {
    if (options?.quietFallbackRoute && state.attempt <= 1) {
      return isDirectTransportMode(options.quietFallbackRoute) ? INDICATOR_LAN : INDICATOR_RELAY;
    }
    return INDICATOR_CONNECTING;
  }
  return INDICATOR_DISCONNECTED;
}

/**
 * Resolves an individual remote peer connection (such as a paired device on the
 * host side) into the unified 4-state visual indicator contract.
 */
export function resolveRouteConnectionIndicator(
  connected: boolean,
  route?: TransportMode | null,
  connecting = false,
): ConnectionIndicator {
  if (connecting) return INDICATOR_CONNECTING;
  if (!connected) return INDICATOR_DISCONNECTED;
  if (route && !isDirectTransportMode(route)) return INDICATOR_RELAY;
  return INDICATOR_LAN;
}

/**
 * Resolves Desktop Host Mode service state into the unified 4-state visual
 * indicator contract.
 */
export function resolveHostServiceIndicator(input: {
  enabled: boolean;
  lanListening: boolean;
  relayStatus: 'stopped' | 'connecting' | 'online' | 'error';
}): ConnectionIndicator {
  if (!input.enabled) return INDICATOR_DISCONNECTED;
  if (input.relayStatus === 'online') return INDICATOR_RELAY;
  if (input.relayStatus === 'connecting') return INDICATOR_CONNECTING;
  if (input.lanListening) return INDICATOR_LAN;
  return INDICATOR_DISCONNECTED;
}
