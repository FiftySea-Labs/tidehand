import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Store } from '../../shared/host';
import type { InboxRuntimeAdapters } from './inbox-types';

const MAX_SNAPSHOT_CACHE_ENTRIES = 16;

export interface InboxSnapshotCacheLookup {
  nowMs: number;
  revision: number;
  principalId: string;
  includeResolved: boolean;
  limit: number;
}

export interface InboxSnapshotCache {
  get(params: InboxSnapshotCacheLookup): { hit?: UnifiedInboxSnapshot; adapterSig: string; preEpoch?: number };
  set(params: InboxSnapshotCacheLookup & { adapterSig: string }, snapshot: UnifiedInboxSnapshot): void;
  clear(): void;
}

/**
 * Short-lived `writeEpoch`-gated Unified Inbox snapshot cache.
 *
 * Coalesces concurrent `inbox.snapshot` reads arriving from Desktop and multiple paired
 * Mobile devices right after `notifyChanged()` broadcasts `inbox.changed`, while invalidating
 * immediately on any SQLite write (`writeEpoch`), inbox revision bump, 1-second TTL boundary,
 * or live in-memory runtime adapter change (browser takeover, CUA TCC status, QR pairing).
 */
export function createInboxSnapshotCache(store: Store, adapters: InboxRuntimeAdapters): InboxSnapshotCache {
  const entries = new Map<string, UnifiedInboxSnapshot>();

  function getStoreWriteEpoch(): number | undefined {
    const fn = (store as Store & { getWriteEpoch?: () => number }).getWriteEpoch;
    return typeof fn === 'function' ? fn.call(store) : undefined;
  }

  function buildAdapterSignature(nowMs: number): string {
    const takeovers = adapters.getBrowserTakeovers?.() ?? [];
    const tPart = takeovers.map((t) => `${t.profileKey}:${t.updatedAt ?? 0}:${t.reason ?? ''}`).join(',');
    const cua = adapters.getCuaPermissions?.();
    const cPart = cua ? `${cua.enabled ? 1 : 0}:${cua.screenRecording ?? ''}:${cua.accessibility ?? ''}` : '';
    const pairings = (adapters.getPendingPairings?.() ?? []).filter((p) => p.expiresAt > nowMs);
    const pPart = pairings.map((p) => p.requestId).join(',');
    return `${tPart}|${cPart}|${pPart}`;
  }

  function makeKey(epoch: number, params: InboxSnapshotCacheLookup, adapterSig: string): string {
    return `${epoch}\u0000${Math.floor(params.nowMs / 1000)}\u0000${params.revision}\u0000${params.principalId}\u0000${params.includeResolved ? 1 : 0}\u0000${params.limit}\u0000${adapterSig}`;
  }

  return {
    get(params) {
      const preEpoch = getStoreWriteEpoch();
      if (preEpoch === undefined) {
        return { adapterSig: '' };
      }
      const adapterSig = buildAdapterSignature(params.nowMs);
      const cached = entries.get(makeKey(preEpoch, params, adapterSig));
      return {
        preEpoch,
        adapterSig,
        ...(cached ? { hit: { ...cached, revision: params.revision, generatedAt: params.nowMs } } : {}),
      };
    },
    set(params, snapshot) {
      const postEpoch = getStoreWriteEpoch();
      if (postEpoch === undefined) return;
      const key = makeKey(postEpoch, params, params.adapterSig);
      if (entries.size >= MAX_SNAPSHOT_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, snapshot);
    },
    clear() {
      entries.clear();
    },
  };
}
