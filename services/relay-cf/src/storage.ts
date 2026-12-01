import type { DeviceCert } from '@tidehand/remote-protocol';
import { safeEqualHex } from './auth';

export interface StoredPeer {
  peerId: string;
  role: 'host' | 'device';
  tokenHash: string;
  pubKeyHash: string | null;
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface StoredPairRequest {
  requestId: string;
  pollTokenHash: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  devicePubKey: string;
  proof: string;
  status: 'pending' | 'approved' | 'rejected';
  certJson: string | null;
  oneTimeToken: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface PendingPairPublicView {
  requestId: string;
  hostId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  devicePubKey: string;
  proof: string;
  createdAt: number;
  expiresAt: number;
}

interface PeerRow extends Record<string, SqlStorageValue> {
  peer_id: string;
  role: 'host' | 'device';
  token_hash: string;
  pub_key_hash: string | null;
  revoked: number;
  created_at: number;
  updated_at: number;
}

interface PairRequestRow extends Record<string, SqlStorageValue> {
  request_id: string;
  poll_token_hash: string;
  device_id: string;
  device_name: string;
  platform: string;
  device_pub_key: string;
  proof: string;
  status: 'pending' | 'approved' | 'rejected';
  cert_json: string | null;
  one_time_token: string | null;
  created_at: number;
  expires_at: number;
}

function mapPeer(row: PeerRow): StoredPeer {
  return {
    peerId: row.peer_id,
    role: row.role,
    tokenHash: row.token_hash,
    pubKeyHash: row.pub_key_hash,
    revoked: row.revoked === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPairRequest(row: PairRequestRow): StoredPairRequest {
  return {
    requestId: row.request_id,
    pollTokenHash: row.poll_token_hash,
    deviceId: row.device_id,
    deviceName: row.device_name,
    platform: row.platform,
    devicePubKey: row.device_pub_key,
    proof: row.proof,
    status: row.status,
    certJson: row.cert_json,
    oneTimeToken: row.one_time_token,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Zero-knowledge per-host Durable Object SQLite storage.
 * Persists ONLY anonymous peerIds, SHA-256 token hashes, and ephemeral (<= 5 min)
 * pairing state. Never stores message contents, filenames, or plaintext credentials.
 */
export class RelayHostStorage {
  constructor(private readonly sql: SqlStorage) {}

  initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS peers (
        peer_id      TEXT PRIMARY KEY,
        role         TEXT NOT NULL CHECK (role IN ('host', 'device')),
        token_hash   TEXT NOT NULL,
        pub_key_hash TEXT,
        revoked      INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS join_codes (
        code_hash    TEXT PRIMARY KEY,
        expires_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pair_requests (
        request_id      TEXT PRIMARY KEY,
        poll_token_hash TEXT NOT NULL,
        device_id       TEXT NOT NULL,
        device_name     TEXT NOT NULL,
        platform        TEXT NOT NULL,
        device_pub_key  TEXT NOT NULL,
        proof           TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        cert_json       TEXT,
        one_time_token  TEXT,
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL
      );
    `);
  }

  getPeer(peerId: string): StoredPeer | null {
    const rows = this.sql
      .exec<PeerRow>(
        'SELECT peer_id, role, token_hash, pub_key_hash, revoked, created_at, updated_at FROM peers WHERE peer_id = ?',
        peerId,
      )
      .toArray();
    return rows.length > 0 ? mapPeer(rows[0]!) : null;
  }

  findActivePeerByTokenHash(tokenHash: string): StoredPeer | null {
    const rows = this.sql
      .exec<PeerRow>(
        'SELECT peer_id, role, token_hash, pub_key_hash, revoked, created_at, updated_at FROM peers WHERE revoked = 0',
      )
      .toArray();
    for (const row of rows) {
      if (safeEqualHex(row.token_hash, tokenHash)) {
        return mapPeer(row);
      }
    }
    return null;
  }

  /**
   * Conditional write: skips SQLite UPDATE when an identical non-revoked record
   * already exists so reconnect syncs (`admit-batch`) consume zero row writes.
   */
  upsertPeerIfChanged(params: {
    peerId: string;
    role: 'host' | 'device';
    tokenHash: string;
    pubKeyHash?: string | null;
    now: number;
  }): boolean {
    const existing = this.getPeer(params.peerId);
    const nextPubKeyHash = params.pubKeyHash !== undefined ? params.pubKeyHash : (existing?.pubKeyHash ?? null);
    if (
      existing &&
      existing.role === params.role &&
      !existing.revoked &&
      existing.tokenHash === params.tokenHash &&
      existing.pubKeyHash === nextPubKeyHash
    ) {
      return false;
    }
    this.sql.exec(
      `INSERT INTO peers (peer_id, role, token_hash, pub_key_hash, revoked, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(peer_id) DO UPDATE SET
         role = excluded.role,
         token_hash = excluded.token_hash,
         pub_key_hash = excluded.pub_key_hash,
         revoked = 0,
         updated_at = excluded.updated_at`,
      params.peerId,
      params.role,
      params.tokenHash,
      nextPubKeyHash,
      existing?.createdAt ?? params.now,
      params.now,
    );
    return true;
  }

  revokePeer(peerId: string, now: number): boolean {
    const existing = this.getPeer(peerId);
    if (!existing || existing.revoked) return false;
    this.sql.exec('UPDATE peers SET revoked = 1, updated_at = ? WHERE peer_id = ?', now, peerId);
    return true;
  }

  countActiveJoinCodes(now: number): number {
    const rows = this.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM join_codes WHERE expires_at > ?', now)
      .toArray();
    return rows[0]?.cnt ?? 0;
  }

  insertJoinCode(codeHash: string, expiresAt: number): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO join_codes (code_hash, expires_at) VALUES (?, ?)',
      codeHash,
      expiresAt,
    );
  }

  consumeJoinCode(codeHash: string, now: number): 'ok' | 'invalid' | 'expired' {
    const rows = this.sql
      .exec<{ code_hash: string; expires_at: number }>(
        'SELECT code_hash, expires_at FROM join_codes WHERE code_hash = ?',
        codeHash,
      )
      .toArray();
    if (rows.length === 0) return 'invalid';
    const entry = rows[0]!;
    this.sql.exec('DELETE FROM join_codes WHERE code_hash = ?', codeHash);
    return now >= entry.expires_at ? 'expired' : 'ok';
  }

  countPendingPairRequests(now: number): number {
    const rows = this.sql
      .exec<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM pair_requests WHERE status = 'pending' AND expires_at > ?",
        now,
      )
      .toArray();
    return rows[0]?.cnt ?? 0;
  }

  insertPairRequest(req: StoredPairRequest): void {
    this.sql.exec(
      `INSERT INTO pair_requests (
         request_id, poll_token_hash, device_id, device_name, platform,
         device_pub_key, proof, status, cert_json, one_time_token, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      req.requestId,
      req.pollTokenHash,
      req.deviceId,
      req.deviceName,
      req.platform,
      req.devicePubKey,
      req.proof,
      req.status,
      req.certJson,
      req.oneTimeToken,
      req.createdAt,
      req.expiresAt,
    );
  }

  getPairRequest(requestId: string): StoredPairRequest | null {
    const rows = this.sql
      .exec<PairRequestRow>(
        `SELECT request_id, poll_token_hash, device_id, device_name, platform,
                device_pub_key, proof, status, cert_json, one_time_token, created_at, expires_at
         FROM pair_requests WHERE request_id = ?`,
        requestId,
      )
      .toArray();
    return rows.length > 0 ? mapPairRequest(rows[0]!) : null;
  }

  listPendingPairRequests(hostId: string, now: number): PendingPairPublicView[] {
    const rows = this.sql
      .exec<PairRequestRow>(
        `SELECT request_id, poll_token_hash, device_id, device_name, platform,
                device_pub_key, proof, status, cert_json, one_time_token, created_at, expires_at
         FROM pair_requests WHERE status = 'pending' AND expires_at > ?`,
        now,
      )
      .toArray();
    return rows.map((row) => ({
      requestId: row.request_id,
      hostId,
      deviceId: row.device_id,
      deviceName: row.device_name,
      platform: row.platform,
      devicePubKey: row.device_pub_key,
      proof: row.proof,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
  }

  decidePairRequest(params: {
    requestId: string;
    approve: boolean;
    cert?: DeviceCert;
    oneTimeToken?: string;
    expiresAt: number;
  }): boolean {
    const existing = this.getPairRequest(params.requestId);
    if (!existing || existing.status !== 'pending') return false;
    this.sql.exec(
      `UPDATE pair_requests
       SET status = ?, cert_json = ?, one_time_token = ?, expires_at = ?
       WHERE request_id = ?`,
      params.approve ? 'approved' : 'rejected',
      params.cert ? JSON.stringify(params.cert) : null,
      params.oneTimeToken ?? null,
      params.expiresAt,
      params.requestId,
    );
    return true;
  }

  deletePairRequest(requestId: string): void {
    this.sql.exec('DELETE FROM pair_requests WHERE request_id = ?', requestId);
  }

  pruneExpired(now: number): string[] {
    const expiredReqRows = this.sql
      .exec<{ request_id: string }>('SELECT request_id FROM pair_requests WHERE expires_at <= ?', now)
      .toArray();
    this.sql.exec('DELETE FROM join_codes WHERE expires_at <= ?', now);
    if (expiredReqRows.length > 0) {
      this.sql.exec('DELETE FROM pair_requests WHERE expires_at <= ?', now);
    }
    return expiredReqRows.map((r) => r.request_id);
  }

  nextExpiryTimestamp(): number | null {
    const rows = this.sql
      .exec<{ next_exp: number | null }>(
        `SELECT MIN(exp) AS next_exp FROM (
           SELECT MIN(expires_at) AS exp FROM join_codes
           UNION ALL
           SELECT MIN(expires_at) AS exp FROM pair_requests
         ) WHERE exp IS NOT NULL`,
      )
      .toArray();
    return rows[0]?.next_exp ?? null;
  }

  peerCount(): number {
    const rows = this.sql.exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM peers').toArray();
    return rows[0]?.cnt ?? 0;
  }
}
