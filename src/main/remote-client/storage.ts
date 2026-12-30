import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DIRECTORY_PREFIX,
  decodeBase64Url,
  encodeBase64Url,
  WorkspaceFrameCache,
  type EffectiveAclView,
  type KeyValueStorage,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { PairedHostCredential } from '@tidehand/remote-client';
import type { SecretBackend } from '../desktop/secret-cache';

export const REMOTE_CLIENT_SECRET_PREFIX = 'remote-client-host-';
const DESKTOP_CACHE_KEY_SECRET_ID = 'remote-client-cache-key-v1';
const ENCRYPTED_ENVELOPE_MARKER_RE = /["']enc["']\s*:\s*["']aes-256-gcm["']/;
let tempFileSeq = 0;

function nextTempFilePath(target: string): string {
  return `${target}.${process.pid}.${Date.now()}.${++tempFileSeq}.tmp`;
}

interface EncryptedDiskCacheEnvelope {
  v: 2;
  enc: 'aes-256-gcm';
  iv: string;
  ct: string;
}

function buildDesktopCacheAadV2(slotId: string): Uint8Array {
  return new TextEncoder().encode(`tidehand-desktop-cache-v2:${slotId}`);
}

/**
 * AES-256-GCM encrypted KeyValueStorage wrapper for Desktop remote offline caches,
 * backed by the OS keychain vault (`RemoteClientSecretVault`):
 * - Cryptographically binds the canonical per-host file slot (`<host>.meta` / `<host>.pages`)
 *   into AES-GCM AAD to prevent cross-host or cross-slot ciphertext transplant;
 * - Fails closed on write when keychain is unavailable (never writes plaintext conversation cache);
 * - Transparently reads legacy plaintext `0600` cache files and upgrades them to v2 ciphertext on next write;
 * - Self-heals corrupt ciphertext envelopes by removing the damaged file and returning `null`.
 */
function createDesktopEncryptedKeyValueStorage(
  inner: KeyValueStorage,
  secrets: RemoteClientSecretVault,
  resolveAadSlot: (key: string) => string,
): KeyValueStorage {
  let cachedKeyPromise: Promise<Uint8Array | null> | null = null;

  async function resolveCacheKey(): Promise<Uint8Array | null> {
    if (!cachedKeyPromise) {
      cachedKeyPromise = (async () => {
        try {
          const existing = await secrets.get(DESKTOP_CACHE_KEY_SECRET_ID);
          if (existing) {
            const decoded = decodeBase64Url(existing);
            if (decoded && decoded.byteLength === 32) return decoded;
          }
          const fresh = nodeCryptoProvider.randomBytes(32);
          await secrets.set(DESKTOP_CACHE_KEY_SECRET_ID, encodeBase64Url(fresh));
          return fresh;
        } catch {
          return null;
        }
      })();
    }
    const key = await cachedKeyPromise;
    if (!key) cachedKeyPromise = null;
    return key;
  }

  return {
    async getItem(key: string): Promise<string | null> {
      const raw = await Promise.resolve(inner.getItem(key));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as Partial<EncryptedDiskCacheEnvelope>;
        if (
          parsed?.v === 2 &&
          parsed.enc === 'aes-256-gcm' &&
          typeof parsed.iv === 'string' &&
          typeof parsed.ct === 'string'
        ) {
          const cacheKey = await resolveCacheKey();
          if (!cacheKey) {
            // Keep intact ciphertext on disk if OS keychain is transiently locked.
            return null;
          }
          const iv = decodeBase64Url(parsed.iv);
          const ct = decodeBase64Url(parsed.ct);
          if (!iv || !ct) {
            await Promise.resolve(inner.removeItem(key)).catch(() => {});
            return null;
          }
          const plainBytes = nodeCryptoProvider.aes256GcmDecrypt(
            cacheKey,
            iv,
            ct,
            buildDesktopCacheAadV2(resolveAadSlot(key)),
          );
          return new TextDecoder().decode(plainBytes);
        }
      } catch {
        // Corrupt or key-mismatched encrypted envelope: self-heal below.
      }
      if (ENCRYPTED_ENVELOPE_MARKER_RE.test(raw)) {
        await Promise.resolve(inner.removeItem(key)).catch(() => {});
        return null;
      }
      if (key.startsWith(DIRECTORY_PREFIX)) return null;
      // Backward-compatible read of pre-encryption legacy plaintext cache file.
      return raw;
    },

    async setItem(key: string, value: string): Promise<void> {
      const cacheKey = await resolveCacheKey();
      if (!cacheKey) {
        if (key.startsWith(DIRECTORY_PREFIX)) throw new Error('KEYCHAIN_LOCKED');
        // Fail closed: never persist remote conversation caches in plaintext.
        return;
      }
      const iv = nodeCryptoProvider.randomBytes(12);
      const ct = nodeCryptoProvider.aes256GcmEncrypt(
        cacheKey,
        iv,
        new TextEncoder().encode(value),
        buildDesktopCacheAadV2(resolveAadSlot(key)),
      );
      const envelope: EncryptedDiskCacheEnvelope = {
        v: 2,
        enc: 'aes-256-gcm',
        iv: encodeBase64Url(iv),
        ct: encodeBase64Url(ct),
      };
      await Promise.resolve(inner.setItem(key, JSON.stringify(envelope)));
    },

    async removeItem(key: string): Promise<void> {
      await Promise.resolve(inner.removeItem(key));
    },
  };
}

