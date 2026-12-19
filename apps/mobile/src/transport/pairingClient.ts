import type { PairUriPayload } from '@tidehand/remote-protocol';
import {
  executePairingSubmission as executeSharedPairingSubmission,
  executeShortCodePairingSubmission as executeSharedShortCodePairingSubmission,
} from '@tidehand/remote-client';
import { mobileCryptoProvider } from './mobileCrypto';
import { createMobileEndpointFetchResolver } from './pinnedTransport';
import type { PairedHostCredential } from './secureStore';

export interface PairingTelemetryOutcome {
  route: 'lan' | 'relay';
  method: 'qr' | 'manual';
  outcome: 'succeeded' | 'failed';
  failCode?: string;
}

type PairingTelemetryReporter = (outcome: PairingTelemetryOutcome) => void;
let pairingTelemetryReporter: PairingTelemetryReporter | null = null;

/**
 * Registers a telemetry callback without coupling portable transport code to
 * React Native / Expo runtime modules.
 */
export function registerPairingTelemetryReporter(reporter: PairingTelemetryReporter | null): void {
  pairingTelemetryReporter = reporter;
}

function safePairingFailCode(error: unknown): string {
  const code =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : error instanceof Error
        ? error.name
        : 'UNKNOWN';
  const normalized = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]/g, '_')
    .slice(0, 40);
  return `pair/${normalized || 'UNKNOWN'}`;
}

export interface ExecutePairingOptions {
  payload: PairUriPayload;
  deviceName: string;
  platform: 'ios' | 'android';
  method?: 'qr' | 'manual';
  lanTimeoutMs?: number;
  pollWaitMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onPhase?: (
    phase: 'submitting' | 'awaiting_approval',
    info: { verifyCode: string; endpoint: string; expiresAt?: number },
  ) => void;
}

/**
 * Mobile thin wrapper over `@tidehand/remote-client` dual-path QR pairing (M04 / M19).
 */
export async function executePairingSubmission(
  options: ExecutePairingOptions,
): Promise<{ credential: PairedHostCredential; verifyCode: string; pairedVia: 'lan' | 'direct' | 'relay' }> {
  const method = options.method ?? 'qr';
  const defaultRoute: 'lan' | 'relay' = options.payload.relayUrl ? 'relay' : 'lan';
  try {
    const result = await executeSharedPairingSubmission({
      crypto: mobileCryptoProvider,
      payload: options.payload,
      deviceName: options.deviceName,
      platform: options.platform,
      clientKind: 'mobile',
      lanTimeoutMs: options.lanTimeoutMs,
      pollWaitMs: options.pollWaitMs,
      maxPollAttempts: options.maxPollAttempts,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      resolveFetchForEndpoint: createMobileEndpointFetchResolver(options.fetchImpl),
      onPhase: options.onPhase,
    });
    pairingTelemetryReporter?.({
      route: result.pairedVia === 'relay' ? 'relay' : 'lan',
      method,
      outcome: 'succeeded',
    });
    return result;
  } catch (error) {
    pairingTelemetryReporter?.({
      route: defaultRoute,
      method,
      outcome: 'failed',
      failCode: safePairingFailCode(error),
    });
    throw error;
  }
}

export interface ExecuteShortCodePairingClientOptions {
  shortCode: string;
  resolveEndpoints: string[];
  deviceName: string;
  platform: 'ios' | 'android';
  lanTimeoutMs?: number;
  revealTimeoutMs?: number;
  pollWaitMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onPhase?: (
    phase: 'resolving' | 'submitting' | 'handshaking' | 'awaiting_approval',
    info: { verifyCode?: string; endpoint: string; expiresAt?: number },
  ) => void;
}

/**
 * Mobile thin wrapper over `@tidehand/remote-client` Commit-Reveal SAS short-code pairing.
 */
export async function executeShortCodePairing(
  options: ExecuteShortCodePairingClientOptions,
): Promise<{ credential: PairedHostCredential; verifyCode: string; pairedVia: 'lan' | 'direct' | 'relay' }> {
  try {
    const result = await executeSharedShortCodePairingSubmission({
      crypto: mobileCryptoProvider,
      shortCode: options.shortCode,
      resolveEndpoints: options.resolveEndpoints,
      deviceName: options.deviceName,
      platform: options.platform,
      clientKind: 'mobile',
      lanTimeoutMs: options.lanTimeoutMs,
      revealTimeoutMs: options.revealTimeoutMs,
      pollWaitMs: options.pollWaitMs,
      maxPollAttempts: options.maxPollAttempts,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      resolveFetchForEndpoint: createMobileEndpointFetchResolver(options.fetchImpl),
      onPhase: options.onPhase,
    });
    pairingTelemetryReporter?.({
      route: result.pairedVia === 'relay' ? 'relay' : 'lan',
      method: 'manual',
      outcome: 'succeeded',
    });
    return result;
  } catch (error) {
    pairingTelemetryReporter?.({
      route: 'relay',
      method: 'manual',
      outcome: 'failed',
      failCode: safePairingFailCode(error),
    });
    throw error;
  }
}
