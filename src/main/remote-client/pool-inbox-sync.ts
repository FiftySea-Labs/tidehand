/**
 * Synchronizes unified-inbox actionable counts (`decide + fix`) for paired remote hosts
 * on desktop so the host switcher badge aligns with the Unified Inbox across all hosts.
 */

import type { ConnectedHostSession } from '@tidehand/remote-client';

export function createHostActionableCountSync(deps: {
  sessions: ReadonlyMap<string, ConnectedHostSession>;
  emit: () => void;
}) {
  const countsByHost = new Map<string, number>();

  function setFromSnapshot(hostId: string, snapshot: Record<string, unknown>): void {
    const inboxSnap = snapshot.inboxSnapshot as { counts?: { actionable?: number } } | undefined;
    if (typeof inboxSnap?.counts?.actionable === 'number') {
      countsByHost.set(hostId, inboxSnap.counts.actionable);
    }
  }

  function refresh(hostId: string, session: ConnectedHostSession): void {
    if (!session.rpc.hasNegotiatedCapability('unified-inbox-v1')) return;
    void session.rpc
      .invoke<{ counts?: { actionable?: number } }>('inbox.snapshot', { includeResolved: false, limit: 1 })
      .then((snap) => {
        const count = snap?.counts?.actionable;
        if (deps.sessions.get(hostId) === session && typeof count === 'number' && countsByHost.get(hostId) !== count) {
          countsByHost.set(hostId, count);
          deps.emit();
        }
      })
      .catch(() => {
        // Legacy hosts fall back to attention.list pending counts.
      });
  }

  function get(hostId: string): number | undefined {
    return countsByHost.get(hostId);
  }

  function clear(hostId: string): void {
    countsByHost.delete(hostId);
  }

  return { setFromSnapshot, refresh, get, clear };
}
