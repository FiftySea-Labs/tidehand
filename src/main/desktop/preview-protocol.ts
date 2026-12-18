import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { HostError } from '../../shared/host';

export const PREVIEW_SCHEME = 'tidehand-preview';
export const MAX_PREVIEW_PROTOCOL_BYTES = MAX_ATTACHMENT_BYTES;
const MAX_STORED_PREVIEW_ENTRIES = 128;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
/** Cap open-ended `bytes=N-` range reads so video seeking streams smoothly without buffering 50 MiB per request. */
const MAX_OPEN_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;

const ALLOWED_PREVIEW_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/svg+xml',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
  'video/ogg',
  'video/x-matroska',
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

function evictExpiredAndOverflow(now: number): void {
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(id);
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
  const maxBytes = Math.min(params.maxBytes ?? MAX_PREVIEW_PROTOCOL_BYTES, MAX_PREVIEW_PROTOCOL_BYTES);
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
 * for read-only preview over `tidehand-preview://asset/<token>/<name>`.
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
  evictExpiredAndOverflow(now);
  const id = randomUUID();
  const safeName = sanitizePreviewFileName(params.name);
  entries.set(id, {
    kind: 'buffer',
    bytes: params.bytes,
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

function buildResponseHeaders(mimeType: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': mimeType,
    'Accept-Ranges': 'bytes',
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
  // Reject multi-range requests cleanly by falling back or returning unsatisfiable.
  if (!spec || spec.includes(',')) return null;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { ok: false };
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();
  if (!startRaw && !endRaw) return { ok: false };

  if (!startRaw) {
    // Suffix range: `bytes=-N` returns the last N bytes.
    const suffixLen = Number(endRaw);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffixLen);
    return { ok: true, start, end: totalSize - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) return { ok: false };

  if (!endRaw) {
    const end = Math.min(totalSize - 1, start + MAX_OPEN_RANGE_CHUNK_BYTES - 1);
    return { ok: true, start, end };
  }

  const requestedEnd = Number(endRaw);
  if (!Number.isInteger(requestedEnd) || requestedEnd < start) return { ok: false };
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
    const parsed = new URL(request.url);
    if (parsed.hostname !== 'asset') {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const match = /^\/([a-f0-9-]+)(?:\/[^/]*)?$/i.exec(parsed.pathname);
    const id = match?.[1];
    if (!id) {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const entry = entries.get(id);
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) entries.delete(id);
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    const totalSize = entry.kind === 'buffer' ? entry.bytes.byteLength : (await stat(entry.filePath)).size;
    if (entry.kind === 'file' && totalSize > entry.maxBytes) {
      return new Response('Payload Too Large', {
        status: 413,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const method = request.method.toUpperCase();
    const rangeHeader = request.headers.get('range');
    if (rangeHeader && totalSize > 0) {
      const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
      if (parsedRange) {
        if (!parsedRange.ok) {
          return new Response(null, {
            status: 416,
            headers: buildResponseHeaders(entry.mimeType, {
              'Content-Range': `bytes */${totalSize}`,
            }),
          });
        }
        const { start, end } = parsedRange;
        const sliceLen = end - start + 1;
        const rangeHeaders = buildResponseHeaders(entry.mimeType, {
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(sliceLen),
        });
        if (method === 'HEAD') {
          return new Response(null, { status: 206, headers: rangeHeaders });
        }
        const slice: Uint8Array<ArrayBuffer> =
          entry.kind === 'buffer'
            ? new Uint8Array(entry.bytes.subarray(start, end + 1))
            : await readFileRange(entry.filePath, start, end);
        return new Response(slice, { status: 206, headers: rangeHeaders });
      }
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: buildResponseHeaders(entry.mimeType, { 'Content-Length': String(totalSize) }),
      });
    }

    const bytes = entry.kind === 'buffer' ? entry.bytes : await readFile(entry.filePath);
    if (entry.kind === 'file' && bytes.length > entry.maxBytes) {
      return new Response('Payload Too Large', {
        status: 413,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: buildResponseHeaders(entry.mimeType, { 'Content-Length': String(bytes.byteLength) }),
    });
  } catch {
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

/** Clears all registered preview entries (primarily for tests or session teardown). */
export function clearPreviewEntries(): void {
  entries.clear();
}