export type RemoteStartupTarget = { mode: 'local' } | { mode: 'last_used' } | { mode: 'host'; hostId: string };

export interface StoredRemoteHostIndexEntry {
  hostId: string;
  alias: string;
  hostName: string;
  hostPubKey: string;
  relayUrl: string;
  lanHint?: string;
  deviceId: string;
  pairedAt: number;
  lastConnectedAt?: number;
  order: number;
  lastEffectiveAcl?: EffectiveAclView;
}

export interface RemoteClientPersistedState {
  version: 1;
  startupTarget: RemoteStartupTarget;
  lastActiveHostId: string | 'local';
  hosts: StoredRemoteHostIndexEntry[];
}

export interface RemoteClientSecretVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
}

function atomicWriteJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = nextTempFilePath(path);
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

function safeFileSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'host';
}

/**
 * In-memory secret vault for headless unit and integration tests.
 * Keeps test credentials completely out of workspace.sqlite.
 */
export function createMemoryRemoteClientSecretVault(): RemoteClientSecretVault {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

/**
 * OS-keychain-backed secret vault stored in `<userData>/remote-client-secrets.json` (0600),
 * completely isolated from the local host's `workspace.sqlite` (AC-M19-5).
 */
export function createFileEncryptedSecretVault(userDataDir: string, backend: SecretBackend): RemoteClientSecretVault {
  const filePath = join(userDataDir, 'remote-client-secrets.json');
  const cache = new Map<string, { ciphertext: string; plaintext: string }>();

  function readMap(): Record<string, string> {
    if (!existsSync(filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, string>;
      }
    } catch {
      // Ignore corrupt file; treat as empty.
    }
    return {};
  }

  return {
    async get(id) {
      const entries = readMap();
      const ciphertext = entries[id];
      if (typeof ciphertext !== 'string' || !ciphertext) {
        cache.delete(id);
        return undefined;
      }
      const cached = cache.get(id);
      if (cached && cached.ciphertext === ciphertext) return cached.plaintext;
      if (!(await backend.isAvailable())) return undefined;
      try {
        const { result, shouldReEncrypt } = await backend.decrypt(Buffer.from(ciphertext, 'base64'));
        let activeCipher = ciphertext;
        if (shouldReEncrypt) {
          const replacement = (await backend.encrypt(result)).toString('base64');
          const latest = readMap();
          if (latest[id] === ciphertext) {
            latest[id] = replacement;
            atomicWriteJson(filePath, latest);
            activeCipher = replacement;
          }
        }
        cache.set(id, { ciphertext: activeCipher, plaintext: result });
        return result;
      } catch {
        return undefined;
      }
    },

    async set(id, value) {
      if (!(await backend.isAvailable())) {
        throw new Error('KEYCHAIN_UNAVAILABLE');
      }
      const encoded = (await backend.encrypt(value)).toString('base64');
      const entries = readMap();
      entries[id] = encoded;
      atomicWriteJson(filePath, entries);
      cache.set(id, { ciphertext: encoded, plaintext: value });
    },

    async remove(id) {
      cache.delete(id);
      const entries = readMap();
      if (Object.hasOwn(entries, id)) {
        delete entries[id];
        atomicWriteJson(filePath, entries);
      }
    },
  };
}

export interface DesktopRemoteClientStorageOptions {
  userDataDir: string;
  secrets: RemoteClientSecretVault;
}

export interface DesktopRemoteClientStorage {
  readonly stateFilePath: string;
  readonly cacheDir: string;
  readonly workspaceCache: WorkspaceFrameCache;
  loadState(): RemoteClientPersistedState;
  saveState(next: RemoteClientPersistedState): void;
  saveCredential(cred: PairedHostCredential): Promise<void>;
  loadCredential(hostId: string): Promise<PairedHostCredential | undefined>;
  deleteCredential(hostId: string): Promise<void>;
  cacheFilePath(hostId: string): string;
}

function defaultState(): RemoteClientPersistedState {
  return {
    version: 1,
    startupTarget: { mode: 'local' },
    lastActiveHostId: 'local',
    hosts: [],
  };
}

function sanitizeStartupTarget(raw: unknown): RemoteStartupTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { mode: 'local' };
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'last_used') return { mode: 'last_used' };
  if (obj.mode === 'host' && typeof obj.hostId === 'string' && obj.hostId.trim()) {
    return { mode: 'host', hostId: obj.hostId.trim() };
  }
  return { mode: 'local' };
}

