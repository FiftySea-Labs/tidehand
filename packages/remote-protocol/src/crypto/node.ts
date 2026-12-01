import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { RemoteCompressionProvider, RemoteCryptoProvider } from './types';

// RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 and X25519 keys.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function assertLength(bytes: Uint8Array, expected: number, label: string): void {
  if (bytes.byteLength !== expected) {
    throw new Error(`${label} must be ${expected} bytes (got ${bytes.byteLength})`);
  }
}

function ed25519PrivateKeyObject(seed: Uint8Array) {
  assertLength(seed, 32, 'Ed25519 seed');
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

function ed25519PublicKeyObject(pub: Uint8Array) {
  assertLength(pub, 32, 'Ed25519 public key');
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
    format: 'der',
    type: 'spki',
  });
}

function x25519PrivateKeyObject(priv: Uint8Array) {
  assertLength(priv, 32, 'X25519 private key');
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, priv]),
    format: 'der',
    type: 'pkcs8',
  });
}

function x25519PublicKeyObject(pub: Uint8Array) {
  assertLength(pub, 32, 'X25519 public key');
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, pub]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Native Node.js `node:crypto` implementation of RemoteCryptoProvider used by
 * the Mac desktop host and relay verification suites.
 */
export const nodeCryptoProvider: RemoteCryptoProvider = {
  randomBytes(size) {
    return new Uint8Array(nodeRandomBytes(size));
  },

  sha256(data) {
    return new Uint8Array(createHash('sha256').update(data).digest());
  },

  hmacSha256(key, data) {
    return new Uint8Array(createHmac('sha256', key).update(data).digest());
  },

  hkdfSha256(ikm, salt, info, length) {
    return new Uint8Array(hkdfSync('sha256', ikm, salt, info, length));
  },

  ed25519PublicKey(seed) {
    const priv = ed25519PrivateKeyObject(seed);
    const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
    return new Uint8Array(spki.subarray(spki.length - 32));
  },

  ed25519Sign(seed, message) {
    const priv = ed25519PrivateKeyObject(seed);
    return new Uint8Array(nodeSign(null, message, priv));
  },

  ed25519Verify(publicKey, message, signature) {
    if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
    try {
      return nodeVerify(null, message, ed25519PublicKeyObject(publicKey), signature);
    } catch {
      return false;
    }
  },

  x25519PublicKey(privateKey) {
    const priv = x25519PrivateKeyObject(privateKey);
    const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
    return new Uint8Array(spki.subarray(spki.length - 32));
  },

  x25519SharedSecret(privateKey, peerPublicKey) {
    const shared = diffieHellman({
      privateKey: x25519PrivateKeyObject(privateKey),
      publicKey: x25519PublicKeyObject(peerPublicKey),
    });
    return new Uint8Array(shared);
  },

  aes256GcmEncrypt(key, iv, plaintext, aad) {
    assertLength(key, 32, 'AES-256-GCM key');
    assertLength(iv, 12, 'AES-256-GCM iv');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const enc1 = cipher.update(plaintext);
    const enc2 = cipher.final();
    const tag = cipher.getAuthTag();
    return new Uint8Array(Buffer.concat([enc1, enc2, tag]));
  },

  aes256GcmDecrypt(key, iv, ciphertextWithTag, aad) {
    assertLength(key, 32, 'AES-256-GCM key');
    assertLength(iv, 12, 'AES-256-GCM iv');
    if (ciphertextWithTag.byteLength < 16) {
      throw new Error('Ciphertext shorter than 16-byte GCM authentication tag');
    }
    const split = ciphertextWithTag.byteLength - 16;
    const ciphertext = ciphertextWithTag.subarray(0, split);
    const tag = ciphertextWithTag.subarray(split);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const dec1 = decipher.update(ciphertext);
    const dec2 = decipher.final();
    return new Uint8Array(Buffer.concat([dec1, dec2]));
  },
};

/**
 * Native Node.js `node:zlib` raw DEFLATE compression provider used by the
 * desktop host and desktop remote client.
 */
export const nodeCompressionProvider: RemoteCompressionProvider = {
  deflateRaw(data: Uint8Array): Uint8Array {
    return new Uint8Array(deflateRawSync(data, { level: 6 }));
  },

  inflateRaw(data: Uint8Array, maxBytes: number): Uint8Array {
    return new Uint8Array(inflateRawSync(data, { maxOutputLength: Math.max(0, maxBytes) }));
  },
};
