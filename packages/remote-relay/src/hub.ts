import {
  MAX_FRAME_BYTES,
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  RELAY_CLOSE_VERSION_MISMATCH,
  REMOTE_PROTOCOL_VERSION,
  validateWebhookSyncReply,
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
}

export const DEFAULT_RELAY_HUB_LIMITS: RelayHubLimits = {
  idleTimeoutMs: 75_000,
  maxConnections: 1024,
  maxBulkBufferedBytes: 8 * 1024 * 1024,
  maxHardBufferedBytes: 16 * 1024 * 1024,
};

interface ActiveSocket {
  ws: WebSocket;
  peer: RelayPeerRecord;
  lastInboundAt: number;
}

/**
 * In-memory zero-knowledge WebSocket routing hub (M02).
 * Inspects only the outer RelayEnvelope routing header (`kind`, `to`, `lane`)
 * and forwards `ciphertext` verbatim without ever parsing or storing payload text.
 */
export class RelayHub {
  private readonly activeByPeer = new Map<string, ActiveSocket>();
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
    if (this.activeByPeer.size >= this.limits.maxConnections && !this.activeByPeer.has(peer.peerId)) {
      ws.close(RELAY_CLOSE_TOO_MANY_CONNECTIONS, 'too many connections');
      return;
    }

    const previous = this.activeByPeer.get(peer.peerId);
    if (previous) {
      this.activeByPeer.delete(peer.peerId);
      previous.ws.close(RELAY_CLOSE_REPLACED, 'replaced by newer connection');
    }

    const entry: ActiveSocket = { ws, peer, lastInboundAt: this.now() };
    this.activeByPeer.set(peer.peerId, entry);
    this.store.touch(peer.peerId, entry.lastInboundAt);

    const pendingWebhookCount = peer.role === 'host' ? this.hooks?.getPendingWebhookCount?.(peer.hostId) : undefined;

    this.sendEnvelope(entry, {
      v: 1,
      kind: 'registered',
      payload: {
        peerId: peer.peerId,
        hostId: peer.hostId,
        role: peer.role,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        hostOnline: this.activeByPeer.has(peer.hostId),
        ...(pendingWebhookCount !== undefined ? { pendingWebhookCount } : {}),
      },
    });

    this.broadcastPresence(peer.hostId, peer.peerId, true);

    ws.on('message', (raw) => {
      entry.lastInboundAt = this.now();
      const byteLength = Buffer.isBuffer(raw)
        ? raw.byteLength
        : Array.isArray(raw)
          ? raw.reduce((sum, b) => sum + b.byteLength, 0)
          : raw.byteLength;
      if (byteLength > MAX_FRAME_BYTES) {
        this.sendEnvelope(entry, {
          v: 1,
          kind: 'error',
          payload: { code: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_FRAME_BYTES },
        });
        return;
      }

      let env: RelayEnvelope;
      try {
        env = JSON.parse(raw.toString('utf8')) as RelayEnvelope;
      } catch {
        this.sendEnvelope(entry, { v: 1, kind: 'error', payload: { code: 'BAD_REQUEST' } });
        return;
      }

      if (!env || typeof env !== 'object' || env.v !== 1 || typeof env.kind !== 'string') {
        ws.close(RELAY_CLOSE_VERSION_MISMATCH, 'unsupported protocol version');
        return;
      }

      if (env.kind === 'ping') {
        this.sendEnvelope(entry, { v: 1, kind: 'pong', msgId: env.msgId });
        return;
      }

      if (env.kind === 'webhook.reply' && peer.role === 'host') {
        const reply = validateWebhookSyncReply(env.payload);
        if (reply) {
          this.hooks?.onHostWebhookReply?.(peer.hostId, reply);
        }
        return;
      }

      if (env.kind === 'forward') {
        this.forward(entry, env);
      }
    });

    ws.on('close', () => {
      if (this.activeByPeer.get(peer.peerId) === entry) {
        this.activeByPeer.delete(peer.peerId);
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

  disconnectPeer(peerId: string, code = RELAY_CLOSE_DEVICE_REMOVED, reason = 'device removed'): void {
    const entry = this.activeByPeer.get(peerId);
    if (!entry) return;
    this.activeByPeer.delete(peerId);
    entry.ws.close(code, reason);
    this.broadcastPresence(entry.peer.hostId, peerId, false, 'revoked');
  }

  closeAll(code = 1001, reason = 'relay shutting down'): void {
    clearInterval(this.idleTimer);
    for (const entry of [...this.activeByPeer.values()]) {
      entry.ws.close(code, reason);
    }
    this.activeByPeer.clear();
  }

  private forward(sender: ActiveSocket, env: RelayEnvelope): void {
    const targetId = typeof env.to === 'string' ? env.to : '';
    const target = targetId ? this.activeByPeer.get(targetId) : undefined;
    if (!target || target.peer.hostId !== sender.peer.hostId) {
      this.sendEnvelope(sender, {
        v: 1,
        kind: 'error',
        msgId: env.msgId,
        to: targetId || undefined,
        payload: { code: 'PEER_OFFLINE' },
      });
      return;
    }

    if (typeof env.ciphertext !== 'string' || env.ciphertext.length === 0) {
      this.sendEnvelope(sender, {
        v: 1,
        kind: 'error',
        msgId: env.msgId,
        payload: { code: 'BAD_REQUEST' },
      });
      return;
    }

    const lane = env.lane === 'bulk' ? 'bulk' : 'control';
    if (lane === 'bulk' && target.ws.bufferedAmount > this.limits.maxBulkBufferedBytes) {
      this.sendEnvelope(sender, {
        v: 1,
        kind: 'error',
        msgId: env.msgId,
        to: targetId,
        payload: { code: 'BULK_CONGESTED' },
      });
      return;
    }

    // Authoritatively overwrite `from` so peers cannot spoof sender identity.
    const outbound: RelayEnvelope = {
      v: 1,
      kind: 'forward',
      from: sender.peer.peerId,
      to: targetId,
      ...(env.msgId ? { msgId: env.msgId } : {}),
      lane,
      ciphertext: env.ciphertext,
    };

    this.onForwardAudit?.(outbound);
    this.sendEnvelope(target, outbound);
  }

  private broadcastPresence(hostId: string, changedPeerId: string, online: boolean, reason?: string): void {
    for (const entry of this.activeByPeer.values()) {
      if (entry.peer.hostId !== hostId || entry.peer.peerId === changedPeerId) continue;
      this.sendEnvelope(entry, {
        v: 1,
        kind: 'presence',
        payload: {
          peerId: changedPeerId,
          online,
          ...(reason ? { reason } : {}),
        },
      });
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

  private sendEnvelope(entry: ActiveSocket, envelope: RelayEnvelope): boolean {
    if (entry.ws.readyState !== WebSocket.OPEN) return false;
    if (entry.ws.bufferedAmount > this.limits.maxHardBufferedBytes) {
      entry.ws.close(RELAY_CLOSE_CONGESTED, 'relay congested');
      return false;
    }
    entry.ws.send(JSON.stringify(envelope));
    return true;
  }
}
