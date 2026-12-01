import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { SecretBackend } from '../desktop/secret-cache';

const MAGIC = Buffer.from('THS1', 'ascii');
const AAD = Buffer.from('tidehand-secret-v1', 'ascii');
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface FileSecretBackendOptions {
  /** Base directory where `master.key` is stored when `masterKeyEnv` is not set. */
  dataDir: string;
  /** Optional raw master key override (64-char hex or base64url encoding 32 bytes). */
  masterKeyRaw?: string;
  /** Environment object for reading `TIDEHAND_MASTER_KEY` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** When true, rejects pre-existing key files with group/world permissions instead of tightening them. */
  strictPermissions?: boolean;
}

const STRICT_BASE64_KEY_RE = /^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9_-]{43}=?)$/;

/**
 * Decodes a 32-byte master key encoded as 64 hex chars or strict canonical base64/base64url.
 * Returns `null` if malformed (including whitespace or non-base64 characters) so callers fail
 * closed without plaintext fallback.
 */
export function parseMasterKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex');
    return buf.byteLength === KEY_BYTES ? buf : null;
  }
  if (!STRICT_BASE64_KEY_RE.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.endsWith('=') ? normalized : `${normalized}=`;
  const buf = Buffer.from(padded, 'base64');
  if (buf.byteLength !== KEY_BYTES) return null;
  // Verify canonical re-encoding so non-zero trailing pad bits are rejected.
  if (buf.toString('base64') !== padded) return null;
  return buf;
}

function loadOrCreateMasterKey(options: FileSecretBackendOptions): Buffer | null {
  const envObj = options.env ?? process.env;
  const envRaw = options.masterKeyRaw ?? envObj.TIDEHAND_MASTER_KEY;
  if (typeof envRaw === 'string' && envRaw.trim().length > 0) {
    return parseMasterKey(envRaw);
  }

  const keyPath = join(options.dataDir, 'master.key');
  try {
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    if (existsSync(keyPath)) {
      const stat = lstatSync(keyPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return null;
      }
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        if (options.strictPermissions) {
          return null;
        }
        chmodSync(keyPath, 0o600);
      }
      const contents = readFileSync(keyPath, 'utf8');
      return parseMasterKey(contents);
    }

    const freshKey = randomBytes(KEY_BYTES);
    const hex = `${freshKey.toString('hex')}\n`;
    const fd = openSync(keyPath, 'wx', 0o600);
    try {
      writeSync(fd, hex, 0, 'utf8');
    } finally {
      closeSync(fd);
    }
    if (process.platform !== 'win32') {
      chmodSync(keyPath, 0o600);
    }
    return freshKey;
  } catch {
    return null;
  }
}

/**
 * Headless AES-256-GCM encrypted file `SecretBackend` for Linux VPS / Docker servers
 * where Electron `safeStorage` and desktop keyrings (D-Bus/gnome-keyring) are absent.
 *
 * Security invariants:
 * - Zero plaintext fallback: invalid master key, symlinked keyfile, or tampered
 *   ciphertext always fails closed (`isAvailable() => false` or throws).
 * - Each encryption generates a fresh 96-bit CSPRNG IV and authenticates with GCM tag.
 */
export function createFileSecretBackend(options: FileSecretBackendOptions): SecretBackend {
  let cachedKey: Buffer | null | undefined;

  function resolveKey(): Buffer | null {
    if (cachedKey !== undefined) return cachedKey;
    cachedKey = loadOrCreateMasterKey(options);
    return cachedKey;
  }

  return {
    async isAvailable(): Promise<boolean> {
      return resolveKey() !== null;
    },

    async encrypt(plaintext: string): Promise<Buffer> {
      const key = resolveKey();
      if (!key) throw new Error('HEADLESS_MASTER_KEY_UNAVAILABLE');
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(AAD);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([MAGIC, iv, tag, encrypted]);
    },

    async decrypt(payload: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      const key = resolveKey();
      if (!key) throw new Error('HEADLESS_MASTER_KEY_UNAVAILABLE');
      const headerLen = MAGIC.byteLength + IV_BYTES + TAG_BYTES;
      if (!Buffer.isBuffer(payload) || payload.byteLength < headerLen) {
        throw new Error('INVALID_SECRET_ENVELOPE');
      }
      if (!payload.subarray(0, MAGIC.byteLength).equals(MAGIC)) {
        throw new Error('INVALID_SECRET_MAGIC');
      }
      const iv = payload.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_BYTES);
      const tag = payload.subarray(MAGIC.byteLength + IV_BYTES, headerLen);
      const ciphertext = payload.subarray(headerLen);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return { result: plain, shouldReEncrypt: false };
    },
  };
}
