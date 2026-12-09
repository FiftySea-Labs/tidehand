/**
 * Shared edge-compatible HTTP control-plane route classifier and bearer token parser
 * consumed by both the self-hosted Node Relay (`packages/remote-relay`) and the
 * Cloudflare Workers Relay (`services/relay-cf`) so control-plane URL contracts never drift.
 */

export type RelayControlRoute =
  | { kind: 'health' }
  | { kind: 'ws' }
  | { kind: 'pair_create' }
  | { kind: 'pair_cancel' }
  | { kind: 'pair_submit' }
  | { kind: 'pair_pending' }
  | { kind: 'pair_decide' }
  | { kind: 'pair_poll' }
  | { kind: 'pair_short_resolve' }
  | { kind: 'pair_reveal' }
  | { kind: 'webhooks_seal_key' }
  | { kind: 'webhooks_endpoints_sync' }
  | { kind: 'webhooks_pending' }
  | { kind: 'webhooks_ack' }
  | { kind: 'webhook_ingress'; endpointId: string }
  | { kind: 'unknown' };

/**
 * Extracts a trimmed HTTP Bearer token from an `Authorization` header value.
 */
export function extractBearerToken(authorizationHeader: string | string[] | null | undefined): string | undefined {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return undefined;
  const token = trimmed.slice(7).trim();
  return token || undefined;
}

/**
 * Classifies an incoming Relay HTTP/WS pathname into a canonical control-plane route.
 */
export function matchRelayControlRoute(pathname: string): RelayControlRoute {
  if (pathname === '/health' || pathname === '/v1/health') return { kind: 'health' };
  if (pathname === '/ws' || pathname === '/v1/ws') return { kind: 'ws' };
  if (pathname === '/v1/pair/create') return { kind: 'pair_create' };
  if (pathname === '/v1/pair/cancel') return { kind: 'pair_cancel' };
  if (pathname === '/v1/pair/submit') return { kind: 'pair_submit' };
  if (pathname === '/v1/pair/pending') return { kind: 'pair_pending' };
  if (pathname === '/v1/pair/decide') return { kind: 'pair_decide' };
  if (pathname === '/v1/pair/poll') return { kind: 'pair_poll' };
  if (pathname === '/v1/pair/short/resolve') return { kind: 'pair_short_resolve' };
  if (pathname === '/v1/pair/reveal') return { kind: 'pair_reveal' };
  if (pathname === '/v1/webhooks/seal-key') return { kind: 'webhooks_seal_key' };
  if (pathname === '/v1/webhooks/endpoints/sync') return { kind: 'webhooks_endpoints_sync' };
  if (pathname === '/v1/webhooks/pending') return { kind: 'webhooks_pending' };
  if (pathname === '/v1/webhooks/ack') return { kind: 'webhooks_ack' };
  const whMatch = /^\/(?:v1\/)?wh\/([a-zA-Z0-9_-]{8,340})$/u.exec(pathname);
  if (whMatch?.[1]) return { kind: 'webhook_ingress', endpointId: whMatch[1] };
  return { kind: 'unknown' };
}
