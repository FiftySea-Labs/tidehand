/**
 * Pure Layer B health signal helpers for TideHand Mobile.
 * Maps startup latency and remote host connection outcomes into strictly
 * allowlisted `@tidehand/telemetry` events with zero PII or hostnames.
 */

import type { TelemetryEvent } from '@tidehand/telemetry';

export function mapMobileNetworkType(kind: string | undefined): 'wifi' | 'cellular' | 'offline' | 'unknown' {
  if (kind === 'wifi') return 'wifi';
  if (kind === 'cellular') return 'cellular';
  if (kind === 'offline' || kind === 'none') return 'offline';
  return 'unknown';
}

export function classifyMobileConnectError(error: unknown): {
  failStage: 'dns' | 'ws' | 'auth' | 'e2ee' | 'timeout' | 'unknown';
  failCode: string;
} {
  const detailsReason =
    error &&
    typeof error === 'object' &&
    'details' in error &&
    (error as { details?: { reason?: unknown } }).details &&
    typeof (error as { details?: { reason?: unknown } }).details?.reason === 'string'
      ? String((error as { details: { reason: string } }).details.reason)
      : '';
  const raw =
    error instanceof Error
      ? `${error.name} ${error.message} ${detailsReason}`
      : typeof error === 'string'
        ? error
        : detailsReason;
  const upper = raw.toUpperCase();
  if (upper.includes('DNS') || upper.includes('ENOTFOUND')) {
    return { failStage: 'dns', failCode: 'remote/DNS_FAILED' };
  }
  if (upper.includes('TIMEOUT') || upper.includes('TIMEDOUT') || upper.includes('ABORT')) {
    return { failStage: 'timeout', failCode: 'remote/CONNECT_TIMEOUT' };
  }
  if (
    upper.includes('401') ||
    upper.includes('403') ||
    upper.includes('UNAUTHORIZED') ||
    upper.includes('REVOKED') ||
    upper.includes('AUTH_REJECTED')
  ) {
    return { failStage: 'auth', failCode: 'remote/AUTH_REJECTED' };
  }
  if (
    upper.includes('HANDSHAKE') ||
    upper.includes('DECRYPT') ||
    upper.includes('SIGNATURE') ||
    upper.includes('E2EE')
  ) {
    return { failStage: 'e2ee', failCode: 'remote/E2EE_HANDSHAKE_FAILED' };
  }
  if (upper.includes('RATE_LIMITED') || upper.includes('429')) {
    return { failStage: 'ws', failCode: 'remote/RATE_LIMITED' };
  }
  if (upper.includes('TLS_FAILED') || upper.includes('PROXY_OR_GATEWAY') || upper.includes('HTTP_UPGRADE_REJECTED')) {
    return { failStage: 'ws', failCode: 'remote/WS_FAILED' };
  }
  if (upper.includes('WS') || upper.includes('SOCKET') || upper.includes('NETWORK')) {
    return { failStage: 'ws', failCode: 'remote/WS_FAILED' };
  }
  return { failStage: 'unknown', failCode: 'remote/CONNECT_FAILED' };
}

export function buildMobileStartupEvent(readyMs: number, nowMs: number = Date.now()): TelemetryEvent {
  return {
    name: 'health_startup',
    ts: nowMs,
    props: {
      startKind: 'cold',
      readyMs: Math.max(0, Math.round(readyMs)),
      rosetta: false,
    },
  };
}

export function buildMobileRemoteConnectEvent(
  input: {
    route: 'lan' | 'overlay' | 'relay' | 'none';
    outcome: 'connected' | 'failed';
    isReconnect: boolean;
    totalMs: number;
    networkKind?: string;
    error?: unknown;
  },
  nowMs: number = Date.now(),
): TelemetryEvent {
  const failure = input.outcome === 'failed' ? classifyMobileConnectError(input.error) : undefined;
  return {
    name: 'health_remote_connect',
    ts: nowMs,
    props: {
      route: input.route,
      outcome: input.outcome,
      isReconnect: input.isReconnect,
      totalMs: Math.max(0, Math.round(input.totalMs)),
      networkType: mapMobileNetworkType(input.networkKind),
      ...(failure ? { failStage: failure.failStage, failCode: failure.failCode } : {}),
    },
  };
}
