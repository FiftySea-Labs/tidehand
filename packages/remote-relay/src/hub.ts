import {
  buildPresenceEnvelope,
  buildRegisteredEnvelope,
  buildRelayErrorEnvelope,
  evaluateRelayBurstWindow,
  MAX_FRAME_BYTES,
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  routeRelayInboundFrame,
  type RelayBurstBucket,
  type RelayBurstLimits,
  type RelayEnvelope,
  type WebhookSyncReply,
} from '@tidehand/remote-protocol';
import WebSocket from 'ws';
import type { RelayPeerRecord, RelayPeerStore } from './store';

export interface RelayHubLimits {
  idleTimeoutMs: number;
  maxConnections: number;
  maxBulkBufferedBytes: number;
  maxHardBufferedBytes: number;
  drainWatchMs?: number;
  burstLimits?: RelayBurstLimits;
}

export const DEFAULT_RELAY_DRAIN_WATCH_MS = 100;

export const DEFAULT_RELAY_HUB_LIMITS: RelayHubLimits = {
  idleTimeoutMs: 75_000,
  maxConnections: 1024,
  maxBulkBufferedBytes: 8 * 1024 * 1024,
  maxHardBufferedBytes: 16 * 1024 * 1024,
  drainWatchMs: DEFAULT_RELAY_DRAIN_WATCH_MS,
  burstLimits: {
    windowMs: 5_000,
    maxBulkFramesPerWindow: 400,
    maxHardFramesPerWindow: 800,
  },
};

interface ActiveSocket {
  ws: WebSocket;
  peer: RelayPeerRecord;
  lastInboundAt: number;
  drainWatchTimer?: ReturnType<typeof setTimeout>;
  lastObservedBufferedBytes?: number;
}

/**
 * In-memory zero-knowledge WebSocket routing hub (M02).
 * Inspects only the outer RelayEnvelope routing header (`kind`, `to`, `lane`)
 * and forwards `ciphertext` verbatim without ever parsing or storing payload text.
 */