/**
 * Isolated desktop remote-client persistence (M19 §2, AC-M19-5):
 * - Paired host index + startupTarget in `<userData>/remote-client-state.json` (0600);
 * - Encrypted credentials in `secrets` under `remote-client-host-<hostId>`;
 * - Per-host offline read-only skeleton cache in `<userData>/remote-client-cache/<hostId>.json` (0600);
 * - Zero writes to `workspace.sqlite`.
 */
export function createDesktopRemoteClientStorage(
  options: DesktopRemoteClientStorageOptions,
): DesktopRemoteClientStorage {
  const stateFilePath = join(options.userDataDir, 'remote-client-state.json');
  const cacheDir = join(options.userDataDir, 'remote-client-cache');

  function cacheFilePath(hostId: string): string {
    return join(cacheDir, `${safeFileSegment(hostId)}.json`);
  }

  function keyToFilePath(key: string): string {
    if (key.startsWith(DIRECTORY_PREFIX))
      return join(cacheDir, safeFileSegment(key.slice(DIRECTORY_PREFIX.length)) + '.sessions.json');
    if (key.startsWith('tidehand:workspace-meta:v2:')) {
      return cacheFilePath(key.slice('tidehand:workspace-meta:v2:'.length));
    }
    if (key.startsWith('tidehand:workspace-pages:v2:')) {
      const hostId = key.slice('tidehand:workspace-pages:v2:'.length);
      return join(cacheDir, `${safeFileSegment(hostId)}.pages.json`);
    }
    const hostId = key.startsWith('tidehand:workspace-frame:v1:')
      ? key.slice('tidehand:workspace-frame:v1:'.length)
      : key;
    return cacheFilePath(hostId);
  }

  const kvStorage: KeyValueStorage = {
    getItem(key: string): string | null {
      const target = keyToFilePath(key);
      if (!existsSync(target)) return null;
      try {
        return readFileSync(target, 'utf8');
      } catch {
        return null;
      }
    },
    setItem(key: string, value: string): void {
      const target = keyToFilePath(key);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const tmp = nextTempFilePath(target);
      writeFileSync(tmp, value, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, target);
    },
    removeItem(key: string): void {
      const target = keyToFilePath(key);
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
    },
  };

  function resolveAadSlot(key: string): string {
    if (key.startsWith(DIRECTORY_PREFIX)) return safeFileSegment(key.slice(DIRECTORY_PREFIX.length)) + '.sessions';
    if (key.startsWith('tidehand:workspace-pages:v2:')) {
      return `${safeFileSegment(key.slice('tidehand:workspace-pages:v2:'.length))}.pages`;
    }
    const hostId = key.startsWith('tidehand:workspace-meta:v2:')
      ? key.slice('tidehand:workspace-meta:v2:'.length)
      : key.startsWith('tidehand:workspace-frame:v1:')
        ? key.slice('tidehand:workspace-frame:v1:'.length)
        : key;
    return `${safeFileSegment(hostId)}.meta`;
  }

  const workspaceCache = new WorkspaceFrameCache(
    createDesktopEncryptedKeyValueStorage(kvStorage, options.secrets, resolveAadSlot),
  );

  function normalizeStoredHost(entry: StoredRemoteHostIndexEntry): StoredRemoteHostIndexEntry {
    const acl = entry.lastEffectiveAcl as unknown as Record<string, unknown> | undefined;
    if (!acl || typeof acl !== 'object') return entry;
    if (
      acl.flowModes === undefined &&
      acl.taskModes &&
      typeof acl.taskModes === 'object' &&
      !Array.isArray(acl.taskModes)
    ) {
      const nextAcl: Record<string, unknown> = { ...acl, flowModes: acl.taskModes };
      delete nextAcl.taskModes;
      return {
        ...entry,
        lastEffectiveAcl: nextAcl as unknown as StoredRemoteHostIndexEntry['lastEffectiveAcl'],
      };
    }
    return entry;
  }

  function loadState(): RemoteClientPersistedState {
    if (!existsSync(stateFilePath)) return defaultState();
    try {
      const parsed = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Partial<RemoteClientPersistedState>;
      const hosts = Array.isArray(parsed.hosts)
        ? parsed.hosts
            .filter((h): h is StoredRemoteHostIndexEntry =>
              Boolean(
                h &&
                  typeof h === 'object' &&
                  typeof h.hostId === 'string' &&
                  typeof h.hostPubKey === 'string' &&
                  typeof h.deviceId === 'string',
              ),
            )
            .map(normalizeStoredHost)
        : [];
      const startupTarget = sanitizeStartupTarget(parsed.startupTarget);
      const lastActiveHostId =
        typeof parsed.lastActiveHostId === 'string' && parsed.lastActiveHostId.trim()
          ? parsed.lastActiveHostId.trim()
          : 'local';
      return {
        version: 1,
        startupTarget,
        lastActiveHostId,
        hosts,
      };
    } catch {
      return defaultState();
    }
  }

  function saveState(next: RemoteClientPersistedState): void {
    atomicWriteJson(stateFilePath, next);
  }

  async function saveCredential(cred: PairedHostCredential): Promise<void> {
    await options.secrets.set(`${REMOTE_CLIENT_SECRET_PREFIX}${cred.hostId}`, JSON.stringify(cred));
  }

  async function loadCredential(hostId: string): Promise<PairedHostCredential | undefined> {
    const raw = await options.secrets.get(`${REMOTE_CLIENT_SECRET_PREFIX}${hostId}`);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as PairedHostCredential;
      if (!parsed || parsed.hostId !== hostId || typeof parsed.deviceSeedB64u !== 'string') {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  async function deleteCredential(hostId: string): Promise<void> {
    await options.secrets.remove(`${REMOTE_CLIENT_SECRET_PREFIX}${hostId}`);
  }

  return {
    stateFilePath,
    cacheDir,
    workspaceCache,
    loadState,
    saveState,
    saveCredential,
    loadCredential,
    deleteCredential,
    cacheFilePath,
  };
}
