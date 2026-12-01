import { randomUUID } from 'node:crypto';
import { HostError } from '../../shared/host';

export const MCP_APP_SCHEME = 'tidehand-mcp-app';
const MAX_VIEW_BYTES = 512_000;
const MAX_STORED_VIEWS = 64;

const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: https:',
  'font-src data:',
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const views = new Map<string, string>();

/**
 * Registers bounded HTML for an isolated MCP App sandbox iframe origin (`tidehand-mcp-app://sandbox/<id>.html`),
 * keeping the main TideHand window's strict `script-src 'self'` CSP completely intact.
 */
export function registerMcpAppView(html: string): { url: string } {
  if (typeof html !== 'string' || !html.trim()) throw new HostError('MCP_RESOURCE_UNAVAILABLE');
  if (Buffer.byteLength(html, 'utf8') > MAX_VIEW_BYTES) throw new HostError('MCP_RESOURCE_TOO_LARGE');
  const token = randomUUID();
  if (views.size >= MAX_STORED_VIEWS) {
    const oldest = views.keys().next().value;
    if (oldest) views.delete(oldest);
  }
  views.set(token, html);
  return { url: `${MCP_APP_SCHEME}://sandbox/${token}.html` };
}

/**
 * Serves registered MCP App HTML over Electron's isolated custom protocol with strict non-network CSP headers.
 */
export function handleMcpAppRequest(request: Request): Response {
  try {
    const parsed = new URL(request.url);
    const match = parsed.pathname.match(/^\/([a-f0-9-]+)\.html$/i);
    const html = parsed.hostname === 'sandbox' && match ? views.get(match[1]!) : undefined;
    if (!html) {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': SANDBOX_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
}
