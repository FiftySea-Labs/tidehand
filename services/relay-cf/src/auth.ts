import {
  encodeBase64Url,
  formatSelfRoutingToken,
  hostRegisterSigningBytes,
  isValidRelayHostId,
  parseHostRegistrationProof,
  parseSelfRoutingRequestId,
  parseSelfRoutingToken,
  parseSelfRoutingWebhookToken,
  parseWebhookSealKeyRegistration,
  webhookSealKeySigningBytes,
} from '@tidehand/remote-protocol';

const encoder = new TextEncoder();

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function randomBase64Url(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export function randomHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export async function mintHostToken(hostId: string): Promise<{ token: string; tokenHash: string }> {
  const token = formatSelfRoutingToken('host', hostId, randomBase64Url(24));
  return { token, tokenHash: await sha256Hex(token) };
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

/**
 * Resolves the target `hostId` shard for stateless Worker routing without
 * touching any external database. Full token authentication still happens
 * inside the target Durable Object via constant-time SHA-256 comparison.
 */
export function resolveHostIdFromAuth(request: Request, url: URL): string | null {
  const token = extractBearerToken(request) ?? url.searchParams.get('token')?.trim() ?? null;
  if (token) {
    const parsed = parseSelfRoutingToken(token);
    if (parsed) return parsed.hostId;
  }
  const queryHost = url.searchParams.get('hostId')?.trim();
  if (queryHost && isValidRelayHostId(queryHost)) return queryHost;
  return null;
}

export function resolveHostIdFromRequestId(requestId: string): string | null {
  return parseSelfRoutingRequestId(requestId);
}

export function resolveHostIdFromWebhookToken(token: string): string | null {
  return parseSelfRoutingWebhookToken(token)?.hostId ?? null;
}

/**
 * Verifies an Ed25519 signature binding a host's X25519 webhook sealing public
 * key using Workers native WebCrypto.
 */
export async function verifyEd25519WebhookSealKeyRegistration(
  hostId: string,
  raw: unknown,
  nowMs: number = Date.now(),
): Promise<{ sealPubKey: string; keyId: string; hostPubKey: string; hostPubKeyHash: string; ts: number } | null> {
  const parsed = parseWebhookSealKeyRegistration(raw, nowMs);
  if (!parsed) return null;
  try {
    const key = await crypto.subtle.importKey('raw', parsed.hostPubKeyBytes, { name: 'Ed25519' }, false, ['verify']);
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      parsed.sigBytes,
      webhookSealKeySigningBytes(hostId, parsed.sealPubKey, parsed.keyId, parsed.hostPubKey, parsed.ts),
    );
    if (!valid) return null;
    return {
      sealPubKey: parsed.sealPubKey,
      keyId: parsed.keyId,
      hostPubKey: parsed.hostPubKey,
      hostPubKeyHash: await sha256Hex(parsed.hostPubKey),
      ts: parsed.ts,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies an Ed25519 host registration proof using Workers native WebCrypto
 * (zero third-party crypto dependencies).
 */
export async function verifyEd25519HostRegistration(
  hostId: string,
  raw: unknown,
  nowMs: number = Date.now(),
): Promise<{ hostPubKey: string; pubKeyHash: string; ts: number } | null> {
  const parsed = parseHostRegistrationProof(raw, nowMs);
  if (!parsed) return null;
  try {
    const key = await crypto.subtle.importKey('raw', parsed.pubKeyBytes, { name: 'Ed25519' }, false, ['verify']);
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      parsed.sigBytes,
      hostRegisterSigningBytes(hostId, parsed.hostPubKey, parsed.ts),
    );
    if (!valid) return null;
    return {
      hostPubKey: parsed.hostPubKey,
      pubKeyHash: await sha256Hex(parsed.hostPubKey),
      ts: parsed.ts,
    };
  } catch {
    return null;
  }
}
