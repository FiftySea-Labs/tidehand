import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Data } from '../../shared/host';

const ALLOWED_LOCAL_CHALLENGE_CONTENT_TYPES = new Set([
  'application/json',
  'application/json; charset=utf-8',
  'text/plain',
  'text/plain; charset=utf-8',
]);

function flattenHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') flat[k.toLowerCase()] = v;
    else if (Array.isArray(v) && v.length > 0) flat[k.toLowerCase()] = v.join(', ');
  }
  return flat;
}

function writeJsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/**
 * Shared local HTTP `/webhooks/:id` dispatcher used by both `local-agent` (`127.0.0.1`)
 * and `lan-server` so all 9 provider presets, raw headers, ping acknowledgements, and
 * synchronous challenge handshakes behave identically on local and LAN endpoints.
 */
export async function handleLocalHttpWebhookRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  webhookId: string;
  rawBody: string;
  waitId?: string;
  dispatchWebhook: (input: Data) => Data | Promise<Data>;
}): Promise<void> {
  const { req, res, webhookId, rawBody, waitId, dispatchWebhook } = params;
  const flatHeaders = flattenHeaders(req.headers);
  const signature =
    flatHeaders['x-tidehand-signature'] ??
    flatHeaders['webhook-signature'] ??
    flatHeaders['svix-signature'] ??
    flatHeaders['x-hub-signature-256'];
  const timestamp =
    flatHeaders['x-tidehand-timestamp'] ?? flatHeaders['webhook-timestamp'] ?? flatHeaders['svix-timestamp'];
  const webhookIdHeader = flatHeaders['webhook-id'] ?? flatHeaders['svix-id'];
  const deliveryId = flatHeaders['x-tidehand-delivery-id'] ?? webhookIdHeader ?? flatHeaders['x-github-delivery'];
  const eventType = flatHeaders['x-tidehand-event'] ?? flatHeaders['x-github-event'];

  try {
    const result = await dispatchWebhook({
      id: webhookId,
      rawBody,
      headers: flatHeaders,
      signature,
      timestamp,
      webhookIdHeader,
      deliveryId,
      eventType,
      waitId,
      deliverySource: 'local',
      enqueue: true,
    });
    if (result.challengeReply && typeof result.challengeReply === 'object') {
      const ch = result.challengeReply as { status?: number; contentType?: string; body?: string };
      const bodyText = typeof ch.body === 'string' ? ch.body : '{}';
      const rawCt =
        typeof ch.contentType === 'string'
          ? ch.contentType
              .trim()
              .toLowerCase()
              .replace(/\s*;\s*/g, '; ')
          : '';
      const safeContentType = ALLOWED_LOCAL_CHALLENGE_CONTENT_TYPES.has(rawCt)
        ? rawCt
        : 'application/json; charset=utf-8';
      res.writeHead(typeof ch.status === 'number' ? ch.status : 200, {
        'content-type': safeContentType,
        'x-content-type-options': 'nosniff',
        'content-length': String(Buffer.byteLength(bodyText)),
        'cache-control': 'no-store',
      });
      res.end(bodyText);
      return;
    }
    const status = result.ping === true || result.deduplicated === true || result.filtered === true ? 200 : 202;
    writeJsonResponse(res, status, result);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'WEBHOOK_FAILED';
    const status =
      code === 'WEBHOOK_SIGNATURE_INVALID'
        ? 401
        : code === 'WEBHOOK_DISABLED'
          ? 403
          : code === 'WEBHOOK_NOT_FOUND'
            ? 404
            : code === 'PAYLOAD_TOO_LARGE'
              ? 413
              : code === 'WEBHOOK_MAX_RUNS_REACHED'
                ? 429
                : 400;
    writeJsonResponse(res, status, { error: { code } });
  }
}
