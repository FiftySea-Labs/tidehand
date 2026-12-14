import type { DeviceCert } from '@tidehand/remote-protocol';

export interface PairedHostCredential {
  hostId: string;
  hostName: string;
  hostPubKey: string;
  relayUrl: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom IP:port relays. */
  relayPin?: string;
  /** Monotonic host relay configuration revision applied to this credential. */
  relayConfigRevision?: number;
  lanHint?: string;
  overlayHints?: string[];
  deviceId: string;
  deviceSeedB64u: string;
  cert: DeviceCert;
  relayToken?: string;
  pairedAt: number;
}

export interface SecretStorageAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
  getItemSync?(key: string): string | null;
}

const ACTIVE_HOST_KEY = 'tidehand.remote.activeHostId';
const hostCredKey = (hostId: string) => `tidehand.remote.host.${hostId}`;

export function createMobileCredentialStore(adapter: SecretStorageAdapter) {
  return {
    async getActiveHostId(): Promise<string | null> {
      return adapter.getItemAsync(ACTIVE_HOST_KEY);
    },
    async setActiveHostId(hostId: string | null): Promise<void> {
      if (!hostId) await adapter.deleteItemAsync(ACTIVE_HOST_KEY);
      else await adapter.setItemAsync(ACTIVE_HOST_KEY, hostId);
    },
    async saveCredential(cred: PairedHostCredential, options?: { setActive?: boolean }): Promise<void> {
      await adapter.setItemAsync(hostCredKey(cred.hostId), JSON.stringify(cred));
      if (options?.setActive !== false) {
        await adapter.setItemAsync(ACTIVE_HOST_KEY, cred.hostId);
      }
    },
    async loadCredential(hostId: string): Promise<PairedHostCredential | null> {
      const raw = await adapter.getItemAsync(hostCredKey(hostId));
      if (!raw) return null;
      try {
        return JSON.parse(raw) as PairedHostCredential;
      } catch {
        return null;
      }
    },
    async wipeHostCredential(hostId: string): Promise<void> {
      await adapter.deleteItemAsync(hostCredKey(hostId));
      const active = await adapter.getItemAsync(ACTIVE_HOST_KEY);
      if (active === hostId) await adapter.deleteItemAsync(ACTIVE_HOST_KEY);
    },
  };
}
