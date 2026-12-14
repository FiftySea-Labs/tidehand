import {
  type ConnectedHostSession,
  evaluateIncomingRelayEndpoint,
  type MultiHostPool,
  type PairedHostCredential,
  parseRelayEndpointTopicEvent,
  type RemoteAttentionSummary,
} from '@tidehand/remote-client';
import type { RelayEndpointDescriptor } from '@tidehand/remote-protocol';
import { createLogger } from '../diagnostics/logger';
import type { DesktopRemoteClientStorage, StoredRemoteHostIndexEntry } from './storage';

const migrationLog = createLogger('remote-client:relay-migration');

export interface DesktopRelayMigrationDeps {
  storage: DesktopRemoteClientStorage;
  indexByHost: Map<string, StoredRemoteHostIndexEntry>;
  saveIndexState: () => void;
  pool: MultiHostPool<RemoteAttentionSummary>;
  onChange: () => void;
}

export async function applyDesktopRelayEndpointUpdate(
  deps: DesktopRelayMigrationDeps,
  params: {
    hostId: string;
    incoming: RelayEndpointDescriptor;
    cutoverImminent: boolean;
    session: ConnectedHostSession;
  },
): Promise<void> {
  const { storage, indexByHost, saveIndexState, pool, onChange } = deps;
  const { hostId, incoming, cutoverImminent, session } = params;
  const cred = await storage.loadCredential(hostId).catch(() => null);
  if (!cred) return;

  const outcome = evaluateIncomingRelayEndpoint(cred, incoming, {
    supportsPinnedTransport: true,
    currentRoute: session.route,
    cutoverImminent,
  });

  if (outcome.decision === 'ignore_stale') return;

  if (outcome.decision === 'blocked') {
    void session.rpc
      .invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>)
      .catch(() => {});
    return;
  }

  if (outcome.decision === 'noop') {
    if (outcome.credChanged) {
      await storage.saveCredential(outcome.nextCred).catch(() => {});
    }
    void session.rpc
      .invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>)
      .catch(() => {});
    return;
  }

  await storage.saveCredential(outcome.nextCred);
  const idx = indexByHost.get(hostId);
  if (idx && idx.relayUrl !== outcome.nextCred.relayUrl) {
    const updatedIdx: StoredRemoteHostIndexEntry = { ...idx, relayUrl: outcome.nextCred.relayUrl };
    indexByHost.set(hostId, updatedIdx);
    saveIndexState();
  }
  pool.updateHostRelayEndpoint(hostId, {
    relayUrl: outcome.nextCred.relayUrl,
    relayPin: outcome.nextCred.relayPin,
  });
  onChange();

  try {
    await session.rpc.invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>);
  } catch {
    // Best-effort ACK; host cutover barrier also bounds wait time.
  }

  migrationLog.info('Applied authenticated relay endpoint migration for remote host', {
    hostId,
    mode: incoming.mode,
    revision: incoming.revision,
    reconnect: outcome.shouldReconnectRelay,
  });

  if (outcome.shouldReconnectRelay) {
    pool.reconnectHostNow(hostId, 'relay_migrated');
  }
}

export function syncDesktopSessionReadyMetadata(
  deps: DesktopRelayMigrationDeps,
  hostId: string,
  cred: PairedHostCredential,
  session: ConnectedHostSession,
): void {
  const { storage, pool } = deps;
  if (session.ready.overlayHints?.length) {
    pool.updateHostOverlayHints(hostId, session.ready.overlayHints);
    const prevOverlay = cred.overlayHints ?? [];
    const nextOverlay = session.ready.overlayHints;
    const changed =
      prevOverlay.length !== nextOverlay.length || prevOverlay.some((item, idx) => item !== nextOverlay[idx]);
    if (changed) {
      void storage.saveCredential({ ...cred, overlayHints: [...nextOverlay] }).catch(() => {});
    }
  }
  if (session.ready.relayEndpoint) {
    void applyDesktopRelayEndpointUpdate(deps, {
      hostId,
      incoming: session.ready.relayEndpoint,
      cutoverImminent: session.route === 'relay',
      session,
    });
  }
}

export function handleDesktopRelayTopicEvent(
  deps: DesktopRelayMigrationDeps,
  hostId: string,
  event: { topic: string; type: string; payload: Record<string, unknown> },
  session: ConnectedHostSession,
): boolean {
  const parsed = parseRelayEndpointTopicEvent(event);
  if (!parsed) return false;
  void applyDesktopRelayEndpointUpdate(deps, {
    hostId,
    incoming: parsed.relayEndpoint,
    cutoverImminent: parsed.cutoverImminent,
    session,
  });
  return true;
}
