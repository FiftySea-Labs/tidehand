import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { HostError } from '../../shared/host';

export const PREVIEW_SCHEME = 'tidehand-preview';
export const MAX_PREVIEW_PROTOCOL_BYTES = MAX_ATTACHMENT_BYTES;
/** Aggregate in-memory cap for remote buffer preview entries to prevent unbounded main-process RAM growth. */
export const MAX_TOTAL_PREVIEW_BUFFER_BYTES = 160 * 1024 * 1024;
const MAX_STORED_PREVIEW_ENTRIES = 128;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
/** Cap open-ended `bytes=N-` range reads so video seeking streams smoothly without buffering 50 MiB per request. */
const MAX_OPEN_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const STRICT_DECIMAL_RE = /^\d+$/;

export const INLINE_PLAYABLE_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
  'video/ogg',
  'video/x-matroska',
]);

export const INLINE_PLAYABLE_AUDIO_MIMES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/wav',
  'audio/ogg',
  'audio/flac',
  'audio/aac',
  'audio/webm',
]);

const ALLOWED_PREVIEW_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/svg+xml',
  ...INLINE_PLAYABLE_VIDEO_MIMES,
  ...INLINE_PLAYABLE_AUDIO_MIMES,
]);

type PreviewEntry =
  | {
      kind: 'file';
      filePath: string;
      name: string;
      mimeType: string;
      maxBytes: number;
      expiresAt: number;
    }
  | {
      kind: 'buffer';
      bytes: Buffer;
      sha256: string;
      name: string;
      mimeType: string;
      expiresAt: number;
    };

const entries = new Map<string, PreviewEntry>();

function normalizePreviewMime(raw: string): string {
  const mime = raw.trim().toLowerCase().split(';')[0] ?? '';
  if (!ALLOWED_PREVIEW_MIMES.has(mime)) {
    throw new HostError('PREVIEW_UNSUPPORTED_MIME', { mimeType: raw });
  }
  return mime;
}

function sanitizePreviewFileName(raw: string): string {
  const base = basename(raw.trim() || 'preview')
    .replace(/[\u0000-\u001f/\\?#%]+/g, '_')
    .slice(0, 120);
  return base || 'preview';
}

function totalStoredBufferBytes(): number {
  let total = 0;
  for (const entry of entries.values()) {
    if (entry.kind === 'buffer') total += entry.bytes.byteLength;
  }
  return total;
}

function evictExpiredAndOverflow(now: number, incomingBufferBytes = 0): void {
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(id);
  }
  if (incomingBufferBytes > 0) {
    let total = totalStoredBufferBytes();
    if (total + incomingBufferBytes > MAX_TOTAL_PREVIEW_BUFFER_BYTES) {
      for (const [id, entry] of entries) {
        if (entry.kind !== 'buffer') continue;
        entries.delete(id);
        total -= entry.bytes.byteLength;
        if (total + incomingBufferBytes <= MAX_TOTAL_PREVIEW_BUFFER_BYTES) break;
      }
    }
  }
  while (entries.size >= MAX_STORED_PREVIEW_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (!oldest) break;
    entries.delete(oldest);
  }
}

/**
 * Registers a vetted local file for read-only preview over the isolated
 * `tidehand-preview://asset/<token>/<name>` protocol without exposing host paths
 * to the renderer or allowing `data:` iframes in the main window CSP.
 */
export function registerPreviewFile(params: { filePath: string; name: string; mimeType: string; maxBytes?: number }): {
  id: string;
  url: string;
} {
  const mimeType = normalizePreviewMime(params.mimeType);
  const ceiling = INLINE_PLAYABLE_AUDIO_MIMES.has(mimeType) ? 200 * 1024 * 1024 : MAX_PREVIEW_PROTOCOL_BYTES;
  const maxBytes = Math.min(params.maxBytes ?? ceiling, ceiling);
  let info;
  try {
    info = statSync(params.filePath);
  } catch {
    throw new HostError('ATTACHMENT_UNAVAILABLE');
  }
  if (!info.isFile() || info.size === 0) throw new HostError('ATTACHMENT_UNAVAILABLE');
  if (info.size > maxBytes) throw new HostError('FILE_TOO_LARGE', { maxBytes });

  const now = Date.now();
  evictExpiredAndOverflow(now);
  const id = randomUUID();
  const safeName = sanitizePreviewFileName(params.name);
  entries.set(id, {
    kind: 'file',
    filePath: params.filePath,
    name: safeName,
    mimeType,
    maxBytes,
    expiresAt: now + PREVIEW_TTL_MS,
  });
  return { id, url: `${PREVIEW_SCHEME}://asset/${id}/${encodeURIComponent(safeName)}` };
}

/**
 * Registers an in-memory binary payload (such as a remote-fetched PDF, image, or video)
 * for read-only preview over `tidehand-preview://asset/<token>/<name>`, enforcing an aggregate
 * buffer memory budget and deduplicating identical unexpired buffers.
 */
export function registerPreviewBuffer(params: { bytes: Buffer; name: string; mimeType: string; maxBytes?: number }): {
  id: string;
  url: string;
} {
  const mimeType = normalizePreviewMime(params.mimeType);
  const maxBytes = Math.min(params.maxBytes ?? MAX_PREVIEW_PROTOCOL_BYTES, MAX_PREVIEW_PROTOCOL_BYTES);
  if (!params.bytes || params.bytes.length === 0) throw new HostError('ATTACHMENT_UNAVAILABLE');
  if (params.bytes.length > maxBytes) throw new HostError('FILE_TOO_LARGE', { maxBytes });

  const now = Date.now();
  const safeName = sanitizePreviewFileName(params.name);
  const sha256 = createHash('sha256').update(params.bytes).digest('hex');

  for (const [existingId, existing] of entries) {
    if (
      existing.kind === 'buffer' &&
      existing.expiresAt > now &&
      existing.sha256 === sha256 &&
      existing.mimeType === mimeType &&
      existing.bytes.byteLength === params.bytes.byteLength
    ) {
      // Refresh LRU position and TTL for repeated opens of the same remote preview.
      entries.delete(existingId);
      entries.set(existingId, { ...existing, name: safeName, expiresAt: now + PREVIEW_TTL_MS });
      return { id: existingId, url: `${PREVIEW_SCHEME}://asset/${existingId}/${encodeURIComponent(safeName)}` };
    }
  }

  evictExpiredAndOverflow(now, params.bytes.byteLength);
  const id = randomUUID();
  entries.set(id, {
    kind: 'buffer',
    bytes: params.bytes,
    sha256,
    name: safeName,
    mimeType,
    expiresAt: now + PREVIEW_TTL_MS,
  });
  return { id, url: `${PREVIEW_SCHEME}://asset/${id}/${encodeURIComponent(safeName)}` };
}

/**
 * Parses a bounded `data:<mime>;base64,...` URI and registers it under `tidehand-preview://`.
 */
export function registerPreviewFromDataUrl(params: { dataUrl: string; name: string; maxBytes?: number }): {
  id: string;
  url: string;
} {
  const maxBytes = params.maxBytes ?? MAX_PREVIEW_PROTOCOL_BYTES;
  const maxEncodedChars = Math.ceil((maxBytes * 4) / 3) + 256;
  if (params.dataUrl.length > maxEncodedChars) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes });
  }
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(params.dataUrl);
  if (!match) throw new HostError('INVALID_INPUT');
  const mimeType = match[1]!;
  const bytes = Buffer.from(match[2]!, 'base64');
  return registerPreviewBuffer({ bytes, name: params.name, mimeType, maxBytes });
}

