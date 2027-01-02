import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HostError, type Data } from '../../../shared/host';
import { safeJsonStringify } from '../../../shared/json-surrogate-sanitizer';
import { stripNulChars } from '../nul-sanitize';
import { record } from '../types';

export const MAX_MCP_BRIDGE_BODY_BYTES = 1024 * 1024;

/**
 * Constant-time Bearer token check for loopback HTTP MCP bridge requests.
 */
export function isBearerAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Reads and parses a bounded UTF-8 JSON request body up to `maxBytes`.
 */
export async function readBoundedJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_MCP_BRIDGE_BODY_BYTES,
): Promise<Data> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HostError('INVALID_TOOL_INPUT');
    }
    chunks.push(Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

/**
 * Writes a JSON response using explicit HTTP/1.1 `Transfer-Encoding: chunked`
 * framing instead of `Content-Length` buffering so local security/antivirus
 * loopback proxies cannot corrupt or truncate `/mcp` JSON-RPC headers.
 */
export function writeChunkedJson(response: ServerResponse, status: number, payload: unknown): void {
  const serialized = typeof payload === 'string' ? payload : safeJsonStringify(payload);
  const body = stripNulChars(serialized);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'transfer-encoding': 'chunked',
  });
  response.write(body);
  response.end();
}
