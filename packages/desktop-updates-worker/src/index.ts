/**
 * Read-only Cloudflare Worker serving TideHand Desktop update feeds, `.blockmap`
 * differential files, signed binaries, and localized `releases-notes.json` from R2.
 *
 * Security & caching properties:
 * - Zero write endpoints and zero signing keys on edge.
 * - Strict flat filename allowlist prevents path traversal or arbitrary object access.
 * - Full HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`) support
 *   for `electron-updater` differential downloads and resumable baseline pre-warming.
 */

export interface DesktopUpdateRange {
  offset?: number;
  length?: number;
  suffix?: number;
}

export interface DesktopUpdateObjectHead {
  readonly size: number;
  readonly httpEtag: string;
  readonly httpMetadata?: { contentType?: string };
}

export interface DesktopUpdateObject extends DesktopUpdateObjectHead {
  readonly body: ReadableStream<Uint8Array>;
  readonly range?: { offset: number; length: number };
}

export interface DesktopUpdateBucket {
  head(key: string): Promise<DesktopUpdateObjectHead | null>;
  get(key: string, options?: { range?: DesktopUpdateRange }): Promise<DesktopUpdateObject | null>;
}

export interface DesktopUpdatesEnv {
  DESKTOP_UPDATES: DesktopUpdateBucket;
}

const MUTABLE_MANIFEST_RE = /^(?:latest|beta)(?:-mac|-linux|-linux-arm64)?\.yml$/;
const MUTABLE_METADATA_FILES = new Set(['releases-notes.json', 'policy.json', 'SHA256SUMS.txt']);
const VERSIONED_ARTIFACT_RE =
  /^TideHand-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-(?:mac|win|linux)-(?:arm64|x64|universal)\.(?:zip|zip\.blockmap|dmg|exe|exe\.blockmap|AppImage)$/;

const MUTABLE_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=60';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export interface ResolvedDesktopArtifact {
  key: string;
  immutable: boolean;
  contentType: string;
}

/**
 * Validates a URL pathname against the flat desktop artifact allowlist.
 * Returns `null` for disallowed paths, nested directories, or traversal sequences.
 */
export function resolveDesktopArtifactKey(pathname: string): ResolvedDesktopArtifact | null {
  if (!pathname.startsWith('/')) return null;
  const raw = pathname.slice(1);
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded.includes('..')) return null;

  if (MUTABLE_MANIFEST_RE.test(decoded)) {
    return { key: decoded, immutable: false, contentType: 'text/yaml; charset=utf-8' };
  }
  if (MUTABLE_METADATA_FILES.has(decoded)) {
    return {
      key: decoded,
      immutable: false,
      contentType: decoded.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    };
  }
  if (VERSIONED_ARTIFACT_RE.test(decoded)) {
    return {
      key: decoded,
      immutable: true,
      contentType: decoded.endsWith('.zip') ? 'application/zip' : 'application/octet-stream',
    };
  }
  return null;
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

const STRICT_DIGITS_RE = /^\d+$/;

/**
 * Parses a single-range RFC 9110 `Range: bytes=...` header against a known object `size`.
 * Returns `'unsatisfiable'` for out-of-bounds ranges, `null` when absent or syntactically invalid.
 */
export function parseSingleByteRange(header: string | null, size: number): ParsedByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return null;
  const dash = spec.indexOf('-');
  if (dash === -1) return null;
  if (size <= 0) return 'unsatisfiable';

  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (!startStr && endStr) {
    if (!STRICT_DIGITS_RE.test(endStr)) return null;
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const clamped = Math.min(suffix, size);
    return { start: size - clamped, end: size - 1 };
  }

  if (!STRICT_DIGITS_RE.test(startStr)) return null;
  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'unsatisfiable';

  if (!endStr) {
    return { start, end: size - 1 };
  }

  if (!STRICT_DIGITS_RE.test(endStr)) return null;
  const end = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header || !etag) return false;
  const stripWeak = (v: string) => v.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return header.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || stripWeak(trimmed) === target;
  });
}

function buildBaseHeaders(artifact: ResolvedDesktopArtifact, head: DesktopUpdateObjectHead): Headers {
  const headers = new Headers({
    'Content-Type': head.httpMetadata?.contentType || artifact.contentType,
    'Cache-Control': artifact.immutable ? IMMUTABLE_CACHE_CONTROL : MUTABLE_CACHE_CONTROL,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  });
  if (head.httpEtag) {
    headers.set('ETag', head.httpEtag);
  }
  return headers;
}

function textResponse(status: number, body: string, extraHeaders?: Record<string, string>): Response {
  return new Response(`${body}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  });
}

export async function handleDesktopUpdatesRequest(request: Request, env: DesktopUpdatesEnv): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return textResponse(405, 'method_not_allowed', { Allow: 'GET, HEAD' });
  }

  const url = new URL(request.url);
  if (url.pathname === '/healthz') {
    return textResponse(200, 'ok');
  }

  const artifact = resolveDesktopArtifactKey(url.pathname);
  if (!artifact) {
    return textResponse(404, 'not_found');
  }

  const head = await env.DESKTOP_UPDATES.head(artifact.key);
  if (!head) {
    return textResponse(404, 'not_found');
  }

  if (matchesIfNoneMatch(request.headers.get('if-none-match'), head.httpEtag)) {
    const headers = buildBaseHeaders(artifact, head);
    return new Response(null, { status: 304, headers });
  }

  if (request.method === 'HEAD') {
    const headers = buildBaseHeaders(artifact, head);
    headers.set('Content-Length', String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const parsedRange = parseSingleByteRange(request.headers.get('range'), head.size);
  if (parsedRange === 'unsatisfiable') {
    return textResponse(416, 'range_not_satisfiable', {
      'Content-Range': `bytes */${head.size}`,
    });
  }

  if (parsedRange) {
    const requestedLength = parsedRange.end - parsedRange.start + 1;
    const obj = await env.DESKTOP_UPDATES.get(artifact.key, {
      range: { offset: parsedRange.start, length: requestedLength },
    });
    if (!obj) {
      return textResponse(404, 'not_found');
    }
    // Guard against concurrent overwrite between HEAD and GET on mutable manifests.
    if ((head.httpEtag && obj.httpEtag && obj.httpEtag !== head.httpEtag) || parsedRange.end >= obj.size) {
      void obj.body.cancel?.();
      const fullObj = await env.DESKTOP_UPDATES.get(artifact.key);
      if (!fullObj) return textResponse(404, 'not_found');
      const headers = buildBaseHeaders(artifact, fullObj);
      headers.set('Content-Length', String(fullObj.size));
      return new Response(fullObj.body, { status: 200, headers });
    }
    const actualOffset = obj.range?.offset ?? parsedRange.start;
    const actualLength = obj.range?.length ?? requestedLength;
    const headers = buildBaseHeaders(artifact, obj);
    headers.set('Content-Length', String(actualLength));
    headers.set('Content-Range', `bytes ${actualOffset}-${actualOffset + actualLength - 1}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers });
  }

  const obj = await env.DESKTOP_UPDATES.get(artifact.key);
  if (!obj) {
    return textResponse(404, 'not_found');
  }
  const headers = buildBaseHeaders(artifact, obj);
  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

export default {
  fetch(request: Request, env: DesktopUpdatesEnv): Promise<Response> {
    return handleDesktopUpdatesRequest(request, env);
  },
};
