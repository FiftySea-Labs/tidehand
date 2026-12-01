import { isValidRemoteMessage, type RemoteMessage } from '../messages';
import { MAX_FRAME_BYTES, RemoteProtocolError, type RemoteLane } from '../types';
import { concatBytes, decodeBase64Url, encodeBase64Url, utf8Decode, utf8Encode } from './base64url';
import { verifyDeviceCert } from './pairing';
import {
  COMPRESSION_MAX_RATIO,
  COMPRESSION_MIN_BYTES,
  ENCRYPTED_FRAME_VERSION,
  HANDSHAKE_VERSION,
  MAX_DECOMPRESSED_BYTES,
  type DeviceCert,
  type EncryptedFrame,
  type FrameDirection,
  type HandshakeAccept,
  type HandshakeConfirm,
  type HandshakeInit,
  type RemoteCompressionProvider,
  type RemoteCryptoProvider,
} from './types';

export const HANDSHAKE_CLOCK_SKEW_MS = 300_000;
export const MAX_FRAMES_PER_SESSION = 1 << 24;

const TRANSCRIPT_DOMAIN = utf8Encode('th-e2ee-hs/1');
const CONFIRM_DOMAIN = utf8Encode('th-e2ee-confirm/1');
const C2H_INFO_PREFIX = utf8Encode('th-e2ee/c2h/1');
const H2C_INFO_PREFIX = utf8Encode('th-e2ee/h2c/1');

function computeTranscriptHash(
  crypto: RemoteCryptoProvider,
  hostId: string,
  deviceId: string,
  sessionId: string,
  ephPubC: Uint8Array,
  nonceC: Uint8Array,
  ephPubH: Uint8Array,
  nonceH: Uint8Array,
  certSig: string,
): Uint8Array {
  return crypto.sha256(
    concatBytes(
      TRANSCRIPT_DOMAIN,
      utf8Encode(`|${hostId}|${deviceId}|${sessionId}|`),
      ephPubC,
      nonceC,
      ephPubH,
      nonceH,
      utf8Encode(`|${certSig}`),
    ),
  );
}

function computeConfirmDigest(crypto: RemoteCryptoProvider, transcriptHash: Uint8Array): Uint8Array {
  return crypto.sha256(concatBytes(CONFIRM_DOMAIN, transcriptHash));
}

function deriveSessionKeys(
  crypto: RemoteCryptoProvider,
  sharedSecret: Uint8Array,
  nonceC: Uint8Array,
  nonceH: Uint8Array,
  transcriptHash: Uint8Array,
) {
  const salt = crypto.sha256(concatBytes(nonceC, nonceH));
  const c2h = crypto.hkdfSha256(sharedSecret, salt, concatBytes(C2H_INFO_PREFIX, transcriptHash), 36);
  const h2c = crypto.hkdfSha256(sharedSecret, salt, concatBytes(H2C_INFO_PREFIX, transcriptHash), 36);
  return {
    c2hKey: new Uint8Array(c2h.subarray(0, 32)),
    c2hSalt: new Uint8Array(c2h.subarray(32, 36)),
    h2cKey: new Uint8Array(h2c.subarray(0, 32)),
    h2cSalt: new Uint8Array(h2c.subarray(32, 36)),
  };
}

function buildIv(dirSalt: Uint8Array, lane: RemoteLane, seq: number): Uint8Array {
  const iv = new Uint8Array(12);
  iv.set(dirSalt, 0);
  // Flip the least-significant bit of the 4-byte salt for the bulk lane so
  // control and bulk sequences occupy strictly disjoint nonce namespaces.
  if (lane === 'bulk') iv[3] = iv[3]! ^ 0x01;
  const view = new DataView(iv.buffer, iv.byteOffset + 4, 8);
  view.setBigUint64(0, BigInt(seq), false);
  return iv;
}

