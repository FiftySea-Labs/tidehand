import { MAX_SEALED_SHORT_OFFER_BYTES, RELAY_TOKEN_HASH_PATTERN } from '@tidehand/remote-protocol';
import { RelayHttpError, type Env } from './types';

export interface ParsedShortCodeCreateInput {
  shardKey: string;
  lookupHash: string;
  sealedOffer: string;
}

/**
 * Parses and validates optional short-code offer fields on `/v1/pair/create`.
 * Returns `undefined` when no short-code fields are present.
 */
export function parseShortCodeCreateInput(body: Record<string, unknown>): ParsedShortCodeCreateInput | undefined {
  const shardKey = typeof body.shortCodeShardKey === 'string' ? body.shortCodeShardKey.trim().toUpperCase() : '';
  const lookupHash = typeof body.shortCodeLookupHash === 'string' ? body.shortCodeLookupHash.trim().toLowerCase() : '';
  const sealedOffer = typeof body.sealedOffer === 'string' ? body.sealedOffer.trim() : '';
  if (!shardKey && !lookupHash && !sealedOffer) return undefined;
  if (
    !/^[0-9A-HJKMNP-TV-Z]$/.test(shardKey) ||
    !RELAY_TOKEN_HASH_PATTERN.test(lookupHash) ||
    !sealedOffer ||
    sealedOffer.length > MAX_SEALED_SHORT_OFFER_BYTES
  ) {
    throw new RelayHttpError(400, 'INVALID_INPUT', 'invalid short code offer');
  }
  return { shardKey, lookupHash, sealedOffer };
}

/**
 * Registers a sealed short-code offer in its deterministic `PAIR_CODE_INDEX` shard DO.
 * Translates 409 conflicts and upstream failures into `RelayHttpError`.
 */
export async function registerShortCodeShardOffer(
  env: Env,
  hostId: string,
  shortCode: ParsedShortCodeCreateInput,
  expiresAt: number,
): Promise<void> {
  if (!env.PAIR_CODE_INDEX) return;
  const indexStub = env.PAIR_CODE_INDEX.get(env.PAIR_CODE_INDEX.idFromName(`shard-${shortCode.shardKey}`));
  const regRes = await indexStub.fetch('https://internal/internal/short-code/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      lookupHash: shortCode.lookupHash,
      hostId,
      sealedOffer: shortCode.sealedOffer,
      expiresAt,
    }),
  });
  if (!regRes.ok) {
    if (regRes.status === 409) {
      throw new RelayHttpError(409, 'SHORT_CODE_CONFLICT');
    }
    throw new RelayHttpError(502, 'SHORT_CODE_REGISTER_FAILED');
  }
}

/**
 * Best-effort host-scoped deletion of a short-code offer from its `PAIR_CODE_INDEX` shard DO.
 */
export async function deleteShortCodeShardOffer(
  env: Env,
  hostId: string,
  shortCode?: { shardKey: string; lookupHash: string },
): Promise<void> {
  if (!shortCode || !env.PAIR_CODE_INDEX) return;
  const indexStub = env.PAIR_CODE_INDEX.get(env.PAIR_CODE_INDEX.idFromName(`shard-${shortCode.shardKey}`));
  await indexStub
    .fetch('https://internal/internal/short-code/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lookupHash: shortCode.lookupHash, hostId }),
    })
    .catch(() => {});
}
