import type { RemoteLane } from '../types';

/**
 * Pure cryptographic provider interface implemented independently by Node.js
 * (`node:crypto`) on the Mac host and `@noble/*` + `expo-crypto` on mobile.
 */
export interface RemoteCryptoProvider {
  randomBytes(size: number): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  x25519PublicKey(privateKey: Uint8Array): Uint8Array;
  x25519SharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array;
  /** Returns ciphertext concatenated with the 16-byte GCM authentication tag. */
  aes256GcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  /** Decrypts ciphertext||tag(16B) and throws if tag verification fails. */
  aes256GcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertextWithTag: Uint8Array, aad: Uint8Array): Uint8Array;
}

export const DEVICE_CERT_VERSION = 1;
export const HANDSHAKE_VERSION = 1;
export const ENCRYPTED_FRAME_VERSION = 1;

/** Host-signed certificate binding a paired mobile device's Ed25519 identity. */
export interface DeviceCert {
  v: typeof DEVICE_CERT_VERSION;
  hostId: string;
  deviceId: string;
  /** 32-byte raw Ed25519 public key encoded as base64url. */
  devicePubKey: string;
  authEpoch: number;
  issuedAt: number;
  /** 64-byte raw Ed25519 signature by hostIdentityKey encoded as base64url. */
  sig: string;
}

export type FrameDirection = 'c2h' | 'h2c';

export interface HandshakeInit {
  kind: 'e2ee.client.init';
  v: typeof HANDSHAKE_VERSION;
  sessionId: string;
  deviceId: string;
  cert: DeviceCert;
  /** 32-byte ephemeral X25519 public key (base64url). */
  ephPubC: string;
  /** 32-byte random client nonce (base64url). */
  nonceC: string;
  ts: number;
}

export interface HandshakeAccept {
  kind: 'e2ee.host.accept';
  v: typeof HANDSHAKE_VERSION;
  sessionId: string;
  /** 32-byte ephemeral X25519 public key (base64url). */
  ephPubH: string;
  /** 32-byte random host nonce (base64url). */
  nonceH: string;
  /** 64-byte Ed25519 signature by hostIdentityKey over transcriptHash (base64url). */
  sigH: string;
}

export interface HandshakeConfirm {
  kind: 'e2ee.client.confirm';
  v: typeof HANDSHAKE_VERSION;
  sessionId: string;
  /** 64-byte Ed25519 signature by deviceIdentityKey over confirmDigest (base64url). */
  sigC: string;
}

export type HandshakeMessage = HandshakeInit | HandshakeAccept | HandshakeConfirm;

/** Minimum serialized UTF-8 payload size before attempting raw DEFLATE compression. */
export const COMPRESSION_MIN_BYTES = 1_024;
/** Only emit compressed frames when output shrinks below 85% of the original size. */
export const COMPRESSION_MAX_RATIO = 0.85;
/** Hard upper bound on inflated frame size to defend against decompression bombs. */
export const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;

/**
 * Raw RFC 1951 deflate compression provider used before AEAD encryption when
 * both peers negotiate `compress-v1`.
 */
export interface RemoteCompressionProvider {
  deflateRaw(data: Uint8Array): Uint8Array;
  /** Decompresses raw deflate bytes and throws if output exceeds `maxBytes`. */
  inflateRaw(data: Uint8Array, maxBytes: number): Uint8Array;
}

/** Encrypted wire frame carrying a single AEAD-sealed RemoteMessage. */
export interface EncryptedFrame {
  v: typeof ENCRYPTED_FRAME_VERSION;
  sessionId: string;
  dir: FrameDirection;
  lane: RemoteLane;
  seq: number;
  /** Optional compression flag: `1` indicates raw DEFLATE before AEAD encryption (bound in AAD). */
  z?: 1;
  /** base64url(ciphertext || 16B GCM auth tag). */
  ct: string;
}