function isTrustedPreviewOrigin(origin: string | null): boolean {
  if (!origin || origin === 'null') return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === `${PREVIEW_SCHEME}:`) return true;
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  if (!isTrustedPreviewOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin && origin !== 'null' ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    Vary: 'Origin',
  };
}

function buildResponseHeaders(
  mimeType: string,
  extra?: Record<string, string>,
  origin: string | null = null,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': mimeType,
    'Accept-Ranges': 'bytes',
    ...buildCorsHeaders(origin),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': mimeType === 'application/pdf' ? 'no-store' : 'private, max-age=300',
    ...extra,
  };
  if (mimeType === 'application/pdf') {
    headers['Content-Disposition'] = 'inline';
  }
  // Enforce Chromium sandbox header on SVG documents so direct navigation can never run script or egress.
  if (mimeType === 'image/svg+xml') {
    headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  }
  return headers;
}

type ParsedByteRange = { ok: true; start: number; end: number } | { ok: false };

function parseSingleByteRange(header: string, totalSize: number): ParsedByteRange | null {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return null;
  const spec = trimmed.slice(6).trim();
  // Reject multi-range requests cleanly by falling back to full response.
  if (!spec || spec.includes(',')) return null;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { ok: false };
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();
  if (!startRaw && !endRaw) return { ok: false };

  if (!startRaw) {
    // RFC 9110 suffix-byte-range-spec: strictly decimal digits `bytes=-N`.
    if (!STRICT_DECIMAL_RE.test(endRaw)) return { ok: false };
    const suffixLen = Number(endRaw);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffixLen);
    return { ok: true, start, end: totalSize - 1 };
  }

  if (!STRICT_DECIMAL_RE.test(startRaw)) return { ok: false };
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false };

  if (!endRaw) {
    const end = Math.min(totalSize - 1, start + MAX_OPEN_RANGE_CHUNK_BYTES - 1);
    return { ok: true, start, end };
  }

  if (!STRICT_DECIMAL_RE.test(endRaw)) return { ok: false };
  const requestedEnd = Number(endRaw);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return { ok: false };
  const end = Math.min(totalSize - 1, requestedEnd);
  return { ok: true, start, end };
}