export class RelayHub {
  private readonly activeByPeer = new Map<string, ActiveSocket>();
  private readonly burstBuckets = new Map<string, RelayBurstBucket>();
  private readonly idleTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: RelayPeerStore,
    private readonly now: () => number = Date.now,
    private readonly limits: RelayHubLimits = DEFAULT_RELAY_HUB_LIMITS,
    private readonly onForwardAudit?: (envelope: RelayEnvelope) => void,
    private readonly hooks?: {
      getPendingWebhookCount?: (hostId: string) => number;
      onHostWebhookReply?: (hostId: string, reply: WebhookSyncReply) => void;
    },
  ) {
    this.idleTimer = setInterval(() => this.sweepIdle(), Math.min(25_000, limits.idleTimeoutMs));
    this.idleTimer.unref?.();
  }

  get onlineCount(): number {
    return this.activeByPeer.size;
  }

  isOnline(peerId: string): boolean {
    return this.activeByPeer.has(peerId);
  }

  attach(ws: WebSocket, peer: RelayPeerRecord): void {
    ws.on('error', () => undefined);
    if (this.activeByPeer.size >= this.limits.maxConnections && !this.activeByPeer.has(peer.peerId)) {
      ws.close(RELAY_CLOSE_TOO_MANY_CONNECTIONS, 'too many connections');
      return;
    }

    const previous = this.activeByPeer.get(peer.peerId);
    if (previous) {
      this.clearDrainWatch(previous);
      this.activeByPeer.delete(peer.peerId);
      previous.ws.close(RELAY_CLOSE_REPLACED, 'replaced by newer connection');
    }

    const entry: ActiveSocket = { ws, peer, lastInboundAt: this.now() };
    this.activeByPeer.set(peer.peerId, entry);
    this.store.touch(peer.peerId, entry.lastInboundAt);

    const pendingWebhookCount = peer.role === 'host' ? this.hooks?.getPendingWebhookCount?.(peer.hostId) : undefined;

    this.sendEnvelope(
      entry,
      buildRegisteredEnvelope({
        peerId: peer.peerId,
        hostId: peer.hostId,
        role: peer.role,
        hostOnline: this.activeByPeer.has(peer.hostId),
        pendingWebhookCount,
      }),
    );

    this.broadcastPresence(peer.hostId, peer.peerId, true);

    ws.on('message', (raw) => {
      entry.lastInboundAt = this.now();
      const byteLength = Buffer.isBuffer(raw)
        ? raw.byteLength
        : Array.isArray(raw)
          ? raw.reduce((sum, b) => sum + b.byteLength, 0)
          : raw.byteLength;
      const decision = routeRelayInboundFrame({
        sender: { peerId: peer.peerId, hostId: peer.hostId, role: peer.role },
        byteLength,
        rawText: byteLength <= MAX_FRAME_BYTES ? raw.toString('utf8') : '',
        resolveTarget: (targetId) => {
          const target = this.activeByPeer.get(targetId);
          if (!target || target.peer.hostId !== peer.hostId) return { exists: false };
          return { exists: true, bulkCongested: target.ws.bufferedAmount > this.limits.maxBulkBufferedBytes };
        },
      });
      if (decision.action === 'reply') {
        this.sendEnvelope(entry, decision.envelope);
      } else if (decision.action === 'close') {
        ws.close(decision.code, decision.reason);
      } else if (decision.action === 'webhook_reply') {
        this.hooks?.onHostWebhookReply?.(peer.hostId, decision.reply);
      } else if (decision.action === 'forward') {
        const burstLimits = this.limits.burstLimits ?? DEFAULT_RELAY_HUB_LIMITS.burstLimits;
        if (burstLimits) {
          const lane = decision.envelope.lane === 'bulk' ? 'bulk' : 'control';
          const verdict = evaluateRelayBurstWindow(
            this.burstBuckets,
            peer.peerId,
            lane,
            entry.lastInboundAt,
            burstLimits,
          );
          if (verdict === 'hard_congested') {
            ws.close(RELAY_CLOSE_CONGESTED, 'rate limit exceeded');
            return;
          }
          if (verdict === 'bulk_congested') {
            this.sendEnvelope(entry, buildRelayErrorEnvelope({ code: 'CONGESTED', msgId: decision.envelope.msgId }));
            return;
          }
        }
        const target = this.activeByPeer.get(decision.targetId);
        if (!target) return;
        this.onForwardAudit?.(decision.envelope);
        this.sendEnvelope(target, decision.envelope);
      }
    });

    ws.on('close', () => {
      this.clearDrainWatch(entry);
      if (this.activeByPeer.get(peer.peerId) === entry) {
        this.activeByPeer.delete(peer.peerId);
        this.burstBuckets.delete(peer.peerId);
        this.broadcastPresence(
          peer.hostId,
          peer.peerId,
          false,
          peer.role === 'host' ? 'host_offline' : 'device_offline',
        );
      }
    });
  }

  notifyHost(hostId: string, payload: Record<string, unknown>): void {
    const hostConn = this.activeByPeer.get(hostId);
    if (!hostConn) return;
    this.sendEnvelope(hostConn, { v: 1, kind: 'presence', payload });
  }

  sendHostEnvelope(hostId: string, envelope: RelayEnvelope): boolean {
    const hostConn = this.activeByPeer.get(hostId);
    if (!hostConn) return false;
    return this.sendEnvelope(hostConn, envelope);
  }

  disconnectPeer(
    peerId: string,
    code = RELAY_CLOSE_DEVICE_REMOVED,
    reason = 'device removed',
    broadcastReason?: string,
  ): void {
    const entry = this.activeByPeer.get(peerId);
    if (!entry) return;
    this.clearDrainWatch(entry);
    this.activeByPeer.delete(peerId);
    this.burstBuckets.delete(peerId);
    entry.ws.close(code, reason);
    if (broadcastReason) {
      this.broadcastPresence(entry.peer.hostId, peerId, false, broadcastReason);
    }
  }

  closeAll(code = 1001, reason = 'relay shutting down'): void {
    clearInterval(this.idleTimer);
    for (const entry of [...this.activeByPeer.values()]) {
      this.clearDrainWatch(entry);
      entry.ws.close(code, reason);
    }
    this.activeByPeer.clear();
  }

  private broadcastPresence(hostId: string, changedPeerId: string, online: boolean, reason?: string): void {
    const envelope = buildPresenceEnvelope({ peerId: changedPeerId, online, reason });
    for (const entry of this.activeByPeer.values()) {
      if (entry.peer.hostId !== hostId || entry.peer.peerId === changedPeerId) continue;
      this.sendEnvelope(entry, envelope);
    }
  }

  private sweepIdle(): void {
    const now = this.now();
    for (const entry of [...this.activeByPeer.values()]) {
      if (now - entry.lastInboundAt > this.limits.idleTimeoutMs) {
        entry.ws.terminate();
      }
    }
  }

  private clearDrainWatch(entry: ActiveSocket): void {
    if (entry.drainWatchTimer) {
      clearTimeout(entry.drainWatchTimer);
      entry.drainWatchTimer = undefined;
    }
    entry.lastObservedBufferedBytes = undefined;
  }

  private scheduleDrainWatch(entry: ActiveSocket): void {
    if (entry.drainWatchTimer) return;
    const watchMs = Math.max(10, this.limits.drainWatchMs ?? DEFAULT_RELAY_DRAIN_WATCH_MS);
    entry.lastObservedBufferedBytes = entry.ws.bufferedAmount;
    const arm = () => {
      entry.drainWatchTimer = setTimeout(() => {
        entry.drainWatchTimer = undefined;
        if (entry.ws.readyState !== WebSocket.OPEN || this.activeByPeer.get(entry.peer.peerId) !== entry) {
          entry.lastObservedBufferedBytes = undefined;
          return;
        }
        const currentBuffered = entry.ws.bufferedAmount;
        if (currentBuffered <= this.limits.maxHardBufferedBytes) {
          entry.lastObservedBufferedBytes = undefined;
          return;
        }
        const previousBuffered = entry.lastObservedBufferedBytes;
        if (previousBuffered !== undefined && currentBuffered < previousBuffered) {
          // Socket is actively draining; record progress and re-arm for another window.
          entry.lastObservedBufferedBytes = currentBuffered;
          arm();
          return;
        }
        // Buffer remained above the hard limit with zero drain progress over the watch window.
        entry.lastObservedBufferedBytes = undefined;
        entry.ws.close(RELAY_CLOSE_CONGESTED, 'relay congested');
      }, watchMs);
      entry.drainWatchTimer.unref?.();
    };
    arm();
  }

  private sendEnvelope(entry: ActiveSocket, envelope: RelayEnvelope): boolean {
    if (entry.ws.readyState !== WebSocket.OPEN) return false;
    if (entry.ws.bufferedAmount > this.limits.maxHardBufferedBytes) {
      this.scheduleDrainWatch(entry);
      return false;
    }
    entry.ws.send(JSON.stringify(envelope));
    return true;
  }
}
