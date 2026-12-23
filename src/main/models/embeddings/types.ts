import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { EmbeddingProtocol } from '../../../shared/embeddings';
import { HostError } from '../../../shared/host';
import { normalizeBase } from '../network';

export const EMBEDDING_QUERY_TIMEOUT_MS = 1_500;
export const EMBEDDING_INDEX_TIMEOUT_MS = 15_000;
export const EMBEDDING_TEST_TIMEOUT_MS = 8_000;
export const EMBEDDING_CUSTOM_SECRET_ID = 'embedding:custom-api-key';
export const MAX_EMBEDDING_ERROR_BYTES = 8 * 1024;
export const MAX_EMBEDDING_BATCH_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_EMBEDDING_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_EMBEDDING_DIMS = 8_192;
export const MAX_EMBEDDING_MODEL_ID_CHARS = 200;

export interface ResolvedEmbeddingTarget {
  protocol: EmbeddingProtocol;
  endpoint: string;
  modelId: string;
  apiKey?: string;
  headers?: Record<string, string>;
  isLoopback: boolean;
  dims?: number;
  connectionId?: string;
  isMagpie?: boolean;
}

export interface EmbeddingBatchResult {
  vectors: Float32Array[];
  dims: number;
  latencyMs: number;
}

export class EmbeddingRequestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly options: {
      status?: number;
      retryable?: boolean;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'EmbeddingRequestError';
  }
}

function isBlockedIpv4(ip: string): boolean {
  if (ip === '0.0.0.0' || ip.startsWith('0.')) return true;
  if (ip.startsWith('169.254.')) return true;
  if (ip === '100.100.100.200') return true;
  return false;
}

function extractMappedIpv4FromIpv6(host: string): string | null {
  const dotted = /^(?:(?:0+:){0,5}0*:)?::?ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(host);
  if (dotted?.[1] && isIP(dotted[1]) === 4) return dotted[1];

  const hexPair = /^(?:(?:0+:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (hexPair?.[1] && hexPair[2]) {
    const hi = Number.parseInt(hexPair[1], 16);
    const lo = Number.parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function isUnspecifiedIpv6(host: string): boolean {
  if (host === '::' || host === '::0') return true;
  const parts = host.split(':');
  return parts.length > 1 && parts.every((seg) => seg === '' || /^0+$/u.test(seg));
}

function isLinkLocalIpv6(host: string): boolean {
  const firstGroup = host.split(':')[0] ?? '';
  if (!firstGroup || !/^[0-9a-f]{1,4}$/u.test(firstGroup)) return false;
  const value = Number.parseInt(firstGroup, 16);
  // fe80::/10 spans 0xfe80..0xfebf.
  return (value & 0xffc0) === 0xfe80;
}

/**
 * Rejects cloud metadata endpoints, link-local ranges (`169.254.0.0/16`, `fe80::/10`),
 * and unspecified addresses (`0.0.0.0`, `::`) to mitigate SSRF against local/cloud metadata services.
 */
export function isBlockedEmbeddingHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/gu, '')
    .toLowerCase()
    .replace(/\.+$/u, '');
  if (!host) return true;
  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog')
  ) {
    return true;
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    return isBlockedIpv4(host);
  }
  if (ipKind === 6) {
    if (isUnspecifiedIpv6(host) || isLinkLocalIpv6(host)) return true;
    const mappedV4 = extractMappedIpv4FromIpv6(host);
    if (mappedV4 && isBlockedIpv4(mappedV4)) return true;
  }
  return false;
}

/**
 * Validates and normalizes an embedding endpoint base URL: enforces HTTPS (or loopback HTTP)
 * via `normalizeBase` and blocks link-local, unspecified, and cloud metadata hosts.
 */
export function normalizeEmbeddingBaseUrl(raw: unknown): string {
  const normalized = normalizeBase(raw);
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  if (isBlockedEmbeddingHost(url.hostname)) {
    throw new HostError('INVALID_MODEL_DESTINATION', {
      reason: 'Blocked link-local, unspecified, or cloud metadata embedding host.',
    });
  }
  return normalized;
}

/**
 * Strictly validates an embedding `modelId` to prevent URL path traversal or query/fragment
 * injection (notably on Google Gemini `batchEmbedContents` URL construction).
 */
export function validateEmbeddingModelId(raw: string, protocol: EmbeddingProtocol): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EMBEDDING_MODEL_ID_CHARS) {
    throw new HostError('INVALID_FIELD', {
      field: 'modelId',
      reason: 'Embedding model ID must be between 1 and 200 characters.',
    });
  }
  if (
    trimmed.includes('..') ||
    /[?#\\\s\u0000-\u001f\u007f]/u.test(trimmed) ||
    /%2[ef]|%5c|%00|%3f|%23/iu.test(trimmed)
  ) {
    throw new HostError('INVALID_FIELD', {
      field: 'modelId',
      reason: 'Embedding model ID contains forbidden characters or path traversal sequences.',
    });
  }
  if (protocol === 'gemini-embeddings') {
    const clean = trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
    if (!clean || clean.includes('/') || clean.includes(':')) {
      throw new HostError('INVALID_FIELD', {
        field: 'modelId',
        reason: 'Gemini embedding model ID must not contain "/" or ":" after the optional "models/" prefix.',
      });
    }
  }
  return trimmed;
}

/**
 * Normalizes an embedding base URL to a deterministic lowercase origin + trimmed path
 * suitable for stable `model_fingerprint` computation.
 */
export function normalizeEmbeddingEndpointForFingerprint(endpoint: string): string {
  try {
    const url = new URL(endpoint.trim());
    if (url.protocol === 'http:' && url.hostname === 'localhost') {
      url.hostname = '127.0.0.1';
    }
    const cleanPath = url.pathname.replace(/\/+$/u, '');
    return `${url.protocol}//${url.host.toLowerCase()}${cleanPath}`;
  } catch {
    return endpoint.trim().replace(/\/+$/u, '').toLowerCase();
  }
}

/**
 * Deterministic SHA-256 model fingerprint scoping stored vectors to a specific
 * `(providerKind, normalizedEndpoint, modelId, dims)` tuple.
 */
export function computeEmbeddingModelFingerprint(params: {
  protocol: EmbeddingProtocol;
  endpoint: string;
  modelId: string;
  dims: number;
}): string {
  const normalizedEndpoint = normalizeEmbeddingEndpointForFingerprint(params.endpoint);
  const key = `${params.protocol}|${normalizedEndpoint}|${params.modelId.trim()}|${Math.floor(params.dims)}`;
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32);
}
