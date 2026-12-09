import { MAX_HTTP_BODY_BYTES, RelayHttpError, type RelaySocketAttachment } from './types';

const encoder = new TextEncoder();

export function peerTag(peerId: string): string {
  return `p:${peerId}`;
}

export function roleTag(role: 'host' | 'device'): string {
  return `r:${role}`;
}

export function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

export async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (encoder.encode(text).byteLength > MAX_HTTP_BODY_BYTES) {
    throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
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
 * Accepts a WebSocket upgrade solely to deliver a structured protocol close code
 * (such as `4410 DEVICE_REVOKED` or `4429 too many connections`) without emitting
 * a spurious presence transition on close.
 */
export function rejectUpgradedSocket(
  ctx: DurableObjectState,
  params: { peerId: string; hostId: string; role: 'host' | 'device'; code: number; reason: string },
): Response {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  // Accept without peer/role tags so immediately-closed sockets stay invisible to active tag queries.
  ctx.acceptWebSocket(server);
  server.serializeAttachment({
    v: 1,
    peerId: params.peerId,
    hostId: params.hostId,
    role: params.role,
    connId: crypto.randomUUID(),
    connectedAt: Date.now(),
    replaced: true,
  } satisfies RelaySocketAttachment);
  server.close(params.code, params.reason);
  return new Response(null, { status: 101, webSocket: client });
}