function buildAad(
  hostId: string,
  deviceId: string,
  sessionId: string,
  dir: FrameDirection,
  lane: RemoteLane,
  seq: number,
  compressed = false,
): Uint8Array {
  return utf8Encode(
    JSON.stringify(
      compressed
        ? ['th-frame/1', hostId, deviceId, sessionId, dir, lane, seq, 'z1']
        : ['th-frame/1', hostId, deviceId, sessionId, dir, lane, seq],
    ),
  );
}

export interface EncryptedSessionOptions {
  crypto: RemoteCryptoProvider;
  /** Optional pre-E2EE raw DEFLATE provider (can also be enabled post-handshake via `enableCompression`). */
  compression?: RemoteCompressionProvider;
  role: 'client' | 'host';
  hostId: string;
  deviceId: string;
  sessionId: string;
  c2hKey: Uint8Array;
  c2hSalt: Uint8Array;
  h2cKey: Uint8Array;
  h2cSalt: Uint8Array;
}

/**
 * Bidirectional AEAD session providing forward-secret encryption, lane-isolated
 * monotonic replay protection, optional pre-AEAD compression, and explicit key zeroization on close.
 */
export class EncryptedSession {
  readonly role: 'client' | 'host';
  readonly hostId: string;
  readonly deviceId: string;
  readonly sessionId: string;

  private readonly crypto: RemoteCryptoProvider;
  private compression?: RemoteCompressionProvider;
  private readonly sendDir: FrameDirection;
  private readonly recvDir: FrameDirection;
  private readonly sendKey: Uint8Array;
  private readonly sendSalt: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly recvSalt: Uint8Array;

  private sendSeq: Record<RemoteLane, number> = { control: 0, bulk: 0 };
  private lastRecvSeq: Record<RemoteLane, number> = { control: 0, bulk: 0 };
  private totalSent = 0;
  private closed = false;

  constructor(opts: EncryptedSessionOptions) {
    this.crypto = opts.crypto;
    this.compression = opts.compression;
    this.role = opts.role;
    this.hostId = opts.hostId;
    this.deviceId = opts.deviceId;
    this.sessionId = opts.sessionId;
    if (opts.role === 'client') {
      this.sendDir = 'c2h';
      this.recvDir = 'h2c';
      this.sendKey = opts.c2hKey;
      this.sendSalt = opts.c2hSalt;
      this.recvKey = opts.h2cKey;
      this.recvSalt = opts.h2cSalt;
    } else {
      this.sendDir = 'h2c';
      this.recvDir = 'c2h';
      this.sendKey = opts.h2cKey;
      this.sendSalt = opts.h2cSalt;
      this.recvKey = opts.c2hKey;
      this.recvSalt = opts.c2hSalt;
    }
  }

  /** Enables pre-AEAD raw DEFLATE compression after both peers negotiate `compress-v1`. */
  enableCompression(provider: RemoteCompressionProvider): void {
    this.compression = provider;
  }

  isCompressionEnabled(): boolean {
    return Boolean(this.compression);
  }

  isClosed(): boolean {
    return this.closed;
  }

