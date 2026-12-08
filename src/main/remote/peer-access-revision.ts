/**
 * Monotonic access-revision tracker for remote peers and hosts.
 *
 * Bumping a peer's revision immediately on revocation, disablement, removal,
 * or ACL change partitions cached reads (such as model catalogs) and ensures
 * slow in-flight responses started prior to revocation can never resurrect
 * revoked model sources or stale state.
 */

export type PeerAccessStatus = 'active' | 'disabled' | 'revoked';

export interface PeerAccessState {
  revision: number;
  status: PeerAccessStatus;
  updatedAt: number;
  reason?: string;
}

export interface RevisionedReadResult<T> {
  fresh: boolean;
  revision: string;
  value?: T;
}

export class AccessRevisionTracker {
  private globalRevision = 1;
  /** Bumped exclusively on host-wide ACL/disconnect-all invalidations so Peer B revocation never fails Peer A RPCs. */
  private globalAclRevision = 1;
  private readonly peers = new Map<string, PeerAccessState>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Returns a deterministic cache partition token.
   * When `peerId` is omitted, returns the monotonic global revision.
   * When `peerId` is supplied, encodes `globalAclRevision`, peer revision, and status.
   */
  getRevision(peerId?: string): string {
    if (!peerId) return String(this.globalRevision);
    const entry = this.peers.get(peerId);
    if (!entry) return `${this.globalAclRevision}:0:active`;
    return `${this.globalAclRevision}:${entry.revision}:${entry.status}`;
  }

  getGlobalRevision(): number {
    return this.globalRevision;
  }

  getGlobalAclRevision(): number {
    return this.globalAclRevision;
  }

  getPeerState(peerId: string): Readonly<PeerAccessState> | undefined {
    return this.peers.get(peerId);
  }

  isPeerRevoked(peerId: string): boolean {
    return this.peers.get(peerId)?.status === 'revoked';
  }

  isPeerDisabled(peerId: string): boolean {
    return this.peers.get(peerId)?.status === 'disabled';
  }

  isPeerBlocked(peerId: string): boolean {
    const status = this.peers.get(peerId)?.status;
    return status === 'revoked' || status === 'disabled';
  }

  /**
   * Lists peer IDs currently marked as revoked or disabled.
   */
  listBlockedPeerIds(): Set<string> {
    const blocked = new Set<string>();
    for (const [peerId, state] of this.peers.entries()) {
      if (state.status === 'revoked' || state.status === 'disabled') {
        blocked.add(peerId);
      }
    }
    return blocked;
  }

  bumpGlobal(): number {
    this.globalRevision += 1;
    this.globalAclRevision += 1;
    return this.globalRevision;
  }

  bumpPeer(peerId: string, reason?: string): string {
    const prev = this.peers.get(peerId);
    const nextRevision = (prev?.revision ?? 0) + 1;
    this.globalRevision += 1;
    const status: PeerAccessStatus = prev?.status ?? 'active';
    this.peers.set(peerId, {
      revision: nextRevision,
      status,
      updatedAt: this.now(),
      ...(reason ? { reason } : {}),
    });
    return this.getRevision(peerId);
  }

  markRevoked(peerId: string, reason = 'revoked'): string {
    const prev = this.peers.get(peerId);
    const nextRevision = (prev?.revision ?? 0) + 1;
    this.globalRevision += 1;
    this.peers.set(peerId, {
      revision: nextRevision,
      status: 'revoked',
      updatedAt: this.now(),
      reason,
    });
    return this.getRevision(peerId);
  }

  markDisabled(peerId: string, reason = 'disabled'): string {
    const prev = this.peers.get(peerId);
    const nextRevision = (prev?.revision ?? 0) + 1;
    this.globalRevision += 1;
    this.peers.set(peerId, {
      revision: nextRevision,
      status: 'disabled',
      updatedAt: this.now(),
      reason,
    });
    return this.getRevision(peerId);
  }

  markActive(peerId: string, reason = 'active'): string {
    const prev = this.peers.get(peerId);
    const nextRevision = (prev?.revision ?? 0) + 1;
    this.globalRevision += 1;
    this.peers.set(peerId, {
      revision: nextRevision,
      status: 'active',
      updatedAt: this.now(),
      reason,
    });
    return this.getRevision(peerId);
  }

  removePeer(peerId: string, reason = 'removed'): string {
    return this.markRevoked(peerId, reason);
  }

  /**
   * Returns true iff `peerId` is neither revoked nor disabled and its current
   * revision still exactly matches `capturedRevision`.
   */
  isCurrent(peerId: string, capturedRevision: string): boolean {
    if (this.isPeerBlocked(peerId)) return false;
    return this.getRevision(peerId) === capturedRevision;
  }

  /**
   * Executes an asynchronous read guarded by `peerId`'s access revision.
   * If the peer is already blocked or its revision changes while `fn` is in flight,
   * returns `{ fresh: false }` and discards the stale value.
   */
  async runGuardedRead<T>(peerId: string, fn: () => Promise<T>): Promise<RevisionedReadResult<T>> {
    const captured = this.getRevision(peerId);
    if (this.isPeerBlocked(peerId)) {
      return { fresh: false, revision: captured };
    }
    const value = await fn();
    if (!this.isCurrent(peerId, captured)) {
      return { fresh: false, revision: this.getRevision(peerId) };
    }
    return { fresh: true, revision: captured, value };
  }

  /**
   * Creates a lightweight cache partitioned by `(peerId, accessRevision)`.
   * Entries from older revisions are ignored and evicted automatically.
   */
  createPartitionedCache<TValue>() {
    const entries = new Map<string, { revision: string; value: TValue }>();

    const keyFor = (peerId: string, subKey: string) => `${peerId}\0${subKey}`;

    return {
      get: (peerId: string, subKey = 'default'): TValue | undefined => {
        if (this.isPeerBlocked(peerId)) {
          entries.delete(keyFor(peerId, subKey));
          return undefined;
        }
        const key = keyFor(peerId, subKey);
        const cached = entries.get(key);
        if (!cached) return undefined;
        if (cached.revision !== this.getRevision(peerId)) {
          entries.delete(key);
          return undefined;
        }
        return cached.value;
      },

      set: (peerId: string, value: TValue, capturedRevision?: string, subKey = 'default'): boolean => {
        const expected = capturedRevision ?? this.getRevision(peerId);
        if (!this.isCurrent(peerId, expected)) {
          entries.delete(keyFor(peerId, subKey));
          return false;
        }
        entries.set(keyFor(peerId, subKey), { revision: expected, value });
        return true;
      },

      invalidatePeer: (peerId: string): void => {
        const prefix = `${peerId}\0`;
        for (const key of entries.keys()) {
          if (key.startsWith(prefix)) entries.delete(key);
        }
      },

      clear: (): void => {
        entries.clear();
      },
    };
  }
}

export function createAccessRevisionTracker(now: () => number = Date.now): AccessRevisionTracker {
  return new AccessRevisionTracker(now);
}
