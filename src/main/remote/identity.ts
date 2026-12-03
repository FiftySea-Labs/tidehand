import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  decodeBase64Url,
  encodeBase64Url,
  signDeviceCert,
  signWebhookSealKeyRegistration,
  type DeviceCert,
  type RemoteCryptoProvider,
  type WebhookSealKeyProof,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { HostError, type Item, type Store } from '../../shared/host';

const IDENTITY_TABLE = 'remote_identity';
const IDENTITY_RECORD_ID = 'host-identity';
const HOST_SEED_SECRET_ID = 'remote-host-identity-seed';
const WEBHOOK_SEAL_PRIV_SECRET_ID = 'remote-webhook-seal-privkey';

interface HostIdentityRecord extends Item {
  id: string;
  hostId: string;
  hostPubKey: string;
  webhookSealPubKey?: string;
  hostName: string;
  createdAt: number;
}

export interface SecretVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
}

export interface HostIdentity {
  readonly hostId: string;
  readonly hostPubKey: Uint8Array;
  readonly hostPubKeyB64u: string;
  readonly fingerprint: string;
  readonly hostName: string;
  readonly webhookSealPubKeyB64u?: string;
  readonly webhookSealKeyId?: string;
  signCertificate(deviceId: string, devicePubKey: string, authEpoch: number, issuedAt?: number): Promise<DeviceCert>;
  signWebhookSealKey?(ts?: number): Promise<WebhookSealKeyProof>;
  getSeed(): Promise<Uint8Array>;
  getWebhookSealPrivKey?(): Promise<Uint8Array>;
}

const IPV4_HOSTNAME_RE = /^\d{1,3}(?:[.-]\d{1,3}){3}(?:\.local)?$/i;

/**
 * Resolves a human-friendly Mac host display name, preferring macOS `ComputerName`
 * and filtering out DHCP/VPN IPv4 or `bogon` hostnames (P6).
 */
export function resolveDefaultHostName(): string {
  if (process.platform === 'darwin') {
    try {
      const computerName = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        encoding: 'utf8',
        timeout: 1_500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (computerName && !IPV4_HOSTNAME_RE.test(computerName) && computerName.toLowerCase() !== 'bogon') {
        return computerName.slice(0, 64);
      }
    } catch {
      // Fall back to os.hostname().
    }
  }
  const raw = (hostname() || '').trim().replace(/\.local$/i, '');
  if (raw && !IPV4_HOSTNAME_RE.test(raw) && raw.toLowerCase() !== 'bogon') {
    return raw.slice(0, 64);
  }
  return 'TideHand Mac';
}

/**
 * Manages the Mac host's persistent Ed25519 identity root (M05).
 * Public metadata lives in SQLite (`remote_identity`), while the 32-byte private
 * seed is sealed inside the host keychain via SecretVault and never logged.
 */
