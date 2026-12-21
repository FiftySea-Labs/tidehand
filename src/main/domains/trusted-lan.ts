import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { HostError, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { TrustedLanEndpoint, TrustedLanEndpointInput, TrustedLanScheme } from '../../shared/trusted-lan';
import { isCloudMetadataIp, isLocalHostname, isPrivateOrReservedIp } from './net-guard';

const SAFE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function normalizeTrustedLanHost(rawHost: string): string {
  const cleaned = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  if (!cleaned) {
    throw new HostError('INVALID_FIELD', { field: 'host', reason: 'Host must not be empty.' });
  }
  if (/[/*?\s@:]/.test(cleaned) && !isIP(cleaned)) {
    throw new HostError('INVALID_FIELD', {
      field: 'host',
      reason: 'Host must be an exact IP address or local hostname without wildcards, CIDRs, or ports.',
    });
  }
  if (isCloudMetadataIp(cleaned)) {
    throw new HostError('WEB_SSRF_BLOCKED', {
      reason: 'CLOUD_METADATA_IP',
      host: cleaned,
      message: 'Cloud metadata addresses can never be added to the trusted LAN allowlist.',
    });
  }
  if (cleaned === 'metadata.google.internal' || cleaned === 'metadata.goog') {
    throw new HostError('WEB_SSRF_BLOCKED', {
      reason: 'CLOUD_METADATA_HOST',
      host: cleaned,
    });
  }
  const ipFamily = isIP(cleaned);
  if (ipFamily) {
    if (!isPrivateOrReservedIp(cleaned)) {
      throw new HostError('INVALID_FIELD', {
        field: 'host',
        reason: 'Trusted LAN endpoints only accept private/local IP addresses; public IPs do not require allowlisting.',
      });
    }
    if (ipFamily === 6) {
      try {
        return new URL(`http://[${cleaned}]/`).hostname.toLowerCase().replace(/^\[|\]$/gu, '');
      } catch {
        throw new HostError('INVALID_FIELD', { field: 'host', reason: 'Invalid IPv6 host address.' });
      }
    }
    return cleaned;
  }
  if (!SAFE_HOSTNAME_RE.test(cleaned) || !isLocalHostname(cleaned)) {
    throw new HostError('INVALID_FIELD', {
      field: 'host',
      reason: 'Host must be a private IP address or local hostname (.local, .lan, .home.arpa, or localhost).',
    });
  }
  return cleaned;
}

export function normalizePathPrefixes(prefixes: readonly string[] | undefined): string[] | undefined {
  if (!prefixes || prefixes.length === 0) return undefined;
  const out: string[] = [];
  for (const raw of prefixes) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('/') || trimmed.includes('..') || /[\r\n\0]/.test(trimmed)) {
      throw new HostError('INVALID_FIELD', {
        field: 'allowedPathPrefixes',
        reason: `Invalid path prefix "${raw}". Must start with "/" and exclude "..".`,
      });
    }
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function validateTrustedLanEndpointInput(
  input: TrustedLanEndpointInput,
  options?: { nowMs?: number; existing?: TrustedLanEndpoint },
): TrustedLanEndpoint {
  const label = input.label.trim().slice(0, 80);
  if (!label) {
    throw new HostError('INVALID_FIELD', { field: 'label', reason: 'Endpoint label is required.' });
  }
  const scheme: TrustedLanScheme =
    input.scheme === 'https'
      ? 'https'
      : input.scheme === 'http'
        ? 'http'
        : (() => {
            throw new HostError('INVALID_FIELD', { field: 'scheme', reason: 'Scheme must be "http" or "https".' });
          })();
  const host = normalizeTrustedLanHost(input.host);
  const port = Math.trunc(Number(input.port));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HostError('INVALID_FIELD', { field: 'port', reason: 'Port must be an integer between 1 and 65535.' });
  }
  const allowedPathPrefixes = normalizePathPrefixes(input.allowedPathPrefixes);
  const allowedExecutorIds =
    input.allowedExecutorIds && input.allowedExecutorIds.length > 0
      ? [...new Set(input.allowedExecutorIds.map((v) => v.trim()).filter(Boolean))]
      : undefined;
  const now = options?.nowMs ?? Date.now();
  return {
    id: (options?.existing?.id ?? input.id?.trim()) || `lan_${randomUUID()}`,
    label,
    scheme,
    host,
    port,
    ...(allowedPathPrefixes ? { allowedPathPrefixes } : {}),
    ...(allowedExecutorIds && allowedExecutorIds.length > 0 ? { allowedExecutorIds } : {}),
    allowVaultHeaders: input.allowVaultHeaders === true,
    enabled: input.enabled !== false,
    createdAt: options?.existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export function effectiveUrlPort(parsed: URL): number {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

export function matchesTrustedLanPathPrefix(
  rawPathname: string,
  allowedPathPrefixes: readonly string[] | undefined,
): boolean {
  if (!allowedPathPrefixes || allowedPathPrefixes.length === 0) return true;
  const pathname = rawPathname || '/';
  if (/(?:%2f|%5c|%2e|\\|\/\.\.(?:\/|$)|^\.\.(?:\/|$))/i.test(pathname)) {
    return false;
  }
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..')) {
    return false;
  }
  return allowedPathPrefixes.some((prefix) => {
    if (prefix === '/') return true;
    if (prefix.endsWith('/')) return pathname.startsWith(prefix);
    return pathname === prefix || pathname.startsWith(`${prefix}/`);
  });
}

export function urlMatchesTrustedLanEndpoint(parsed: URL, endpoint: TrustedLanEndpoint): boolean {
  if (!endpoint.enabled) return false;
  const scheme = parsed.protocol === 'https:' ? 'https' : parsed.protocol === 'http:' ? 'http' : '';
  if (scheme !== endpoint.scheme) return false;
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  if (!host || isCloudMetadataIp(host) || host === 'metadata.google.internal' || host === 'metadata.goog') {
    return false;
  }
  if (host !== endpoint.host) return false;
  if (effectiveUrlPort(parsed) !== endpoint.port) return false;
  return matchesTrustedLanPathPrefix(parsed.pathname || '/', endpoint.allowedPathPrefixes);
}

export function matchTrustedLanEndpoint(
  parsed: URL,
  endpoints: readonly TrustedLanEndpoint[],
  context: { nonOwner: boolean; isGroupChannel: boolean; executorId?: string },
): TrustedLanEndpoint | undefined {
  // Zero-floor invariant: non-owner principals and external IM group chats can NEVER use trusted LAN endpoints.
  if (context.nonOwner || context.isGroupChannel) return undefined;
  for (const endpoint of endpoints) {
    if (
      endpoint.allowedExecutorIds &&
      endpoint.allowedExecutorIds.length > 0 &&
      (!context.executorId || !endpoint.allowedExecutorIds.includes(context.executorId))
    ) {
      continue;
    }
    if (urlMatchesTrustedLanEndpoint(parsed, endpoint)) {
      return endpoint;
    }
  }
  return undefined;
}

export function listTrustedLanEndpoints(store: Store): TrustedLanEndpoint[] {
  return store
    .list<TrustedLanEndpoint>(STORE_TABLES.trusted_lan_endpoints)
    .sort((a, b) => a.label.localeCompare(b.label) || a.createdAt - b.createdAt);
}

export function saveTrustedLanEndpoint(
  store: Store,
  input: TrustedLanEndpointInput,
  nowMs?: number,
): TrustedLanEndpoint {
  const existing = input.id ? store.get<TrustedLanEndpoint>(STORE_TABLES.trusted_lan_endpoints, input.id) : undefined;
  const record = validateTrustedLanEndpointInput(input, { nowMs, existing });
  store.put<TrustedLanEndpoint>(STORE_TABLES.trusted_lan_endpoints, record);
  return record;
}

export function deleteTrustedLanEndpoint(store: Store, id: string): boolean {
  const existing = store.get<TrustedLanEndpoint>(STORE_TABLES.trusted_lan_endpoints, id);
  if (!existing) return false;
  store.remove(STORE_TABLES.trusted_lan_endpoints, id);
  return true;
}