  encrypt(lane: RemoteLane, message: RemoteMessage): EncryptedFrame {
    if (this.closed) throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'session_closed' });
    if (this.totalSent >= MAX_FRAMES_PER_SESSION) {
      throw new RemoteProtocolError('E2EE_KEY_ROTATION_REQUIRED');
    }
    const plaintext = utf8Encode(JSON.stringify(message));
    if (plaintext.byteLength > MAX_DECOMPRESSED_BYTES) {
      throw new RemoteProtocolError('PAYLOAD_TOO_LARGE', { maxBytes: MAX_DECOMPRESSED_BYTES });
    }
    let payloadBytes = plaintext;
    let compressed = false;
    if (this.compression && plaintext.byteLength >= COMPRESSION_MIN_BYTES) {
      const deflated = this.compression.deflateRaw(plaintext);
      if (deflated.byteLength < plaintext.byteLength * COMPRESSION_MAX_RATIO) {
        payloadBytes = deflated;
        compressed = true;
      }
    }
    if (payloadBytes.byteLength > MAX_FRAME_BYTES) {
      throw new RemoteProtocolError('PAYLOAD_TOO_LARGE', { maxBytes: MAX_FRAME_BYTES });
    }
    const seq = ++this.sendSeq[lane];
    this.totalSent++;
    const iv = buildIv(this.sendSalt, lane, seq);
    const aad = buildAad(this.hostId, this.deviceId, this.sessionId, this.sendDir, lane, seq, compressed);
    const ctBytes = this.crypto.aes256GcmEncrypt(this.sendKey, iv, payloadBytes, aad);
    return {
      v: ENCRYPTED_FRAME_VERSION,
      sessionId: this.sessionId,
      dir: this.sendDir,
      lane,
      seq,
      ...(compressed ? { z: 1 as const } : {}),
      ct: encodeBase64Url(ctBytes),
    };
  }

  decrypt(frame: EncryptedFrame): { lane: RemoteLane; seq: number; message: RemoteMessage } {
    if (this.closed) throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'session_closed' });
    if (
      !frame ||
      frame.v !== ENCRYPTED_FRAME_VERSION ||
      frame.sessionId !== this.sessionId ||
      frame.dir !== this.recvDir ||
      (frame.lane !== 'control' && frame.lane !== 'bulk') ||
      typeof frame.seq !== 'number' ||
      !Number.isSafeInteger(frame.seq) ||
      frame.seq <= 0 ||
      (frame.z !== undefined && frame.z !== 1) ||
      typeof frame.ct !== 'string'
    ) {
      throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'malformed_frame' });
    }
    const compressed = frame.z === 1;
    if (compressed && !this.compression) {
      throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'compression_not_supported' });
    }
    if (frame.seq <= this.lastRecvSeq[frame.lane]) {
      throw new RemoteProtocolError('E2EE_REPLAY_DETECTED', { lane: frame.lane, seq: frame.seq });
    }
    const ctBytes = decodeBase64Url(frame.ct);
    if (!ctBytes || ctBytes.byteLength < 16 || ctBytes.byteLength > MAX_FRAME_BYTES + 64) {
      throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'invalid_ciphertext' });
    }
    const iv = buildIv(this.recvSalt, frame.lane, frame.seq);
    const aad = buildAad(this.hostId, this.deviceId, this.sessionId, this.recvDir, frame.lane, frame.seq, compressed);
    let decryptedBytes: Uint8Array;
    try {
      decryptedBytes = this.crypto.aes256GcmDecrypt(this.recvKey, iv, ctBytes, aad);
    } catch {
      throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'auth_tag_invalid' });
    }
    let plaintext = decryptedBytes;
    if (compressed) {
      try {
        plaintext = this.compression!.inflateRaw(decryptedBytes, MAX_DECOMPRESSED_BYTES);
      } catch {
        throw new RemoteProtocolError('E2EE_DECRYPT_FAILED', { reason: 'decompress_failed' });
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decode(plaintext));
    } catch {
      throw new RemoteProtocolError('INVALID_MESSAGE');
    }
    if (!isValidRemoteMessage(parsed)) {
      throw new RemoteProtocolError('INVALID_MESSAGE');
    }
    // Commit anti-replay watermark only after AEAD verification succeeds.
    this.lastRecvSeq[frame.lane] = frame.seq;
    return { lane: frame.lane, seq: frame.seq, message: parsed };
  }

  /** Securely wipes session key material from memory. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sendKey.fill(0);
    this.sendSalt.fill(0);
    this.recvKey.fill(0);
    this.recvSalt.fill(0);
  }
}

export interface HostDeviceLookupResult {
  status: 'active' | 'disabled' | 'revoked' | 'not_found';
  authEpoch?: number;
}

/**
 * Initiates the client side of the 3-message authenticated X25519 handshake.
 */
