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
  isCurrentSession: (hostId: string, session: ConnectedHostSession) => boolean;
  onChange: () => void;
}

// Serialize per-(storage, hostId) credential read-modify-write operations so concurrent
// `session.ready` metadata updates (`overlayHints`, `relayEndpoint`) and live topic events
// never overwrite each other or trigger duplicate reconnects.
const hostWriteQueuesByStorage = new WeakMap<DesktopRemoteClientStorage, Map<string, Promise<void>>>();

function serializeHostCredWrite(
  storage: DesktopRemoteClientStorage,
  hostId: string,
  work: () => Promise<void>,
): Promise<void> {
  let map = hostWriteQueuesByStorage.get(storage);
  if (!map) {
    map = new Map<string, Promise<void>>();
    hostWriteQueuesByStorage.set(storage, map);
  }
  const prev = map.get(hostId) ?? Promise.resolve();
  const next = prev.then(work, work);
  const tail = next.catch(() => {});
  map.set(hostId, tail);
  void tail.finally(() => {
    if (map?.get(hostId) === tail) {
      map.delete(hostId);
    }
  });
  return next;
}

export function applyDesktopRelayEndpointUpdate(
  deps: DesktopRelayMigrationDeps,
  params: {
    hostId: string;
    incoming: RelayEndpointDescriptor;
    cutoverImminent: boolean;
    session: ConnectedHostSession;
  },
): Promise<void> {
  const { storage, indexByHost, saveIndexState, pool, isCurrentSession, onChange } = deps;
  const { hostId, incoming, cutoverImminent, session } = params;
  return serializeHostCredWrite(storage, hostId, async () => {
    if (!isCurrentSession(hostId, session)) return;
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
        try {
          await storage.saveCredential(outcome.nextCred);
        } catch {
          return;
        }
      }
      void session.rpc
        .invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>)
        .catch(() => {});
      return;
    }

    try {
      await storage.saveCredential(outcome.nextCred);
    } catch (err) {
      migrationLog.warn('Failed to persist migrated relay credential for remote host; skipping ACK', {
        hostId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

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

    if (!isCurrentSession(hostId, session)) return;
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

    if (outcome.shouldReconnectRelay && isCurrentSession(hostId, session)) {
      pool.reconnectHostNow(hostId, 'relay_migrated');
    }
  });
}

export function syncDesktopSessionReadyMetadata(
  deps: DesktopRelayMigrationDeps,
  hostId: string,
  _cred: PairedHostCredential,
  session: ConnectedHostSession,
): void {
  const { storage, pool } = deps;
  if (session.ready.overlayHints?.length) {
    const nextOverlay = [...session.ready.overlayHints];
    pool.updateHostOverlayHints(hostId, nextOverlay);
    void serializeHostCredWrite(storage, hostId, async () => {
      const latest = await storage.loadCredential(hostId).catch(() => null);
      if (!latest) return;
      const prevOverlay = latest.overlayHints ?? [];
      const changed =
        prevOverlay.length !== nextOverlay.length || prevOverlay.some((item, idx) => item !== nextOverlay[idx]);
      if (changed) {
        await storage.saveCredential({ ...latest, overlayHints: nextOverlay }).catch(() => {});
      }
    });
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
  event: { topic: string; type: string; payload?: Record<string, unknown> },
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
