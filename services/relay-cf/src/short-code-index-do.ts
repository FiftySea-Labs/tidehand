import { DurableObject } from 'cloudflare:workers';
import { MAX_SEALED_SHORT_OFFER_BYTES } from '@tidehand/remote-protocol';
import { MAX_HTTP_BODY_BYTES, RelayHttpError, type Env } from './types';

const MAX_SHORT_RESOLVE_HITS_PER_CODE = 3;
const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

interface ShortCodeRow extends Record<string, SqlStorageValue> {
  lookup_hash: string;
  host_id: string;
  sealed_offer: string;
  resolve_count: number;
  expires_at: number;
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_HTTP_BODY_BYTES) {
    throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
  }
  try {
    const parsed = text.trim() ? JSON.parse(text) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RelayHttpError(400, 'INVALID_INPUT');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof RelayHttpError) throw err;
    throw new RelayHttpError(400, 'INVALID_INPUT');
  }
}

/**
 * Strongly consistent 32-shard SQLite Durable Object indexing ephemeral short pairing
 * code lookup hashes -> AES-256-GCM sealed rendezvous offers.
 *
 * Never sees the raw 8-character short code or host secrets; enforces max-3 resolve
 * hits per code, immediate deletion on consumption, and automatic alarm pruning.
 */
export class ShortCodeIndexDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS short_codes (
          lookup_hash   TEXT PRIMARY KEY,
          host_id       TEXT NOT NULL,
          sealed_offer  TEXT NOT NULL,
          resolve_count INTEGER NOT NULL DEFAULT 0,
          expires_at    INTEGER NOT NULL
        );
      `);
    });
  }

  private pruneExpired(now: number): void {
    this.sql.exec('DELETE FROM short_codes WHERE expires_at <= ?', now);
  }

  private async scheduleExpiryAlarm(): Promise<void> {
    const rows = this.sql
      .exec<{ next_exp: number | null }>('SELECT MIN(expires_at) AS next_exp FROM short_codes')
      .toArray();
    const nextExp = rows[0]?.next_exp ?? null;
    if (nextExp !== null) {
      await this.ctx.storage.setAlarm(Math.max(nextExp, Date.now() + 1_000));
    }
  }

  override async alarm(): Promise<void> {
    this.pruneExpired(Date.now());
    await this.scheduleExpiryAlarm();
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    try {
      if (method === 'POST' && url.pathname === '/internal/short-code/register') {
        const now = Date.now();
        this.pruneExpired(now);
        const body = await readJsonBody(request);
        const lookupHash = typeof body.lookupHash === 'string' ? body.lookupHash.trim().toLowerCase() : '';
        const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        const sealedOffer = typeof body.sealedOffer === 'string' ? body.sealedOffer.trim() : '';
        const expiresAtRaw = typeof body.expiresAt === 'number' ? body.expiresAt : now + DEFAULT_PAIR_TTL_MS;
        const expiresAt = Math.min(Math.max(expiresAtRaw, now + 10_000), now + DEFAULT_PAIR_TTL_MS);

        if (
          !SHA256_HEX_RE.test(lookupHash) ||
          !hostId ||
          !sealedOffer ||
          sealedOffer.length > MAX_SEALED_SHORT_OFFER_BYTES
        ) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const existingRows = this.sql
          .exec<{ host_id: string; expires_at: number }>(
            'SELECT host_id, expires_at FROM short_codes WHERE lookup_hash = ?',
            lookupHash,
          )
          .toArray();
        const existing = existingRows[0];
        if (existing && existing.host_id !== hostId && now < existing.expires_at) {
          throw new RelayHttpError(409, 'SHORT_CODE_CONFLICT', 'short code already registered by another host');
        }
        this.sql.exec(
          `INSERT OR REPLACE INTO short_codes (lookup_hash, host_id, sealed_offer, resolve_count, expires_at)
           VALUES (?, ?, ?, 0, ?)`,
          lookupHash,
          hostId,
          sealedOffer,
          expiresAt,
        );
        await this.scheduleExpiryAlarm();
        return jsonResponse(200, { ok: true, expiresAt });
      }

      if (method === 'POST' && url.pathname === '/internal/short-code/delete') {
        const body = await readJsonBody(request);
        const lookupHash = typeof body.lookupHash === 'string' ? body.lookupHash.trim().toLowerCase() : '';
        const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        if (SHA256_HEX_RE.test(lookupHash) && hostId) {
          this.sql.exec('DELETE FROM short_codes WHERE lookup_hash = ? AND host_id = ?', lookupHash, hostId);
        }
        return jsonResponse(200, { ok: true });
      }

      if (method === 'POST' && url.pathname === '/v1/pair/short/resolve') {
        const now = Date.now();
        this.pruneExpired(now);
        const body = await readJsonBody(request);
        const lookupHash = typeof body.lookupHash === 'string' ? body.lookupHash.trim().toLowerCase() : '';
        if (!SHA256_HEX_RE.test(lookupHash)) {
          throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
        }
        const rows = this.sql
          .exec<ShortCodeRow>(
            'SELECT lookup_hash, host_id, sealed_offer, resolve_count, expires_at FROM short_codes WHERE lookup_hash = ?',
            lookupHash,
          )
          .toArray();
        if (rows.length === 0) {
          throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
        }
        const entry = rows[0]!;
        if (now >= entry.expires_at) {
          this.sql.exec('DELETE FROM short_codes WHERE lookup_hash = ?', lookupHash);
          throw new RelayHttpError(410, 'PAIR_EXPIRED');
        }
        const nextHits = entry.resolve_count + 1;
        if (nextHits > MAX_SHORT_RESOLVE_HITS_PER_CODE) {
          this.sql.exec('DELETE FROM short_codes WHERE lookup_hash = ?', lookupHash);
          throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
        }
        this.sql.exec('UPDATE short_codes SET resolve_count = ? WHERE lookup_hash = ?', nextHits, lookupHash);
        return jsonResponse(200, {
          sealedOffer: entry.sealed_offer,
          expiresAt: entry.expires_at,
        });
      }

      return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
    } catch (err) {
      if (err instanceof RelayHttpError) {
        return jsonResponse(
          err.status,
          { error: { code: err.code, message: err.message } },
          err.retryAfterSec ? { 'retry-after': String(err.retryAfterSec) } : undefined,
        );
      }
      return jsonResponse(500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }
}
