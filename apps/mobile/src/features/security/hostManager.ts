import type { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import {
  createMobileCredentialStore,
  type PairedHostCredential,
  type SecretStorageAdapter,
} from '../../transport/secureStore';

export interface HostMediaCacheAdapter {
  wipeHostMedia(hostId: string): Promise<void>;
}

const HOST_INDEX_KEY = 'tidehand.remote.hostIndex';

/**
 * Multi-host registry & revocation atomic-wipe manager for Mobile (M16 §2.2).
 */
export function createMobileHostManager(params: {
  secrets: SecretStorageAdapter;
  workspaceCache: WorkspaceFrameCache;
  mediaCache?: HostMediaCacheAdapter;
}) {
  const creds = createMobileCredentialStore(params.secrets);

  async function readHostIds(): Promise<string[]> {
    const raw = await params.secrets.getItemAsync(HOST_INDEX_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  async function writeHostIds(ids: string[]): Promise<void> {
    if (ids.length === 0) await params.secrets.deleteItemAsync(HOST_INDEX_KEY);
    else await params.secrets.setItemAsync(HOST_INDEX_KEY, JSON.stringify([...new Set(ids)]));
  }

  return {
    async listHosts(): Promise<PairedHostCredential[]> {
      const ids = await readHostIds();
      const out: PairedHostCredential[] = [];
      for (const id of ids) {
        const cred = await creds.loadCredential(id);
        if (cred) out.push(cred);
      }
      return out.sort((a, b) => b.pairedAt - a.pairedAt);
    },

    async getActiveHost(): Promise<PairedHostCredential | null> {
      const activeId = await creds.getActiveHostId();
      if (!activeId) return null;
      return creds.loadCredential(activeId);
    },

    async registerPairedHost(cred: PairedHostCredential): Promise<void> {
      await creds.saveCredential(cred);
      const ids = await readHostIds();
      if (!ids.includes(cred.hostId)) {
        ids.push(cred.hostId);
        await writeHostIds(ids);
      }
    },

    async switchActiveHost(hostId: string): Promise<PairedHostCredential | null> {
      const cred = await creds.loadCredential(hostId);
      if (!cred) return null;
      await creds.setActiveHostId(hostId);
      return cred;
    },

    async renameHost(hostId: string, alias: string): Promise<PairedHostCredential | null> {
      const trimmed = alias.trim();
      if (!trimmed) return null;
      const cred = await creds.loadCredential(hostId);
      if (!cred) return null;
      const updated: PairedHostCredential = { ...cred, hostName: trimmed };
      await creds.saveCredential(updated);
      return updated;
    },

    async updateHostLanHint(hostId: string, lanHint: string): Promise<PairedHostCredential | null> {
      const trimmed = lanHint.trim();
      if (!trimmed) return null;
      const cred = await creds.loadCredential(hostId);
      if (!cred || cred.lanHint === trimmed) return cred;
      const updated: PairedHostCredential = { ...cred, lanHint: trimmed };
      await creds.saveCredential(updated);
      return updated;
    },

    async updateHostOverlayHints(
      hostId: string,
      overlayHints: readonly string[],
    ): Promise<PairedHostCredential | null> {
      const next = [...new Set(overlayHints.map((item) => item.trim()).filter(Boolean))].slice(0, 8);
      const cred = await creds.loadCredential(hostId);
      if (!cred) return null;
      const prev = cred.overlayHints ?? [];
      if (prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
        return cred;
      }
      const updated: PairedHostCredential = { ...cred, overlayHints: next };
      await creds.saveCredential(updated);
      return updated;
    },

    async updateHostRelayEndpoint(
      hostId: string,
      endpoint: { relayUrl: string; relayPin?: string; relayConfigRevision: number },
    ): Promise<PairedHostCredential | null> {
      const cred = await creds.loadCredential(hostId);
      if (!cred) return null;
      const nextUrl = endpoint.relayUrl.trim();
      const nextPin = endpoint.relayPin?.trim() || undefined;
      if (
        cred.relayUrl === nextUrl &&
        (cred.relayPin || undefined) === nextPin &&
        cred.relayConfigRevision === endpoint.relayConfigRevision
      ) {
        return cred;
      }
      const updated: PairedHostCredential = {
        ...cred,
        relayUrl: nextUrl,
        relayConfigRevision: endpoint.relayConfigRevision,
        ...(nextPin ? { relayPin: nextPin } : {}),
      };
      if (!nextPin) {
        delete updated.relayPin;
      }
      await creds.saveCredential(updated);
      return updated;
    },

    /**
     * Atomic revocation / unpair pipeline (`AC-M16-4`):
     * wipes SecureStore credentials, offline workspace frame cache, and local
     * thumbnail/media staging for `hostId` with zero residue.
     */
    async wipeRevokedHost(hostId: string): Promise<void> {
      await Promise.all([
        creds.wipeHostCredential(hostId),
        params.workspaceCache.wipeHost(hostId),
        params.mediaCache?.wipeHostMedia(hostId) ?? Promise.resolve(),
      ]);
      const remaining = (await readHostIds()).filter((id) => id !== hostId);
      await writeHostIds(remaining);
      const currentActive = await creds.getActiveHostId();
      if (!currentActive && remaining.length > 0) {
        await creds.setActiveHostId(remaining[0]!);
      }
    },
  };
}