async function readFileRange(filePath: string, start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  const length = end - start + 1;
  const handle = await open(filePath, 'r');
  try {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(out, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset === length ? out : out.slice(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * Serves token-registered read-only previews over Electron's `tidehand-preview://` protocol,
 * including HTTP `HEAD` and `Range: bytes=...` (`206 Partial Content`) streaming for video playback.
 */
export async function handlePreviewRequest(request: Request): Promise<Response> {
  try {
    const method = request.method.toUpperCase();
    const origin = request.headers.get('origin');
    const plainErrorHeaders = (extra?: Record<string, string>) => ({
      'Content-Type': 'text/plain; charset=utf-8',
      ...buildCorsHeaders(origin),
      ...extra,
    });
    if (method === 'OPTIONS') {
      if (!isTrustedPreviewOrigin(origin)) {
        return new Response('Forbidden', {
          status: 403,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...buildCorsHeaders(origin),
          'Access-Control-Max-Age': '600',
        },
      });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: plainErrorHeaders({ Allow: 'GET, HEAD, OPTIONS' }),
      });
    }

    const parsed = new URL(request.url);
    if (parsed.hostname !== 'asset') {
      return new Response('Not Found', { status: 404, headers: plainErrorHeaders() });
    }
    const match = /^\/([a-f0-9-]+)(?:\/[^/]*)?$/i.exec(parsed.pathname);
    const id = match?.[1];
    if (!id) {
      return new Response('Not Found', { status: 404, headers: plainErrorHeaders() });
    }
    const entry = entries.get(id);
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) entries.delete(id);
      return new Response('Not Found', { status: 404, headers: plainErrorHeaders() });
    }

    const totalSize = entry.kind === 'buffer' ? entry.bytes.byteLength : (await stat(entry.filePath)).size;
    if (entry.kind === 'file' && totalSize > entry.maxBytes) {
      return new Response('Payload Too Large', {
        status: 413,
        headers: plainErrorHeaders(),
      });
    }

    const rangeHeader = request.headers.get('range');
    if (rangeHeader && totalSize > 0) {
      const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
      if (parsedRange) {
        if (!parsedRange.ok) {
          return new Response(null, {
            status: 416,
            headers: buildResponseHeaders(entry.mimeType, { 'Content-Range': `bytes */${totalSize}` }, origin),
          });
        }
        const { start, end } = parsedRange;
        if (method === 'HEAD') {
          return new Response(null, {
            status: 206,
            headers: buildResponseHeaders(
              entry.mimeType,
              {
                'Content-Range': `bytes ${start}-${end}/${totalSize}`,
                'Content-Length': String(end - start + 1),
              },
              origin,
            ),
          });
        }
        const slice: Uint8Array<ArrayBuffer> =
          entry.kind === 'buffer'
            ? new Uint8Array(entry.bytes.subarray(start, end + 1))
            : await readFileRange(entry.filePath, start, end);
        if (slice.byteLength === 0) {
          const currentTotal = entry.kind === 'buffer' ? totalSize : (await stat(entry.filePath)).size;
          return new Response(null, {
            status: 416,
            headers: buildResponseHeaders(entry.mimeType, { 'Content-Range': `bytes */${currentTotal}` }, origin),
          });
        }
        const actualEnd = start + slice.byteLength - 1;
        const reportedTotal =
          slice.byteLength === end - start + 1
            ? totalSize
            : Math.max(actualEnd + 1, entry.kind === 'buffer' ? totalSize : (await stat(entry.filePath)).size);
        return new Response(slice, {
          status: 206,
          headers: buildResponseHeaders(
            entry.mimeType,
            {
              'Content-Range': `bytes ${start}-${actualEnd}/${reportedTotal}`,
              'Content-Length': String(slice.byteLength),
            },
            origin,
          ),
        });
      }
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: buildResponseHeaders(entry.mimeType, { 'Content-Length': String(totalSize) }, origin),
      });
    }

    const bytes = entry.kind === 'buffer' ? entry.bytes : await readFile(entry.filePath);
    if (entry.kind === 'file' && bytes.length > entry.maxBytes) {
      return new Response('Payload Too Large', {
        status: 413,
        headers: plainErrorHeaders(),
      });
    }

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: buildResponseHeaders(entry.mimeType, { 'Content-Length': String(bytes.byteLength) }, origin),
    });
  } catch {
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

/** Returns aggregate bytes held by in-memory buffer preview entries (for tests/diagnostics). */
export function getPreviewBufferByteTotal(): number {
  return totalStoredBufferBytes();
}

/** Clears all registered preview entries (primarily for tests or session teardown). */
export function clearPreviewEntries(): void {
  entries.clear();
}