export function createClientHandshake(params: {
  crypto: RemoteCryptoProvider;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: DeviceCert;
  sessionId?: string;
  now?: () => number;
}) {
  const { crypto, hostId, hostPubKey, deviceId, deviceSeed, cert } = params;
  const now = params.now ?? Date.now;
  const sessionId = params.sessionId ?? encodeBase64Url(crypto.randomBytes(18));
  const ephPrivC = crypto.randomBytes(32);
  const ephPubC = crypto.x25519PublicKey(ephPrivC);
  const nonceC = crypto.randomBytes(32);

  const initMessage: HandshakeInit = {
    kind: 'e2ee.client.init',
    v: HANDSHAKE_VERSION,
    sessionId,
    deviceId,
    cert,
    ephPubC: encodeBase64Url(ephPubC),
    nonceC: encodeBase64Url(nonceC),
    ts: now(),
  };

  let completed = false;

  return {
    sessionId,
    initMessage,
    complete(accept: HandshakeAccept): { confirmMessage: HandshakeConfirm; session: EncryptedSession } {
      if (completed) throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'already_completed' });
      completed = true;
      try {
        if (
          !accept ||
          accept.kind !== 'e2ee.host.accept' ||
          accept.v !== HANDSHAKE_VERSION ||
          accept.sessionId !== sessionId
        ) {
          throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'invalid_accept' });
        }
        const ephPubH = decodeBase64Url(accept.ephPubH);
        const nonceH = decodeBase64Url(accept.nonceH);
        const sigH = decodeBase64Url(accept.sigH);
        if (
          !ephPubH ||
          ephPubH.byteLength !== 32 ||
          !nonceH ||
          nonceH.byteLength !== 32 ||
          !sigH ||
          sigH.byteLength !== 64
        ) {
          throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'malformed_accept' });
        }
        const transcriptHash = computeTranscriptHash(
          crypto,
          hostId,
          deviceId,
          sessionId,
          ephPubC,
          nonceC,
          ephPubH,
          nonceH,
          cert.sig,
        );
        if (!crypto.ed25519Verify(hostPubKey, transcriptHash, sigH)) {
          throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'host_signature_invalid' });
        }
        const shared = crypto.x25519SharedSecret(ephPrivC, ephPubH);
        const keys = deriveSessionKeys(crypto, shared, nonceC, nonceH, transcriptHash);
        shared.fill(0);
        const confirmDigest = computeConfirmDigest(crypto, transcriptHash);
        const sigC = encodeBase64Url(crypto.ed25519Sign(deviceSeed, confirmDigest));
        const confirmMessage: HandshakeConfirm = {
          kind: 'e2ee.client.confirm',
          v: HANDSHAKE_VERSION,
          sessionId,
          sigC,
        };
        const session = new EncryptedSession({
          crypto,
          role: 'client',
          hostId,
          deviceId,
          sessionId,
          ...keys,
        });
        return { confirmMessage, session };
      } finally {
        ephPrivC.fill(0);
      }
    },
  };
}

/**
 * Processes a client's HandshakeInit on the Mac desktop host and produces the
 * HandshakeAccept response plus a verifier for HandshakeConfirm.
 */
