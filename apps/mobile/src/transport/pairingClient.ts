import type { PairUriPayload } from '@tidehand/remote-protocol';
import { executePairingSubmission as executeSharedPairingSubmission } from '@tidehand/remote-client';
import { mobileCryptoProvider } from './mobileCrypto';
import type { PairedHostCredential } from './secureStore';

export interface ExecutePairingOptions {
  payload: PairUriPayload;
  deviceName: string;
  platform: 'ios' | 'android';
  lanTimeoutMs?: number;
  pollWaitMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onPhase?: (phase: 'submitting' | 'awaiting_approval', info: { verifyCode: string; endpoint: string }) => void;
}

/**
 * Mobile thin wrapper over `@tidehand/remote-client` dual-path QR pairing (M04 / M19).
 */
export async function executePairingSubmission(
  options: ExecutePairingOptions,
): Promise<{ credential: PairedHostCredential; verifyCode: string; pairedVia: 'lan' | 'direct' | 'relay' }> {
  return executeSharedPairingSubmission({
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
    onPhase: options.onPhase,
  });
}
