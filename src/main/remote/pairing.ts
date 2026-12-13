import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  computeShortPairCommit,
  deriveShortPairLookupHash,
  deriveShortPairOfferKey,
  deriveShortPairProofKey,
  deriveShortPairShardKey,
  deriveShortPairVerifyCode,
  deriveVerifyCode,
  encodeBase64Url,
  formatPairUri,
  formatSelfRoutingToken,
  generateShortPairCode,
  normalizeShortPairCode,
  sealShortPairOffer,
  verifyPairProof,
  verifyShortPairProof,
  type DeviceCert,
  type RemoteCryptoProvider,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { HostError } from '../../shared/host';
import type { RemoteDeviceStore } from './devices';
import type { HostIdentity } from './identity';

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;

interface ActiveQrCode {
  codeId: string;
  joinCodeHash: string;
  pairSecret: Uint8Array;
  shortCodeLookupHash: string;
  shortProofKey: Uint8Array;
  hostNonce: string;
  expiresAt: number;
  relayUrl?: string;
}

export interface HostPendingPairing {
  requestId: string;
  source: 'relay' | 'lan';
  sourceMethod: 'qr' | 'short_code';
  deviceId: string;
  deviceName: string;
  platform: string;
  devicePubKey: string;
  verifyCode: string;
  replacesExisting: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface ShortCodeRegistrationPayload {
  shardKey: string;
  lookupHash: string;
  sealedOffer: string;
}

export interface PairingDecisionBackend {
  registerJoinCode?(
    joinCodeHash: string,
    ttlMs: number,
    shortCode?: ShortCodeRegistrationPayload,
  ): Promise<{ relayRegistered?: boolean } | void>;
  cancelJoinCode?(joinCodeHash: string): void;
  revealHostNonce?(source: 'relay' | 'lan', requestId: string, hostNonce: string): Promise<void>;
  sendDecision(
    source: 'relay' | 'lan',
    requestId: string,
    approve: boolean,
    cert?: DeviceCert,
    relayToken?: string,
  ): Promise<void>;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Mac host QR pairing coordinator (M04).
 *
 * Security invariants:
 * - `pairSecret` and `hostPubKey` are embedded ONLY in the QR URI shown on the
 *   Mac screen and NEVER transmitted to the relay.
 * - Any submitted request whose HMAC proof does not match an active local
 *   `pairSecret` is immediately rejected without showing a desktop approval card.
 * - Approval issues a host-signed DeviceCert and one-time relay token, while
 *   storing only the SHA-256 hash locally.
 */
export function createHostPairingCoordinator(params: {
  getIdentity: () => Promise<HostIdentity>;
  devices: RemoteDeviceStore;
  backend: PairingDecisionBackend;
  crypto?: RemoteCryptoProvider;
  now?: () => number;
  onChange?: () => void;
}) {
  const crypto = params.crypto ?? nodeCryptoProvider;
  const now = params.now ?? Date.now;
  const activeCodes = new Map<string, ActiveQrCode>();
  const pending = new Map<string, HostPendingPairing>();

  function pruneExpired(): void {
    const ts = now();
    for (const [id, code] of activeCodes) {
      if (ts >= code.expiresAt) {
        code.pairSecret.fill(0);
        code.shortProofKey.fill(0);
        activeCodes.delete(id);
      }
    }
    for (const [reqId, item] of pending) {
      if (ts >= item.expiresAt) pending.delete(reqId);
    }
  }

  async function startPairing(options: {
    relayUrl: string;
    relayPin?: string;
    lanHint?: string;
    directUrl?: string;
    ttlMs?: number;
  }): Promise<{
    codeId: string;
    pairUri: string;
    shortCode: string;
    joinCodeHash: string;
    expiresAt: number;
    relayRegistered: boolean;
  }> {
    pruneExpired();
    const identity = await params.getIdentity();
    const ttlMs = Math.min(Math.max(options.ttlMs ?? PAIR_CODE_TTL_MS, 10_000), PAIR_CODE_TTL_MS);
    const joinCode = encodeBase64Url(crypto.randomBytes(32));
    const joinCodeHash = sha256Hex(joinCode);
    const pairSecret = crypto.randomBytes(32);
    const shortCode = generateShortPairCode(crypto);
    const normalizedShortCode = normalizeShortPairCode(shortCode)!;
    const shortShardKey = deriveShortPairShardKey(normalizedShortCode);
    const shortLookupHash = deriveShortPairLookupHash(crypto, normalizedShortCode);
    const shortOfferKey = deriveShortPairOfferKey(crypto, normalizedShortCode, shortLookupHash);
    const shortProofKey = deriveShortPairProofKey(crypto, normalizedShortCode, shortLookupHash);
    const hostNonce = encodeBase64Url(crypto.randomBytes(32));
    const codeId = randomUUID();
    const expiresAt = now() + ttlMs;

    const commitH = computeShortPairCommit(crypto, identity.hostId, identity.hostPubKeyB64u, hostNonce);
    const sealedOffer = sealShortPairOffer(crypto, shortOfferKey, {
      v: 1,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKeyB64u,
      relayUrl: options.relayUrl,
      ...(options.relayPin ? { relayPin: options.relayPin } : {}),
      ...(options.lanHint ? { lanHint: options.lanHint } : {}),
      ...(options.directUrl ? { directUrl: options.directUrl } : {}),
      joinCode,
      commitH,
      expiresAt,
    });
    shortOfferKey.fill(0);

    const registration = await params.backend.registerJoinCode?.(joinCodeHash, ttlMs, {
      shardKey: shortShardKey,
      lookupHash: shortLookupHash,
      sealedOffer,
    });
    const relayRegistered = registration?.relayRegistered === true;

    activeCodes.set(codeId, {
      codeId,
      joinCodeHash,
      pairSecret,
      shortCodeLookupHash: shortLookupHash,
      shortProofKey,
      hostNonce,
      expiresAt,
      relayUrl: options.relayUrl,
    });

    const pairUri = formatPairUri({
      v: 1,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKeyB64u,
      relayUrl: options.relayUrl,
      ...(options.relayPin ? { relayPin: options.relayPin } : {}),
      ...(options.lanHint ? { lanHint: options.lanHint } : {}),
      ...(options.directUrl ? { directUrl: options.directUrl } : {}),
      joinCode,
      pairSecret: encodeBase64Url(pairSecret),
      expiresAt,
    });

    params.onChange?.();
    return { codeId, pairUri, shortCode, joinCodeHash, expiresAt, relayRegistered };
  }

  function cancelPairing(codeId: string): void {
    const entry = activeCodes.get(codeId);
    if (!entry) return;
    entry.pairSecret.fill(0);
    entry.shortProofKey.fill(0);
    activeCodes.delete(codeId);
    params.backend.cancelJoinCode?.(entry.joinCodeHash);
    params.onChange?.();
  }

  /**
   * Validates an incoming pairing submission against active local `pairSecret`s (QR)
   * or `shortProofKey`s (short code). Rejects tampered/forged proofs silently without
   * surfacing an approval prompt.
   */
  async function ingestSubmission(
    submission: {
      requestId: string;
      deviceId: string;
      deviceName: string;
      platform: string;
      devicePubKey: string;
      proof: string;
      mode?: 'qr' | 'short_code';
      deviceNonce?: string;
      createdAt: number;
      expiresAt: number;
    },
    source: 'relay' | 'lan',
  ): Promise<{ accepted: true; pending: HostPendingPairing } | { accepted: false; reason: 'PAIR_PROOF_MISMATCH' }> {
    pruneExpired();
    const identity = await params.getIdentity();
    const sourceMethod: 'qr' | 'short_code' = submission.mode === 'short_code' ? 'short_code' : 'qr';

    let matchedCode: ActiveQrCode | undefined;
    for (const code of activeCodes.values()) {
      const proofValid =
        sourceMethod === 'short_code'
          ? Boolean(
              submission.deviceNonce &&
                verifyShortPairProof(
                  crypto,
                  code.shortProofKey,
                  identity.hostId,
                  submission.deviceId,
                  submission.devicePubKey,
                  submission.deviceNonce,
                  submission.proof,
                ),
            )
          : verifyPairProof(
              crypto,
              code.pairSecret,
              identity.hostId,
              submission.deviceId,
              submission.devicePubKey,
              submission.proof,
            );
      if (proofValid) {
        matchedCode = code;
        break;
      }
    }

    if (!matchedCode) {
      await params.backend.sendDecision(source, submission.requestId, false).catch(() => {});
      return { accepted: false, reason: 'PAIR_PROOF_MISMATCH' };
    }

    const verifyCode =
      sourceMethod === 'short_code'
        ? deriveShortPairVerifyCode(
            crypto,
            identity.hostPubKeyB64u,
            submission.devicePubKey,
            matchedCode.hostNonce,
            submission.deviceNonce!,
          )
        : deriveVerifyCode(crypto, matchedCode.pairSecret, identity.hostPubKeyB64u, submission.devicePubKey);

    const hostNonceToReveal = matchedCode.hostNonce;

    // Consume local secrets once matched so the pairing code is strictly one-shot.
    matchedCode.pairSecret.fill(0);
    matchedCode.shortProofKey.fill(0);
    activeCodes.delete(matchedCode.codeId);

    if (sourceMethod === 'short_code') {
      await params.backend.revealHostNonce?.(source, submission.requestId, hostNonceToReveal);
    }

    const existing = params.devices.getDevice(submission.deviceId);
    const item: HostPendingPairing = {
      requestId: submission.requestId,
      source,
      sourceMethod,
      deviceId: submission.deviceId,
      deviceName: submission.deviceName,
      platform: submission.platform,
      devicePubKey: submission.devicePubKey,
      verifyCode,
      replacesExisting: Boolean(existing && existing.status !== 'revoked'),
      createdAt: submission.createdAt,
      expiresAt: submission.expiresAt,
    };
    pending.set(item.requestId, item);
    params.onChange?.();
    return { accepted: true, pending: item };
  }

  async function decidePairing(
    requestId: string,
    approve: boolean,
    options?: { principalId?: string },
  ): Promise<{ status: 'approved' | 'rejected'; deviceId: string; principalId?: string }> {
    pruneExpired();
    const item = pending.get(requestId);
    if (!item) throw new HostError('PAIR_REQUEST_NOT_FOUND');
    pending.delete(requestId);

    if (!approve) {
      await params.backend.sendDecision(item.source, requestId, false);
      params.onChange?.();
      return { status: 'rejected', deviceId: item.deviceId };
    }

    const identity = await params.getIdentity();
    const relayToken = formatSelfRoutingToken('device', identity.hostId, randomBytes(24).toString('base64url'));
    const record = params.devices.admitDevice({
      deviceId: item.deviceId,
      name: item.deviceName,
      platform: item.platform,
      principalId: options?.principalId,
      publicKey: item.devicePubKey,
      relayToken,
    });

    const cert = await identity.signCertificate(record.id, record.publicKey, record.authEpoch, now());
    await params.backend.sendDecision(item.source, requestId, true, cert, relayToken);
    params.onChange?.();
    return { status: 'approved', deviceId: record.id, principalId: record.principalId };
  }

  function listPending(): HostPendingPairing[] {
    pruneExpired();
    return [...pending.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  function close(): void {
    for (const code of activeCodes.values()) {
      code.pairSecret.fill(0);
      code.shortProofKey.fill(0);
    }
    activeCodes.clear();
    pending.clear();
  }

  return {
    startPairing,
    cancelPairing,
    ingestSubmission,
    decidePairing,
    listPending,
    close,
  };
}

export type HostPairingCoordinator = ReturnType<typeof createHostPairingCoordinator>;
