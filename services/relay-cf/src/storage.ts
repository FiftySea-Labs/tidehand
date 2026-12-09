import type {
  DeviceCert,
  SealedWebhookEnvelope,
  WebhookEndpointSyncEntry,
  WebhookOfflinePolicy,
  WebhookPendingDelivery,
} from '@tidehand/remote-protocol';
import { safeEqualHex } from './auth';

export interface StoredPeer {
  peerId: string;
  role: 'host' | 'device';
  tokenHash: string;
  pubKeyHash: string | null;
  lastRegisterTs: number | null;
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
  mode: 'qr' | 'short_code';
  deviceNonce: string | null;
  hostNonce: string | null;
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
  mode?: 'qr' | 'short_code';
  deviceNonce?: string;
  createdAt: number;
  expiresAt: number;
}

interface PeerRow extends Record<string, SqlStorageValue> {
  peer_id: string;
  role: 'host' | 'device';
  token_hash: string;
  pub_key_hash: string | null;
  last_register_ts: number | null;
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
  mode: string | null;
  device_nonce: string | null;
  host_nonce: string | null;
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
    lastRegisterTs: typeof row.last_register_ts === 'number' ? row.last_register_ts : null,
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
    mode: row.mode === 'short_code' ? 'short_code' : 'qr',
    deviceNonce: row.device_nonce ?? null,
    hostNonce: row.host_nonce ?? null,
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
export interface StoredWebhookSealKey {
  keyId: string;
  sealPubKey: string;
  updatedAt: number;
}

export interface StoredWebhookEndpoint {
  endpointId: string;
  tokenHash: string;
  enabled: boolean;
  offlinePolicy: WebhookOfflinePolicy;
  maxBodyBytes: number;
  allowSyncReply: boolean;
  allowAuthorizationHeader: boolean;
  extraHeaders: string[];
  updatedAt: number;
}

interface WebhookEndpointRow extends Record<string, SqlStorageValue> {
  endpoint_id: string;
  token_hash: string;
  enabled: number;
  offline_policy: string;
  max_body_bytes: number;
  allow_sync_reply: number;
  allow_auth_header: number;
  extra_headers_json: string | null;
  updated_at: number;
}

interface WebhookInboxRow extends Record<string, SqlStorageValue> {
  seq: number;
  delivery_id: string;
  endpoint_id: string;
  relay_received_at: number;
  expires_at: number;
  byte_size: number;
  sealed_json: string;
}

function mapWebhookEndpoint(row: WebhookEndpointRow): StoredWebhookEndpoint {
  let extraHeaders: string[] = [];
  if (row.extra_headers_json) {
    try {
      const parsed = JSON.parse(row.extra_headers_json);
      if (Array.isArray(parsed)) extraHeaders = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      extraHeaders = [];
    }
  }
  return {
    endpointId: row.endpoint_id,
    tokenHash: row.token_hash,
    enabled: row.enabled === 1,
    offlinePolicy: row.offline_policy === 'reject_503' ? 'reject_503' : 'buffer_202',
    maxBodyBytes: row.max_body_bytes,
    allowSyncReply: row.allow_sync_reply === 1,
    allowAuthorizationHeader: row.allow_auth_header === 1,
    extraHeaders,
    updatedAt: row.updated_at,
  };
}

function utcDayKey(nowMs: number): { dayUtc: string; resetAt: number } {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const nextMidnight = Date.UTC(y, d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return { dayUtc: `${y}-${m}-${day}`, resetAt: nextMidnight };
}

export class RelayHostStorage {
  constructor(private readonly sql: SqlStorage) {}

  initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS peers (
        peer_id          TEXT PRIMARY KEY,
        role             TEXT NOT NULL CHECK (role IN ('host', 'device')),
        token_hash       TEXT NOT NULL,
        pub_key_hash     TEXT,
        last_register_ts INTEGER,
        revoked          INTEGER NOT NULL DEFAULT 0,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS join_codes (
        code_hash               TEXT PRIMARY KEY,
        expires_at              INTEGER NOT NULL,
        short_code_shard_key    TEXT,
        short_code_lookup_hash  TEXT
      );

      CREATE TABLE IF NOT EXISTS pair_requests (
        request_id      TEXT PRIMARY KEY,
        poll_token_hash TEXT NOT NULL,
        device_id       TEXT NOT NULL,
        device_name     TEXT NOT NULL,
        platform        TEXT NOT NULL,
        device_pub_key  TEXT NOT NULL,
        proof           TEXT NOT NULL,
        mode            TEXT NOT NULL DEFAULT 'qr',
        device_nonce    TEXT,
        host_nonce      TEXT,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        cert_json       TEXT,
        one_time_token  TEXT,
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_seal_keys (
        slot         TEXT PRIMARY KEY,
        key_id       TEXT NOT NULL,
        seal_pub_key TEXT NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_endpoints (
        endpoint_id        TEXT PRIMARY KEY,
        token_hash         TEXT NOT NULL,
        enabled            INTEGER NOT NULL DEFAULT 1,
        offline_policy     TEXT NOT NULL DEFAULT 'buffer_202',
        max_body_bytes     INTEGER NOT NULL,
        allow_sync_reply   INTEGER NOT NULL DEFAULT 1,
        allow_auth_header  INTEGER NOT NULL DEFAULT 0,
        extra_headers_json TEXT,
        updated_at         INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_inbox (
        seq               INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id       TEXT NOT NULL,
        endpoint_id       TEXT NOT NULL,
        relay_received_at INTEGER NOT NULL,
        expires_at        INTEGER NOT NULL,
        byte_size         INTEGER NOT NULL,
        sealed_json       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_meta (
        key TEXT PRIMARY KEY,
        val TEXT NOT NULL
      );
    `);

    // Idempotent additive column migrations for existing host DO instances.
    const safeAlter = (sqlStmt: string) => {
      try {
        this.sql.exec(sqlStmt);
      } catch {
        // Column already exists.
      }
    };
    safeAlter('ALTER TABLE peers ADD COLUMN last_register_ts INTEGER');
    safeAlter('ALTER TABLE join_codes ADD COLUMN short_code_shard_key TEXT');
    safeAlter('ALTER TABLE join_codes ADD COLUMN short_code_lookup_hash TEXT');
    safeAlter("ALTER TABLE pair_requests ADD COLUMN mode TEXT NOT NULL DEFAULT 'qr'");
    safeAlter('ALTER TABLE pair_requests ADD COLUMN device_nonce TEXT');
    safeAlter('ALTER TABLE pair_requests ADD COLUMN host_nonce TEXT');
  }

  getPeer(peerId: string): StoredPeer | null {
    const rows = this.sql
      .exec<PeerRow>(
        'SELECT peer_id, role, token_hash, pub_key_hash, last_register_ts, revoked, created_at, updated_at FROM peers WHERE peer_id = ?',
        peerId,
      )
      .toArray();
    return rows.length > 0 ? mapPeer(rows[0]!) : null;
  }

  findActivePeerByTokenHash(tokenHash: string): StoredPeer | null {
    const rows = this.sql
      .exec<PeerRow>(
        'SELECT peer_id, role, token_hash, pub_key_hash, last_register_ts, revoked, created_at, updated_at FROM peers WHERE revoked = 0',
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
   * Constant-time token-hash lookup across both active and revoked peers so `/v1/ws`
   * can distinguish an offline-revoked device (`4410 DEVICE_REVOKED`) from an unknown token (`401`).
   */
  findPeerByTokenHash(tokenHash: string): StoredPeer | null {
    const rows = this.sql
      .exec<PeerRow>(
        'SELECT peer_id, role, token_hash, pub_key_hash, last_register_ts, revoked, created_at, updated_at FROM peers',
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
    lastRegisterTs?: number | null;
    now: number;
  }): boolean {
    const existing = this.getPeer(params.peerId);
    const nextPubKeyHash = params.pubKeyHash !== undefined ? params.pubKeyHash : (existing?.pubKeyHash ?? null);
    const nextLastRegisterTs =
      params.lastRegisterTs !== undefined ? params.lastRegisterTs : (existing?.lastRegisterTs ?? null);
    if (
      existing &&
      existing.role === params.role &&
      !existing.revoked &&
      existing.tokenHash === params.tokenHash &&
      existing.pubKeyHash === nextPubKeyHash &&
      existing.lastRegisterTs === nextLastRegisterTs
    ) {
      return false;
    }
    this.sql.exec(
      `INSERT INTO peers (peer_id, role, token_hash, pub_key_hash, last_register_ts, revoked, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(peer_id) DO UPDATE SET
         role = excluded.role,
         token_hash = excluded.token_hash,
         pub_key_hash = excluded.pub_key_hash,
         last_register_ts = excluded.last_register_ts,
         revoked = 0,
         updated_at = excluded.updated_at`,
      params.peerId,
      params.role,
      params.tokenHash,
      nextPubKeyHash,
      nextLastRegisterTs,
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

  insertJoinCode(codeHash: string, expiresAt: number, shortCode?: { shardKey: string; lookupHash: string }): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO join_codes (code_hash, expires_at, short_code_shard_key, short_code_lookup_hash)
       VALUES (?, ?, ?, ?)`,
      codeHash,
      expiresAt,
      shortCode?.shardKey ?? null,
      shortCode?.lookupHash ?? null,
    );
  }

  deleteJoinCode(codeHash: string): {
    deleted: boolean;
    shortCode?: { shardKey: string; lookupHash: string };
  } {
    const rows = this.sql
      .exec<{
        short_code_shard_key: string | null;
        short_code_lookup_hash: string | null;
      }>('SELECT short_code_shard_key, short_code_lookup_hash FROM join_codes WHERE code_hash = ?', codeHash)
      .toArray();
    if (rows.length === 0) return { deleted: false };
    const entry = rows[0]!;
    this.sql.exec('DELETE FROM join_codes WHERE code_hash = ?', codeHash);
    const shortCode =
      entry.short_code_shard_key && entry.short_code_lookup_hash
        ? { shardKey: entry.short_code_shard_key, lookupHash: entry.short_code_lookup_hash }
        : undefined;
    return { deleted: true, ...(shortCode ? { shortCode } : {}) };
  }

  consumeJoinCode(
    codeHash: string,
    now: number,
  ): {
    status: 'ok' | 'invalid' | 'expired';
    shortCode?: { shardKey: string; lookupHash: string };
  } {
    const rows = this.sql
      .exec<{
        code_hash: string;
        expires_at: number;
        short_code_shard_key: string | null;
        short_code_lookup_hash: string | null;
      }>(
        'SELECT code_hash, expires_at, short_code_shard_key, short_code_lookup_hash FROM join_codes WHERE code_hash = ?',
        codeHash,
      )
      .toArray();
    if (rows.length === 0) return { status: 'invalid' };
    const entry = rows[0]!;
    this.sql.exec('DELETE FROM join_codes WHERE code_hash = ?', codeHash);
    const shortCode =
      entry.short_code_shard_key && entry.short_code_lookup_hash
        ? { shardKey: entry.short_code_shard_key, lookupHash: entry.short_code_lookup_hash }
        : undefined;
    return {
      status: now >= entry.expires_at ? 'expired' : 'ok',
      ...(shortCode ? { shortCode } : {}),
    };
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
         device_pub_key, proof, mode, device_nonce, host_nonce,
         status, cert_json, one_time_token, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      req.requestId,
      req.pollTokenHash,
      req.deviceId,
      req.deviceName,
      req.platform,
      req.devicePubKey,
      req.proof,
      req.mode,
      req.deviceNonce,
      req.hostNonce,
      req.status,
      req.certJson,
      req.oneTimeToken,
      req.createdAt,
      req.expiresAt,
    );
  }

  setPairRequestHostNonce(requestId: string, hostNonce: string): boolean {
    const existing = this.getPairRequest(requestId);
    if (!existing || existing.status !== 'pending') return false;
    this.sql.exec('UPDATE pair_requests SET host_nonce = ? WHERE request_id = ?', hostNonce, requestId);
    return true;
  }

  getPairRequest(requestId: string): StoredPairRequest | null {
    const rows = this.sql
      .exec<PairRequestRow>(
        `SELECT request_id, poll_token_hash, device_id, device_name, platform,
                device_pub_key, proof, mode, device_nonce, host_nonce,
                status, cert_json, one_time_token, created_at, expires_at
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
                device_pub_key, proof, mode, device_nonce, host_nonce,
                status, cert_json, one_time_token, created_at, expires_at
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
      mode: row.mode === 'short_code' ? 'short_code' : 'qr',
      ...(row.device_nonce ? { deviceNonce: row.device_nonce } : {}),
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
    this.sql.exec('DELETE FROM webhook_inbox WHERE expires_at <= ?', now);
    return expiredReqRows.map((r) => r.request_id);
  }

  nextExpiryTimestamp(): number | null {
    const rows = this.sql
      .exec<{ next_exp: number | null }>(
        `SELECT MIN(exp) AS next_exp FROM (
           SELECT MIN(expires_at) AS exp FROM join_codes
           UNION ALL
           SELECT MIN(expires_at) AS exp FROM pair_requests
           UNION ALL
           SELECT MIN(expires_at) AS exp FROM webhook_inbox
         ) WHERE exp IS NOT NULL`,
      )
      .toArray();
    return rows[0]?.next_exp ?? null;
  }

  peerCount(): number {
    const rows = this.sql.exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM peers').toArray();
    return rows[0]?.cnt ?? 0;
  }

  // --- Public Webhook Ingress (Zero-Persistence-Plaintext) ---

  getWebhookSealKey(): StoredWebhookSealKey | null {
    const rows = this.sql
      .exec<{ key_id: string; seal_pub_key: string; updated_at: number }>(
        "SELECT key_id, seal_pub_key, updated_at FROM webhook_seal_keys WHERE slot = 'current'",
      )
      .toArray();
    const row = rows[0];
    return row ? { keyId: row.key_id, sealPubKey: row.seal_pub_key, updatedAt: row.updated_at } : null;
  }

  setWebhookSealKey(keyId: string, sealPubKey: string, now: number): boolean {
    const existing = this.getWebhookSealKey();
    if (existing && existing.keyId === keyId && existing.sealPubKey === sealPubKey) {
      return false;
    }
    this.sql.exec(
      `INSERT INTO webhook_seal_keys (slot, key_id, seal_pub_key, updated_at)
       VALUES ('current', ?, ?, ?)
       ON CONFLICT(slot) DO UPDATE SET
         key_id = excluded.key_id,
         seal_pub_key = excluded.seal_pub_key,
         updated_at = excluded.updated_at`,
      keyId,
      sealPubKey,
      now,
    );
    return true;
  }

  listWebhookEndpoints(): StoredWebhookEndpoint[] {
    return this.sql
      .exec<WebhookEndpointRow>(
        `SELECT endpoint_id, token_hash, enabled, offline_policy, max_body_bytes,
                allow_sync_reply, allow_auth_header, extra_headers_json, updated_at
         FROM webhook_endpoints`,
      )
      .toArray()
      .map(mapWebhookEndpoint);
  }

  webhookEndpointCount(): number {
    const rows = this.sql.exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM webhook_endpoints').toArray();
    return rows[0]?.cnt ?? 0;
  }

  findActiveWebhookEndpointByTokenHash(tokenHash: string): StoredWebhookEndpoint | null {
    const rows = this.sql
      .exec<WebhookEndpointRow>(
        `SELECT endpoint_id, token_hash, enabled, offline_policy, max_body_bytes,
                allow_sync_reply, allow_auth_header, extra_headers_json, updated_at
         FROM webhook_endpoints WHERE enabled = 1`,
      )
      .toArray();
    for (const row of rows) {
      if (safeEqualHex(row.token_hash, tokenHash)) {
        return mapWebhookEndpoint(row);
      }
    }
    return null;
  }

  /**
   * Conditional-write endpoint sync: skips SQLite UPDATE when an endpoint row
   * is unchanged so routine host reconnects consume zero SQLite row writes.
   */
  syncWebhookEndpoints(
    entries: readonly WebhookEndpointSyncEntry[],
    defaultMaxBodyBytes: number,
    now: number,
  ): { synced: number; updated: number } {
    const existingMap = new Map(this.listWebhookEndpoints().map((e) => [e.endpointId, e]));
    const incomingIds = new Set<string>();
    let updated = 0;

    for (const entry of entries) {
      incomingIds.add(entry.endpointId);
      const maxBodyBytes = Math.min(
        defaultMaxBodyBytes,
        Math.max(1024, Math.floor(entry.maxBodyBytes ?? defaultMaxBodyBytes)),
      );
      const allowSyncReply = entry.allowSyncReply !== false;
      const allowAuthHeader = entry.allowAuthorizationHeader === true;
      const extraHeaders = entry.extraHeaders ?? [];
      const extraJson = extraHeaders.length > 0 ? JSON.stringify(extraHeaders) : null;
      const prev = existingMap.get(entry.endpointId);
      const unchanged =
        prev &&
        prev.tokenHash === entry.tokenHash &&
        prev.enabled === entry.enabled &&
        prev.offlinePolicy === entry.offlinePolicy &&
        prev.maxBodyBytes === maxBodyBytes &&
        prev.allowSyncReply === allowSyncReply &&
        prev.allowAuthorizationHeader === allowAuthHeader &&
        JSON.stringify(prev.extraHeaders) === JSON.stringify(extraHeaders);
      if (unchanged) continue;

      this.sql.exec(
        `INSERT INTO webhook_endpoints (
           endpoint_id, token_hash, enabled, offline_policy, max_body_bytes,
           allow_sync_reply, allow_auth_header, extra_headers_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint_id) DO UPDATE SET
           token_hash = excluded.token_hash,
           enabled = excluded.enabled,
           offline_policy = excluded.offline_policy,
           max_body_bytes = excluded.max_body_bytes,
           allow_sync_reply = excluded.allow_sync_reply,
           allow_auth_header = excluded.allow_auth_header,
           extra_headers_json = excluded.extra_headers_json,
           updated_at = excluded.updated_at`,
        entry.endpointId,
        entry.tokenHash,
        entry.enabled ? 1 : 0,
        entry.offlinePolicy,
        maxBodyBytes,
        allowSyncReply ? 1 : 0,
        allowAuthHeader ? 1 : 0,
        extraJson,
        now,
      );
      updated++;
    }

    for (const prevId of existingMap.keys()) {
      if (!incomingIds.has(prevId)) {
        this.deleteWebhookEndpoint(prevId);
        updated++;
      }
    }

    return { synced: entries.length, updated };
  }

  deleteWebhookEndpoint(endpointId: string): { deleted: boolean; purgedInboxCount: number } {
    const countRows = this.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM webhook_inbox WHERE endpoint_id = ?', endpointId)
      .toArray();
    const purgedInboxCount = countRows[0]?.cnt ?? 0;
    const epRows = this.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM webhook_endpoints WHERE endpoint_id = ?', endpointId)
      .toArray();
    const deleted = (epRows[0]?.cnt ?? 0) > 0;
    if (deleted) {
      this.sql.exec('DELETE FROM webhook_endpoints WHERE endpoint_id = ?', endpointId);
    }
    if (purgedInboxCount > 0) {
      this.sql.exec('DELETE FROM webhook_inbox WHERE endpoint_id = ?', endpointId);
    }
    return { deleted, purgedInboxCount };
  }

  getInboxStats(now?: number): { count: number; totalBytes: number } {
    if (now !== undefined) {
      this.sql.exec('DELETE FROM webhook_inbox WHERE expires_at <= ?', now);
    }
    const rows = this.sql
      .exec<{ cnt: number; total_bytes: number | null }>(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes FROM webhook_inbox',
      )
      .toArray();
    return {
      count: rows[0]?.cnt ?? 0,
      totalBytes: rows[0]?.total_bytes ?? 0,
    };
  }

  enqueueWebhookDelivery(params: {
    deliveryId: string;
    endpointId: string;
    relayReceivedAt: number;
    expiresAt: number;
    sealed: SealedWebhookEnvelope;
    maxItems: number;
    maxBytes: number;
  }): 'ok' | 'overflow' {
    const sealedJson = JSON.stringify(params.sealed);
    const byteSize = new TextEncoder().encode(sealedJson).byteLength;
    const stats = this.getInboxStats(params.relayReceivedAt);
    if (stats.count >= params.maxItems || stats.totalBytes + byteSize > params.maxBytes) {
      this.incrementDroppedSinceDrain(1);
      return 'overflow';
    }
    this.sql.exec(
      `INSERT INTO webhook_inbox (
         delivery_id, endpoint_id, relay_received_at, expires_at, byte_size, sealed_json
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      params.deliveryId,
      params.endpointId,
      params.relayReceivedAt,
      params.expiresAt,
      byteSize,
      sealedJson,
    );
    return 'ok';
  }

  listPendingWebhookDeliveries(limit: number, now: number): { items: WebhookPendingDelivery[]; remaining: number } {
    this.sql.exec('DELETE FROM webhook_inbox WHERE expires_at <= ?', now);
    const capped = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.sql
      .exec<WebhookInboxRow>(
        `SELECT seq, delivery_id, endpoint_id, relay_received_at, expires_at, byte_size, sealed_json
         FROM webhook_inbox ORDER BY seq ASC LIMIT ?`,
        capped,
      )
      .toArray();
    const total = this.getInboxStats().count;
    const items: WebhookPendingDelivery[] = [];
    for (const row of rows) {
      try {
        items.push({
          deliveryId: row.delivery_id,
          endpointId: row.endpoint_id,
          relayReceivedAt: row.relay_received_at,
          sealed: JSON.parse(row.sealed_json) as SealedWebhookEnvelope,
        });
      } catch {
        // Drop corrupt row cleanly.
        this.sql.exec('DELETE FROM webhook_inbox WHERE seq = ?', row.seq);
      }
    }
    return { items, remaining: Math.max(0, total - items.length) };
  }

  ackWebhookDeliveries(deliveryIds: readonly string[]): number {
    let acked = 0;
    for (const deliveryId of deliveryIds) {
      const existing = this.sql
        .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM webhook_inbox WHERE delivery_id = ?', deliveryId)
        .toArray();
      const cnt = existing[0]?.cnt ?? 0;
      if (cnt > 0) {
        this.sql.exec('DELETE FROM webhook_inbox WHERE delivery_id = ?', deliveryId);
        acked += cnt;
      }
    }
    return acked;
  }

  private getMeta(key: string): string | null {
    const rows = this.sql.exec<{ val: string }>('SELECT val FROM webhook_meta WHERE key = ?', key).toArray();
    return rows[0]?.val ?? null;
  }

  private setMeta(key: string, val: string): void {
    this.sql.exec(
      `INSERT INTO webhook_meta (key, val) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      key,
      val,
    );
  }

  incrementDroppedSinceDrain(delta = 1): number {
    const current = Number.parseInt(this.getMeta('dropped_since_drain') ?? '0', 10) || 0;
    const next = current + delta;
    this.setMeta('dropped_since_drain', String(next));
    return next;
  }

  consumeDroppedSinceDrain(): number {
    const current = Number.parseInt(this.getMeta('dropped_since_drain') ?? '0', 10) || 0;
    if (current > 0) {
      this.setMeta('dropped_since_drain', '0');
    }
    return current;
  }

  getDailyWebhookQuotaStatus(now: number, limit: number): { used: number; limit: number; resetAt: number } {
    const { dayUtc, resetAt } = utcDayKey(now);
    const raw = this.getMeta('daily_quota');
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { dayUtc?: string; used?: number };
        if (parsed.dayUtc === dayUtc && typeof parsed.used === 'number') {
          return { used: parsed.used, limit, resetAt };
        }
      } catch {
        // Reset corrupt counter.
      }
    }
    return { used: 0, limit, resetAt };
  }

  consumeDailyWebhookQuota(
    now: number,
    limit: number,
  ): { allowed: boolean; used: number; limit: number; resetAt: number; firstTimeExhausted: boolean } {
    const { dayUtc, resetAt } = utcDayKey(now);
    let used = 0;
    let notified = false;
    const raw = this.getMeta('daily_quota');
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { dayUtc?: string; used?: number; notified?: boolean };
        if (parsed.dayUtc === dayUtc) {
          used = typeof parsed.used === 'number' ? parsed.used : 0;
          notified = parsed.notified === true;
        }
      } catch {
        // Ignore corrupt counter.
      }
    }
    if (used >= limit) {
      const firstTimeExhausted = !notified;
      if (firstTimeExhausted) {
        this.setMeta('daily_quota', JSON.stringify({ dayUtc, used, notified: true }));
      }
      return { allowed: false, used, limit, resetAt, firstTimeExhausted };
    }
    const nextUsed = used + 1;
    this.setMeta('daily_quota', JSON.stringify({ dayUtc, used: nextUsed, notified }));
    return { allowed: true, used: nextUsed, limit, resetAt, firstTimeExhausted: false };
  }
}
