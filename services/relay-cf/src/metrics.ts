/**
 * Non-blocking Cloudflare Workers Analytics Engine metric writer for `relay-cf`.
 *
 * Aligns with the unified `tidehand_metrics_prod` column layout defined in
 * `services/telemetry-cf/src/mapper.ts` and NEVER persists client IP addresses.
 */

import type { Env } from './types';

export type RelayRouteGroup = 'health' | 'register' | 'pair' | 'ws' | 'webhook' | 'push' | 'host_control' | 'other';

export function classifyRelayRoute(pathname: string): RelayRouteGroup {
  if (pathname === '/v1/health' || pathname === '/v1/info') return 'health';
  if (pathname === '/v1/hosts/register') return 'register';
  if (pathname.startsWith('/v1/pair/')) return 'pair';
  if (pathname === '/v1/ws') return 'ws';
  if (pathname.startsWith('/v1/wh/')) return 'webhook';
  if (pathname === '/v1/push/dispatch') return 'push';
  if (pathname.startsWith('/v1/peers/') || pathname.startsWith('/v1/webhooks/')) return 'host_control';
  return 'other';
}

function statusClass(status: number): string {
  if (status === 101) return '101';
  if (status >= 200 && status < 300) return '2xx';
  if (status === 429) return '429';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500) return '5xx';
  return 'other';
}

function normalizeCountry(request: Request): string {
  const raw = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  if (typeof raw !== 'string') return 'XX';
  const upper = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(upper) ? upper : 'XX';
}

export function recordRelayHttpMetric(
  env: Env,
  request: Request,
  pathname: string,
  status: number,
  durationMs: number,
  errRef = '',
): void {
  if (!env.TIDEHAND_METRICS) return;
  const routeGroup = classifyRelayRoute(pathname);
  if (routeGroup === 'health' && status < 400) return;
  try {
    env.TIDEHAND_METRICS.writeDataPoint({
      indexes: ['relay_http_req'],
      blobs: [
        'relay_cf',
        '1.0.0',
        env.RELAY_ENV === 'staging' ? 'beta' : 'stable',
        'linux',
        'unknown',
        normalizeCountry(request),
        '',
        statusClass(status),
        routeGroup,
        request.method.toUpperCase(),
        errRef,
        '',
      ],
      doubles: [Math.max(0, Math.round(durationMs)), 0, 0, 0, 1],
    });
  } catch {
    // Never let metrics reporting affect relay traffic.
  }
}
