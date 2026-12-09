import { createHash } from 'node:crypto';
import type { DeviceCert } from '@tidehand/remote-protocol';
import type { RelayMode } from './devices';
import type { HostLanServer } from './lan-server';
import type { createHostPairingCoordinator } from './pairing';
import type { HostRelayClient } from './relay-client';

type HostPairingBackend = Parameters<typeof createHostPairingCoordinator>[0]['backend'];

export interface PairingBackendHostRefs {
  getLanServer: () => HostLanServer | undefined;
  getRelayClient: () => HostRelayClient | undefined;
  isActive: () => boolean;
  onWarn: (message: string, meta: Record<string, unknown>) => void;
}

export interface ShortCodeScopeMeta {
  shortCodeScope: 'official' | 'custom' | 'lan_only';
  shortCodeEndpointHint?: string;
}

/**
 * Resolves the short-code discovery scope and optional endpoint hint shown next
 * to the Desktop pairing code when running in LAN-only or self-hosted relay mode.
 */
export function resolveShortCodeScopeMeta(
  relayMode: RelayMode | undefined,
  relayHttpUrl: string,
  lanHint?: string,
  relayRegistered = true,
): ShortCodeScopeMeta {
  const effectiveLanOnly = relayMode === 'lan_only' || (!relayRegistered && Boolean(lanHint));
  const shortCodeScope: ShortCodeScopeMeta['shortCodeScope'] = effectiveLanOnly
    ? 'lan_only'
    : relayMode === 'custom'
      ? 'custom'
      : 'official';
  const shortCodeEndpointHint =
    shortCodeScope === 'lan_only' ? lanHint : shortCodeScope === 'custom' ? relayHttpUrl : undefined;
  return {
    shortCodeScope,
    ...(shortCodeEndpointHint ? { shortCodeEndpointHint } : {}),
  };
}

/**
 * Bridges `HostPairingCoordinator` to the live LAN server and Relay client,
 * handling dual-registration of short pairing codes, commit-reveal host nonces,
 * and automatic post-LAN relay peer admission so phones roam seamlessly.
 */
export function createRemotePairingBackend(refs: PairingBackendHostRefs): HostPairingBackend {
  return {
    async registerJoinCode(joinCodeHash: string, ttlMs: number, shortCode) {
      refs
        .getLanServer()
        ?.registerLanJoinCode(
          joinCodeHash,
          ttlMs,
          shortCode ? { lookupHash: shortCode.lookupHash, sealedOffer: shortCode.sealedOffer } : undefined,
        );
      const relayClient = refs.getRelayClient();
      if (relayClient && relayClient.status === 'online') {
        try {
          await relayClient.registerJoinCode(joinCodeHash, ttlMs, shortCode);
          return { relayRegistered: true };
        } catch (err) {
          refs.onWarn('Relay pairing code registration failed; falling back to LAN-only short code scope', {
            error: err instanceof Error ? err.message : String(err),
          });
          return { relayRegistered: false };
        }
      }
      return { relayRegistered: false };
    },
    cancelJoinCode(joinCodeHash: string) {
      refs.getLanServer()?.cancelLanJoinCode(joinCodeHash);
      const relayClient = refs.getRelayClient();
      if (relayClient && relayClient.status === 'online') {
        void relayClient.cancelJoinCode(joinCodeHash).catch((err) => {
          refs.onWarn('Relay pairing code cancellation failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    },
    async revealHostNonce(source: 'relay' | 'lan', requestId: string, hostNonce: string) {
      if (source === 'lan') {
        refs.getLanServer()?.revealLanHostNonce(requestId, hostNonce);
        return;
      }
      await refs.getRelayClient()?.revealHostNonce(requestId, hostNonce);
    },
    async sendDecision(
      source: 'relay' | 'lan',
      requestId: string,
      approve: boolean,
      cert?: DeviceCert,
      relayToken?: string,
    ) {
      if (source === 'lan') {
        refs.getLanServer()?.decideLanPairing(requestId, approve, cert, relayToken);
        // Also register the device's relay token hash on the relay if online so
        // a phone paired over local Wi-Fi can immediately roam onto cellular.
        const activeRelay = refs.getRelayClient();
        if (approve && cert && relayToken && activeRelay && activeRelay.status === 'online') {
          const tokenHash = createHash('sha256').update(relayToken, 'utf8').digest('hex');
          await activeRelay.admitPeer(cert.deviceId, tokenHash).catch((err) => {
            refs.onWarn('Initial relay peer admission failed after LAN pairing; scheduling retry', {
              deviceId: cert.deviceId,
              error: err instanceof Error ? err.message : String(err),
            });
            const retryTimer = setTimeout(() => {
              if (refs.isActive() && refs.getRelayClient() === activeRelay && activeRelay.status === 'online') {
                void activeRelay.admitPeer(cert.deviceId, tokenHash).catch((retryErr) => {
                  refs.onWarn('Retry relay peer admission failed', {
                    deviceId: cert.deviceId,
                    error: retryErr instanceof Error ? retryErr.message : String(retryErr),
                  });
                });
              }
            }, 3_000);
            retryTimer.unref?.();
          });
        }
        return;
      }
      await refs.getRelayClient()?.decidePairing(requestId, approve, cert, relayToken);
    },
  };
}
