/**
 * Read-only binary mirror handler for TideHand Desktop (`/desktop/<file>`) and
 * Android direct-install APKs (`/android/<file>`) sharing the private R2 bucket
 * backing `ota.tidehand.app`.
 *
 * Security & caching properties:
 * - Zero write endpoints and zero signing keys on edge.
 * - Strict prefix & flat filename allowlists keep mobile OTA keys (`pointers/`,
 *   `updates/`, `assets/`, `policy.json`) completely isolated.
 * - Full RFC 9110 single-range HTTP `Range` (`206`/`416`), weak/multi-value
 *   `If-None-Match` (`304`), and concurrent overwrite guard for mutable manifests.
 */

export interface BinaryMirrorRange {
  offset?: number;
  length?: number;
  suffix?: number;
}

export interface BinaryMirrorObjectHead {
  readonly size: number;
  readonly httpEtag: string;
  readonly httpMetadata?: { contentType?: string };
}

export interface BinaryMirrorObject extends BinaryMirrorObjectHead {
  readonly body: ReadableStream<Uint8Array>;
  readonly range?: { offset: number; length: number };
}

export interface BinaryMirrorBucket {
  head?(key: string): Promise<BinaryMirrorObjectHead | null>;
  get(key: string, options?: { range?: BinaryMirrorRange }): Promise<BinaryMirrorObject | null>;
}

const DESKTOP_MANIFEST_RE = /^(?:latest|beta)(?:-mac|-linux|-linux-arm64)?\.yml$/;
const DESKTOP_METADATA_FILES = new Set(['releases-notes.json', 'SHA256SUMS.txt']);
const DESKTOP_ARTIFACT_RE =
  /^TideHand-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-(?:mac|win|linux)-(?:arm64|x64|x86_64|universal)\.(?:zip|zip\.blockmap|dmg|exe|exe\.blockmap|AppImage)$/;

const ANDROID_APK_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.apk(?:\.sha256)?$/;
const DEBUG_OR_UNSIGNED_APK_RE = /(?:^|[-_.])(?:debug|unsigned)(?:[-_.]|\.apk(?:\.sha256)?$)/i;

const MUTABLE_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=60';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export interface ResolvedBinaryArtifact {
  key: string;
  immutable: boolean;
  contentType: string;
}

function decodeFlatSegment(rawSegment: string): string | null {
  if (!rawSegment || rawSegment.includes('/') || rawSegment.includes('\\') || rawSegment.includes('..')) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('..') ||
    decoded.startsWith('.')
  ) {
    return null;
  }
  return decoded;
}

/**
 * Validates `/desktop/<file>` or `/android/<file>` URL pathnames and maps them
 * to strictly prefixed R2 keys (`desktop/<file>` / `android/<file>`).
 */
export function resolveBinaryArtifactKey(pathname: string): ResolvedBinaryArtifact | null {
  if (pathname.startsWith('/desktop/')) {
    const fileName = decodeFlatSegment(pathname.slice('/desktop/'.length));
    if (!fileName) return null;

    if (DESKTOP_MANIFEST_RE.test(fileName)) {
      return { key: `desktop/${fileName}`, immutable: false, contentType: 'text/yaml; charset=utf-8' };
    }
    if (DESKTOP_METADATA_FILES.has(fileName)) {
      return {
        key: `desktop/${fileName}`,
        immutable: false,
        contentType: fileName.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      };
    }
    if (DESKTOP_ARTIFACT_RE.test(fileName)) {
      return {
        key: `desktop/${fileName}`,
        immutable: true,
        contentType: fileName.endsWith('.zip') ? 'application/zip' : 'application/octet-stream',
      };
    }
    return null;
  }

  if (pathname.startsWith('/android/')) {
    const fileName = decodeFlatSegment(pathname.slice('/android/'.length));
    if (!fileName || !ANDROID_APK_FILE_RE.test(fileName) || DEBUG_OR_UNSIGNED_APK_RE.test(fileName)) {
      return null;
    }
    return {
      key: `android/${fileName}`,
      immutable: true,
      contentType: fileName.endsWith('.sha256')
        ? 'text/plain; charset=utf-8'
        : 'application/vnd.android.package-archive',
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

/**
 * Evaluates an RFC 9110 §13.1.5 `If-Range` precondition against the current object ETag.
 * Returns `true` when `If-Range` is absent (Range applies unconditionally) or when both
 * the header value and stored ETag are strong entity-tags that match verbatim.
 */
export function matchesIfRange(header: string | null, etag: string): boolean {
  if (header === null) return true;
  const candidate = header.trim();
  if (!candidate) return true;
  const target = etag.trim();
  if (!target) return false;
  if (/^w\//i.test(candidate) || /^w\//i.test(target)) return false;
  return candidate === target;
}

function buildBaseHeaders(artifact: ResolvedBinaryArtifact, head: BinaryMirrorObjectHead): Headers {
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

async function resolveObjectHead(bucket: BinaryMirrorBucket, key: string): Promise<BinaryMirrorObjectHead | null> {
  if (typeof bucket.head === 'function') {
    return bucket.head(key);
  }
  const obj = await bucket.get(key);
  if (!obj) return null;
  void obj.body.cancel?.();
  return {
    size: obj.size,
    httpEtag: obj.httpEtag,
    httpMetadata: obj.httpMetadata,
  };
}

export async function handleBinaryMirrorRequest(
  request: Request,
  url: URL,
  bucket: BinaryMirrorBucket,
): Promise<Response> {
  const artifact = resolveBinaryArtifactKey(url.pathname);
  if (!artifact) {
    return textResponse(404, 'Not found.');
  }

  const head = await resolveObjectHead(bucket, artifact.key);
  if (!head) {
    return textResponse(404, 'Not found.');
  }

  if (matchesIfNoneMatch(request.headers.get('if-none-match'), head.httpEtag)) {
    return new Response(null, { status: 304, headers: buildBaseHeaders(artifact, head) });
  }

  if (request.method === 'HEAD') {
    const headers = buildBaseHeaders(artifact, head);
    headers.set('Content-Length', String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const ifRangeMatched = matchesIfRange(request.headers.get('if-range'), head.httpEtag);
  const parsedRange = ifRangeMatched ? parseSingleByteRange(request.headers.get('range'), head.size) : null;
  if (parsedRange === 'unsatisfiable') {
    return textResponse(416, 'Range not satisfiable.', {
      'Content-Range': `bytes */${head.size}`,
    });
  }

  if (parsedRange) {
    const requestedLength = parsedRange.end - parsedRange.start + 1;
    const obj = await bucket.get(artifact.key, {
      range: { offset: parsedRange.start, length: requestedLength },
    });
    if (!obj) {
      return textResponse(404, 'Not found.');
    }
    // Guard against concurrent overwrite between HEAD and GET on mutable manifests.
    if ((head.httpEtag && obj.httpEtag && obj.httpEtag !== head.httpEtag) || parsedRange.end >= obj.size) {
      void obj.body.cancel?.();
      const fullObj = await bucket.get(artifact.key);
      if (!fullObj) return textResponse(404, 'Not found.');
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

  const obj = await bucket.get(artifact.key);
  if (!obj) {
    return textResponse(404, 'Not found.');
  }
  const headers = buildBaseHeaders(artifact, obj);
  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}