export function createHostIdentityService(
  store: Store,
  secrets: SecretVault,
  crypto: RemoteCryptoProvider = nodeCryptoProvider,
) {
  let cached:
    | {
        record: HostIdentityRecord;
        pubKey: Uint8Array;
        fingerprint: string;
        webhookSealPubKeyB64u: string;
        webhookSealKeyId: string;
      }
    | undefined;

  async function ensure(): Promise<HostIdentity> {
    if (!cached) {
      const existing = store.get<HostIdentityRecord>(IDENTITY_TABLE, IDENTITY_RECORD_ID);
      const storedSeed = await secrets.get(HOST_SEED_SECRET_ID);

      let record: HostIdentityRecord;
      let pubKey: Uint8Array;

      if (existing && storedSeed) {
        const seedBytes = decodeBase64Url(storedSeed);
        if (!seedBytes || seedBytes.byteLength !== 32) {
          throw new HostError('REMOTE_IDENTITY_CORRUPTED');
        }
        pubKey = crypto.ed25519PublicKey(seedBytes);
        seedBytes.fill(0);
        if (encodeBase64Url(pubKey) !== existing.hostPubKey) {
          throw new HostError('REMOTE_IDENTITY_MISMATCH');
        }
        record = existing;
      } else {
        const seed = crypto.randomBytes(32);
        try {
          pubKey = crypto.ed25519PublicKey(seed);
          await secrets.set(HOST_SEED_SECRET_ID, encodeBase64Url(seed));
          record = store.put<HostIdentityRecord>(IDENTITY_TABLE, {
            id: IDENTITY_RECORD_ID,
            version: (existing?.version ?? 0) + 1,
            hostId: existing?.hostId ?? randomUUID(),
            hostPubKey: encodeBase64Url(pubKey),
            hostName: existing?.hostName ?? resolveDefaultHostName(),
            createdAt: existing?.createdAt ?? Date.now(),
          });
        } finally {
          seed.fill(0);
        }
      }

      // Ensure persistent X25519 keypair used to open edge-sealed public webhook envelopes.
      const storedSealPriv = await secrets.get(WEBHOOK_SEAL_PRIV_SECRET_ID);
      let sealPubBytes: Uint8Array;
      if (storedSealPriv) {
        const sealPrivBytes = decodeBase64Url(storedSealPriv);
        if (!sealPrivBytes || sealPrivBytes.byteLength !== 32) {
          throw new HostError('REMOTE_IDENTITY_CORRUPTED');
        }
        sealPubBytes = crypto.x25519PublicKey(sealPrivBytes);
        sealPrivBytes.fill(0);
      } else {
        const sealPriv = crypto.randomBytes(32);
        try {
          sealPubBytes = crypto.x25519PublicKey(sealPriv);
          await secrets.set(WEBHOOK_SEAL_PRIV_SECRET_ID, encodeBase64Url(sealPriv));
        } finally {
          sealPriv.fill(0);
        }
      }
      const webhookSealPubKeyB64u = encodeBase64Url(sealPubBytes);
      if (record.webhookSealPubKey !== webhookSealPubKeyB64u) {
        record = store.put<HostIdentityRecord>(IDENTITY_TABLE, {
          ...record,
          version: (record.version ?? 0) + 1,
          webhookSealPubKey: webhookSealPubKeyB64u,
        });
      }

      const fingerprint = encodeBase64Url(crypto.sha256(pubKey)).slice(0, 12);
      const webhookSealKeyId = encodeBase64Url(crypto.sha256(sealPubBytes)).slice(0, 12);
      cached = { record, pubKey, fingerprint, webhookSealPubKeyB64u, webhookSealKeyId };
    }

    const { record, pubKey, fingerprint, webhookSealPubKeyB64u, webhookSealKeyId } = cached;

    async function getSeed(): Promise<Uint8Array> {
      const stored = await secrets.get(HOST_SEED_SECRET_ID);
      const seed = stored ? decodeBase64Url(stored) : null;
      if (!seed || seed.byteLength !== 32) {
        throw new HostError('REMOTE_IDENTITY_UNAVAILABLE');
      }
      return seed;
    }

    async function getWebhookSealPrivKey(): Promise<Uint8Array> {
      const stored = await secrets.get(WEBHOOK_SEAL_PRIV_SECRET_ID);
      const priv = stored ? decodeBase64Url(stored) : null;
      if (!priv || priv.byteLength !== 32) {
        throw new HostError('REMOTE_IDENTITY_UNAVAILABLE');
      }
      return priv;
    }

    return {
      hostId: record.hostId,
      hostPubKey: new Uint8Array(pubKey),
      hostPubKeyB64u: record.hostPubKey,
      fingerprint,
      hostName: record.hostName,
      webhookSealPubKeyB64u,
      webhookSealKeyId,
      getSeed,
      getWebhookSealPrivKey,
      async signCertificate(deviceId: string, devicePubKey: string, authEpoch: number, issuedAt = Date.now()) {
        const seed = await getSeed();
        try {
          return signDeviceCert(crypto, seed, {
            hostId: record.hostId,
            deviceId,
            devicePubKey,
            authEpoch,
            issuedAt,
          });
        } finally {
          seed.fill(0);
        }
      },
      async signWebhookSealKey(ts = Date.now()) {
        const seed = await getSeed();
        try {
          return signWebhookSealKeyRegistration(crypto, seed, {
            hostId: record.hostId,
            hostPubKey: record.hostPubKey,
            sealPubKey: webhookSealPubKeyB64u,
            keyId: webhookSealKeyId,
            ts,
          });
        } finally {
          seed.fill(0);
        }
      },
    };
  }

  return { ensure };
}
