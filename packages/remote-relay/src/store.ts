import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatSelfRoutingToken } from '@tidehand/remote-protocol';

export interface RelayPeerRecord {
  peerId: string;
  hostId: string;
  role: 'host' | 'device';
  tokenHash: string;
  /** Optional SHA-256 hex digest of the host's Ed25519 public key (anti-squatting). */
  pubKeyHash?: string;
  /** Monotonic timestamp of the last accepted Ed25519 host registration proof (anti-replay). */
  lastRegisterTs?: number;
  revoked?: boolean;
  createdAt: number;
  lastSeenAt?: number;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function generateRelayToken(prefix: 'th_h_' | 'th_d_', hostId?: string): { token: string; tokenHash: string } {
  const suffix = randomBytes(24).toString('base64url');
  const token = hostId
    ? formatSelfRoutingToken(prefix === 'th_h_' ? 'host' : 'device', hostId, suffix)
    : `${prefix}${suffix}`;
  return { token, tokenHash: sha256Hex(token) };
}

/**
 * Minimal peer registry for the zero-knowledge relay.
 * Stores ONLY anonymous peerIds, hostId pairing domain, and SHA-256 token hashes.
 * Never persists message contents, device names, or pairing secrets.
 */
export class RelayPeerStore {
  private readonly peers = new Map<string, RelayPeerRecord>();
  private readonly filePath?: string;

  constructor(dataDir?: string) {
    if (dataDir) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.filePath = join(dataDir, 'peers.json');
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { peers?: RelayPeerRecord[] };
      if (Array.isArray(parsed.peers)) {
        for (const peer of parsed.peers) {
          if (
            peer &&
            typeof peer.peerId === 'string' &&
            typeof peer.hostId === 'string' &&
            typeof peer.tokenHash === 'string'
          ) {
            this.peers.set(peer.peerId, peer);
          }
        }
      }
    } catch {
      // Ignore corrupt cache and start clean.
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ peers: [...this.peers.values()] }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  upsertPeer(record: RelayPeerRecord): RelayPeerRecord {
    this.peers.set(record.peerId, record);
    this.persist();
    return record;
  }

  getPeer(peerId: string): RelayPeerRecord | undefined {
    return this.peers.get(peerId);
  }

  findByToken(rawToken: string): RelayPeerRecord | undefined {
    const hash = sha256Hex(rawToken);
    for (const peer of this.peers.values()) {
      if (!peer.revoked && safeEqualHex(peer.tokenHash, hash)) {
        return peer;
      }
    }
    return undefined;
  }

  /**
   * Constant-time token lookup across both active and revoked peers so `/v1/ws`
   * can close offline-revoked devices with `4410 DEVICE_REVOKED` instead of HTTP `401`.
   */
  findByTokenIncludingRevoked(rawToken: string): RelayPeerRecord | undefined {
    const hash = sha256Hex(rawToken);
    for (const peer of this.peers.values()) {
      if (safeEqualHex(peer.tokenHash, hash)) {
        return peer;
      }
    }
    return undefined;
  }

  revokePeer(hostId: string, peerId: string): RelayPeerRecord | undefined {
    const peer = this.peers.get(peerId);
    if (!peer || peer.hostId !== hostId) return undefined;
    const updated: RelayPeerRecord = { ...peer, revoked: true };
    this.peers.set(peerId, updated);
    this.persist();
    return updated;
  }

  listHostPeers(hostId: string): RelayPeerRecord[] {
    return [...this.peers.values()].filter((p) => p.hostId === hostId && !p.revoked);
  }

  touch(peerId: string, now: number): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.lastSeenAt = now;
  }
}