export function createHostHandshake(params: {
  crypto: RemoteCryptoProvider;
  hostId: string;
  hostSeed: Uint8Array;
  hostPubKey: Uint8Array;
  lookupDevice: (deviceId: string) => HostDeviceLookupResult;
  now?: () => number;
}) {
  const { crypto, hostId, hostSeed, hostPubKey, lookupDevice } = params;
  const now = params.now ?? Date.now;

  return {
    accept(init: HandshakeInit): {
      acceptMessage: HandshakeAccept;
      verifyConfirm(confirm: HandshakeConfirm): EncryptedSession;
    } {
      if (
        !init ||
        init.kind !== 'e2ee.client.init' ||
        init.v !== HANDSHAKE_VERSION ||
        typeof init.sessionId !== 'string' ||
        init.sessionId.length < 8 ||
        init.sessionId.length > 128 ||
        typeof init.ts !== 'number' ||
        !Number.isSafeInteger(init.ts)
      ) {
        throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'malformed_init' });
      }
      const serverTime = now();
      if (Math.abs(serverTime - init.ts) > HANDSHAKE_CLOCK_SKEW_MS) {
        throw new RemoteProtocolError('CLOCK_SKEW', { serverTime });
      }
      const cert = verifyDeviceCert(crypto, hostPubKey, hostId, init.cert);
      if (!cert || cert.deviceId !== init.deviceId) {
        throw new RemoteProtocolError('DEVICE_REVOKED', { reason: 'invalid_certificate' });
      }
      const deviceState = lookupDevice(cert.deviceId);
      if (deviceState.status === 'disabled') {
        throw new RemoteProtocolError('DEVICE_DISABLED');
      }
      if (deviceState.status !== 'active' || deviceState.authEpoch !== cert.authEpoch) {
        throw new RemoteProtocolError('DEVICE_REVOKED');
      }
      const ephPubC = decodeBase64Url(init.ephPubC);
      const nonceC = decodeBase64Url(init.nonceC);
      const devicePubKey = decodeBase64Url(cert.devicePubKey);
      if (
        !ephPubC ||
        ephPubC.byteLength !== 32 ||
        !nonceC ||
        nonceC.byteLength !== 32 ||
        !devicePubKey ||
        devicePubKey.byteLength !== 32
      ) {
        throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'malformed_keys' });
      }

      const ephPrivH = crypto.randomBytes(32);
      const ephPubH = crypto.x25519PublicKey(ephPrivH);
      const nonceH = crypto.randomBytes(32);
      let keys: ReturnType<typeof deriveSessionKeys>;
      let transcriptHash: Uint8Array;
      try {
        transcriptHash = computeTranscriptHash(
          crypto,
          hostId,
          cert.deviceId,
          init.sessionId,
          ephPubC,
          nonceC,
          ephPubH,
          nonceH,
          cert.sig,
        );
        const shared = crypto.x25519SharedSecret(ephPrivH, ephPubC);
        keys = deriveSessionKeys(crypto, shared, nonceC, nonceH, transcriptHash);
        shared.fill(0);
      } finally {
        ephPrivH.fill(0);
      }

      const sigH = encodeBase64Url(crypto.ed25519Sign(hostSeed, transcriptHash));
      const acceptMessage: HandshakeAccept = {
        kind: 'e2ee.host.accept',
        v: HANDSHAKE_VERSION,
        sessionId: init.sessionId,
        ephPubH: encodeBase64Url(ephPubH),
        nonceH: encodeBase64Url(nonceH),
        sigH,
      };

      let confirmed = false;
      const expectedConfirmDigest = computeConfirmDigest(crypto, transcriptHash);

      return {
        acceptMessage,
        verifyConfirm(confirm: HandshakeConfirm): EncryptedSession {
          if (confirmed) {
            throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'already_confirmed' });
          }
          confirmed = true;
          if (
            !confirm ||
            confirm.kind !== 'e2ee.client.confirm' ||
            confirm.v !== HANDSHAKE_VERSION ||
            confirm.sessionId !== init.sessionId
          ) {
            keys.c2hKey.fill(0);
            keys.h2cKey.fill(0);
            throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'malformed_confirm' });
          }
          const sigC = decodeBase64Url(confirm.sigC);
          if (!sigC || sigC.byteLength !== 64 || !crypto.ed25519Verify(devicePubKey, expectedConfirmDigest, sigC)) {
            keys.c2hKey.fill(0);
            keys.h2cKey.fill(0);
            throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { reason: 'client_signature_invalid' });
          }
          return new EncryptedSession({
            crypto,
            role: 'host',
            hostId,
            deviceId: cert.deviceId,
            sessionId: init.sessionId,
            ...keys,
          });
        },
      };
    },
  };
}
