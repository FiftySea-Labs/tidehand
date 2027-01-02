import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  ARTIFACT_EGRESS_GUARD_BODY,
  ARTIFACT_EXTERNAL_ASSETS_CSP,
  ARTIFACT_SANDBOX_CSP,
  buildArtifactSandboxCsp,
  buildSandboxedArtifactDocument as buildSharedSandboxedArtifactDocument,
  stripResourceHints,
} from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';
import { clearRemoteArtifactCacheForHost } from './artifact-remote-cache';

export { ARTIFACT_EXTERNAL_ASSETS_CSP, ARTIFACT_SANDBOX_CSP, buildArtifactSandboxCsp, stripResourceHints };
export const ARTIFACT_SCHEME = 'tidehand-artifact';
export const ARTIFACT_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: false,
  corsEnabled: true,
  stream: true,
} as const;
export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_ARTIFACT_BYTES = 32 * 1024 * 1024;
export const MAX_ARTIFACT_PROTOCOL_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_STORED_ARTIFACTS = 32;
const MAX_OPEN_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const STRICT_DECIMAL_RE = /^\d+$/;
const BLOCKED_ASSET_MIMES = new Set(['text/html', 'application/xhtml+xml']);

/**
 * Neutralizes network egress, WebRTC, media device probing, and nested document
 * backdoors (via `@tidehand/remote-protocol`) and attaches the Desktop iframe
 * resize/theme/user-activated link bridge before any model-authored script runs.
 */
export const DEVICE_SURFACE_GUARD_SCRIPT = `(function(){
  'use strict';${ARTIFACT_EGRESS_GUARD_BODY}
  var post = function(payload) {
    try { window.parent.postMessage(payload, '*'); } catch (_) {}
  };
  var lastHeight = 0;
  var measure = function() {
    var body = document.body;
    if (!body) return;
    var h = Math.ceil(Math.max(body.scrollHeight, body.offsetHeight));
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      post({ type: 'artifact/resize', height: h });
    }
  };
  var scheduled = false;
  var scheduleMeasure = function() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function() { scheduled = false; measure(); });
  };
  window.addEventListener('message', function(event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'artifact/theme-changed') {
      var root = document.documentElement;
      if (data.colorScheme === 'light' || data.colorScheme === 'dark') {
        root.style.colorScheme = data.colorScheme;
        root.dataset.theme = data.colorScheme;
      }
      if (data.variables && typeof data.variables === 'object') {
        Object.keys(data.variables).forEach(function(k) {
          if (/^--[a-z0-9-]+$/i.test(k) && typeof data.variables[k] === 'string') {
            root.style.setProperty(k, data.variables[k]);
          }
        });
      }
      scheduleMeasure();
    }
  });
  document.addEventListener('click', function(event) {
    var el = event.target;
    while (el && el.nodeType === 1 && el.tagName !== 'A') el = el.parentElement;
    if (el && el.tagName === 'A' && el.getAttribute('href')) {
      var href = el.getAttribute('href');
      if (/^https?:\\/\\//i.test(href)) {
        event.preventDefault();
        if (navigator.userActivation && navigator.userActivation.isActive) {
          post({ type: 'artifact/open-link', url: href });
        }
      }
    }
  }, true);
  Object.defineProperty(window, 'tidehandArtifact', {
    configurable: false,
    writable: false,
    value: Object.freeze({
      sendMessage: function(text) {
        if (typeof text !== 'string' || !text.trim()) return false;
        if (!navigator.userActivation || !navigator.userActivation.isActive) return false;
        post({ type: 'artifact/send-message', text: text.trim().slice(0, 4000) });
        return true;
      },
      requestResize: scheduleMeasure,
    }),
  });
  window.addEventListener('load', function() {
    scheduleMeasure();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(scheduleMeasure).observe(document.body);
    }
    post({ type: 'artifact/ready' });
  });
  document.addEventListener('DOMContentLoaded', scheduleMeasure);
})();`;

export type RegisteredArtifactAsset =
  | {
      kind: 'local-file';
      realAbsPath: string;
      expectedDev: number;
      expectedIno: number;
      mimeType: string;
      maxBytes?: number;
    }
  | {
      kind: 'inline-buffer';
      bytes: Buffer;
      mimeType: string;
    }
  | {
      kind: 'remote-lazy';
      mimeType: string;
      maxBytes?: number;
      load: (signal: AbortSignal) => Promise<{ bytes: Buffer; mimeType?: string }>;
    };

interface StoredArtifactView {
  html: string;
  csp: string;
  bytes: number;
  hostScope?: string;
  assets?: ReadonlyMap<string, RegisteredArtifactAsset>;
  abortController: AbortController;
}

const views = new Map<string, StoredArtifactView>();
let totalStoredBytes = 0;

export function createArtifactViewId(): string {
  return randomUUID();
}

export function artifactAssetOriginPrefix(viewId: string): string {
  return `${ARTIFACT_SCHEME}://sandbox/a/${viewId}/`;
}

export function artifactAssetUrl(viewId: string, assetId: string, ext = ''): string {
  const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '';
  return `${ARTIFACT_SCHEME}://sandbox/a/${viewId}/${assetId}${safeExt}`;
}

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`
 * (or ephemeral `ARTIFACT_EXTERNAL_ASSETS_CSP` / per-view scoped CSP when requested),
 * host theme CSS variables, and `DEVICE_SURFACE_GUARD` before any model HTML/SVG
 * via the shared `@tidehand/remote-protocol` sandbox builder.
 */
export function buildSandboxedArtifactDocument(
  rawHtml: string,
  themeCss?: string,
  options?: { allowExternalAssets?: boolean; assetOriginPrefix?: string; allowBlobAssets?: boolean },
): string {
  return buildSharedSandboxedArtifactDocument(rawHtml, {
    themeCss,
    guardScript: DEVICE_SURFACE_GUARD_SCRIPT,
    includeBaseStyle: true,
    allowExternalAssets: options?.allowExternalAssets === true,
    assetOriginPrefix: options?.assetOriginPrefix,
    allowBlobAssets: options?.allowBlobAssets === true,
  });
}

function disposeViewEntry(entry: StoredArtifactView): void {
  totalStoredBytes = Math.max(0, totalStoredBytes - entry.bytes);
  try {
    entry.abortController.abort();
  } catch {
    // Best-effort abort.
  }
}

function evictArtifactsIfNeeded(incomingBytes: number): void {
  while (views.size >= MAX_STORED_ARTIFACTS || totalStoredBytes + incomingBytes > MAX_TOTAL_ARTIFACT_BYTES) {
    const oldestKey = views.keys().next().value;
    if (!oldestKey) break;
    const removed = views.get(oldestKey);
    views.delete(oldestKey);
    if (removed) disposeViewEntry(removed);
  }
}

function normalizeAssetMime(raw: string): string | undefined {
  const mime = raw.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (!mime || BLOCKED_ASSET_MIMES.has(mime)) return undefined;
  return mime;
}

/**
 * Registers bounded model/project HTML/SVG for an isolated sandbox origin
 * (`tidehand-artifact://sandbox/<id>.html`), physically separate from both the main
 * window and `tidehand-mcp-app://`. When `options.assets` is supplied, static local
 * or remote-lazy subresources are served strictly under `/a/<id>/` with per-view CSP.
 */
export function registerArtifactView(
  html: string,
  themeCss?: string,
  options?: {
    allowExternalAssets?: boolean;
    viewId?: string;
    assets?: ReadonlyMap<string, RegisteredArtifactAsset>;
    hostScope?: string;
  },
): { id: string; url: string } {
  if (typeof html !== 'string' || !html.trim()) throw new HostError('ARTIFACT_UNAVAILABLE');
  if (Buffer.byteLength(html, 'utf8') > MAX_ARTIFACT_BYTES) throw new HostError('ARTIFACT_TOO_LARGE');

  const token =
    typeof options?.viewId === 'string' && /^[a-f0-9-]{8,64}$/i.test(options.viewId) ? options.viewId : randomUUID();
  const hasAssets = Boolean(options?.assets && options.assets.size > 0);
  const assetPrefix = hasAssets ? artifactAssetOriginPrefix(token) : undefined;
  const allowExternalAssets = options?.allowExternalAssets === true;

  const documentHtml = buildSandboxedArtifactDocument(html, themeCss, {
    allowExternalAssets,
    assetOriginPrefix: assetPrefix,
  });
  const csp = buildArtifactSandboxCsp({
    allowExternalAssets,
    assetOriginPrefix: assetPrefix,
  });

  let inlineAssetBytes = 0;
  if (options?.assets) {
    for (const asset of options.assets.values()) {
      if (asset.kind === 'inline-buffer') {
        inlineAssetBytes += asset.bytes.byteLength;
      }
    }
  }
  const docBytes = Buffer.byteLength(documentHtml, 'utf8') + inlineAssetBytes;
  const existing = views.get(token);
  if (existing) {
    views.delete(token);
    disposeViewEntry(existing);
  }
  evictArtifactsIfNeeded(docBytes);

  views.set(token, {
    html: documentHtml,
    csp,
    bytes: docBytes,
    ...(options?.hostScope ? { hostScope: options.hostScope } : {}),
    ...(hasAssets ? { assets: options!.assets } : {}),
    abortController: new AbortController(),
  });
  totalStoredBytes += docBytes;
  return { id: token, url: `${ARTIFACT_SCHEME}://sandbox/${token}.html` };
}

/**
 * Explicitly releases a registered sandbox view and aborts any in-flight remote asset loads.
 */
export function releaseArtifactView(id: string): boolean {
  if (typeof id !== 'string' || !id) return false;
  const existing = views.get(id);
  if (!existing) return false;
  views.delete(id);
  disposeViewEntry(existing);
  return true;
}

/**
 * Purges all registered sandbox views and remote asset caches associated with `hostId`.
 */
export function clearArtifactViewsByHost(hostId: string): void {
  if (!hostId) return;
  const prefix = `${hostId}:`;
  for (const [id, entry] of views.entries()) {
    if (entry.hostScope === hostId || entry.hostScope?.startsWith(prefix)) {
      views.delete(id);
      disposeViewEntry(entry);
    }
  }
  clearRemoteArtifactCacheForHost(hostId);
}

type ParsedByteRange = { kind: 'ok'; start: number; end: number } | { kind: 'invalid' };

function parseByteRangeHeader(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (totalSize <= 0) return { kind: 'invalid' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'invalid' };
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return { kind: 'invalid' };
  const dash = spec.indexOf('-');
  if (dash < 0) return { kind: 'invalid' };
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (!startRaw && endRaw) {
    if (!STRICT_DECIMAL_RE.test(endRaw)) return { kind: 'invalid' };
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const len = Math.min(suffix, totalSize);
    return { kind: 'ok', start: totalSize - len, end: totalSize - 1 };
  }
  if (!startRaw || !STRICT_DECIMAL_RE.test(startRaw)) return { kind: 'invalid' };
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { kind: 'invalid' };

  if (!endRaw) {
    const end = Math.min(totalSize - 1, start + MAX_OPEN_RANGE_CHUNK_BYTES - 1);
    return { kind: 'ok', start, end };
  }
  if (!STRICT_DECIMAL_RE.test(endRaw)) return { kind: 'invalid' };
  const parsedEnd = Number(endRaw);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: 'invalid' };
  return { kind: 'ok', start, end: Math.min(totalSize - 1, parsedEnd) };
}

function buildAssetHeaders(mimeType: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': mimeType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Accept-Ranges': 'bytes',
    ...(extra ?? {}),
  };
  if (mimeType.startsWith('image/svg+xml')) {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
  }
  return headers;
}

function serveBufferAsset(bytes: Buffer, mimeType: string, request: Request): Response {
  const total = bytes.byteLength;
  const method = request.method.toUpperCase();
  const rangeHeader = request.headers.get('range');

  if (rangeHeader) {
    const parsed = parseByteRangeHeader(rangeHeader, total);
    if (parsed.kind === 'invalid') {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: buildAssetHeaders('text/plain; charset=utf-8', { 'Content-Range': `bytes */${total}` }),
      });
    }
    const slice = bytes.subarray(parsed.start, parsed.end + 1);
    const headers = buildAssetHeaders(mimeType, {
      'Content-Length': String(slice.byteLength),
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
    });
    return new Response(method === 'HEAD' ? null : new Uint8Array(slice), { status: 206, headers });
  }

  const headers = buildAssetHeaders(mimeType, { 'Content-Length': String(total) });
  return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers });
}

async function serveLocalFileAsset(
  asset: Extract<RegisteredArtifactAsset, { kind: 'local-file' }>,
  mimeType: string,
  request: Request,
): Promise<Response> {
  const maxBytes = asset.maxBytes ?? MAX_ARTIFACT_PROTOCOL_ASSET_BYTES;
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(asset.realAbsPath, flags);
    const st = await fh.stat();
    if (!st.isFile() || st.size < 0 || st.size > maxBytes) {
      await fh.close();
      return new Response('Not Found', { status: 404 });
    }
    if (st.dev !== asset.expectedDev || st.ino !== asset.expectedIno) {
      // TOCTOU protection: file identity changed since registration (e.g. symlink swap).
      await fh.close();
      return new Response('Not Found', { status: 404 });
    }

    const total = st.size;
    const method = request.method.toUpperCase();
    const rangeHeader = request.headers.get('range');
    if (total === 0) {
      await fh.close();
      if (rangeHeader) {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: buildAssetHeaders('text/plain; charset=utf-8', { 'Content-Range': 'bytes */0' }),
        });
      }
      return new Response(null, { status: 200, headers: buildAssetHeaders(mimeType, { 'Content-Length': '0' }) });
    }
    let start = 0;
    let end = total - 1;
    let status = 200;

    if (rangeHeader) {
      const parsed = parseByteRangeHeader(rangeHeader, total);
      if (parsed.kind === 'invalid') {
        await fh.close();
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: buildAssetHeaders('text/plain; charset=utf-8', { 'Content-Range': `bytes */${total}` }),
        });
      }
      start = parsed.start;
      end = parsed.end;
      status = 206;
    }

    const length = end - start + 1;
    const headers = buildAssetHeaders(mimeType, {
      'Content-Length': String(length),
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
    });

    if (method === 'HEAD') {
      await fh.close();
      return new Response(null, { status, headers });
    }

    const fileHandle = fh;
    fh = undefined;
    let position = start;
    let remaining = length;
    let closed = false;
    const closeHandle = async () => {
      if (closed) return;
      closed = true;
      await fileHandle.close().catch(() => {});
    };

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (remaining <= 0) {
          controller.close();
          await closeHandle();
          return;
        }
        const chunkSize = Math.min(64 * 1024, remaining);
        const buf = Buffer.allocUnsafe(chunkSize);
        try {
          const { bytesRead } = await fileHandle.read(buf, 0, chunkSize, position);
          if (bytesRead <= 0) {
            controller.close();
            await closeHandle();
            return;
          }
          position += bytesRead;
          remaining -= bytesRead;
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
          if (remaining <= 0) {
            controller.close();
            await closeHandle();
          }
        } catch (err) {
          await closeHandle();
          controller.error(err);
        }
      },
      async cancel() {
        await closeHandle();
      },
    });

    return new Response(stream, { status, headers });
  } catch {
    if (fh) await fh.close().catch(() => {});
    return new Response('Not Found', { status: 404 });
  }
}

async function handleArtifactAssetRequest(viewId: string, assetId: string, request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }
  const view = views.get(viewId);
  const asset = view?.assets?.get(assetId);
  if (!view || !asset) {
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const mimeType = normalizeAssetMime(asset.mimeType);
  if (!mimeType) {
    return new Response('Forbidden', { status: 403 });
  }

  if (asset.kind === 'inline-buffer') {
    return serveBufferAsset(asset.bytes, mimeType, request);
  }
  if (asset.kind === 'local-file') {
    return serveLocalFileAsset(asset, mimeType, request);
  }
  // Remote lazy E2EE asset load bound to view's abort signal.
  try {
    const loaded = await asset.load(view.abortController.signal);
    if (view.abortController.signal.aborted) {
      return new Response('Gone', { status: 410 });
    }
    const maxBytes = asset.maxBytes ?? MAX_ARTIFACT_PROTOCOL_ASSET_BYTES;
    if (!loaded.bytes || loaded.bytes.byteLength <= 0 || loaded.bytes.byteLength > maxBytes) {
      return new Response('Not Found', { status: 404 });
    }
    const resolvedMime = normalizeAssetMime(loaded.mimeType || mimeType) ?? mimeType;
    return serveBufferAsset(loaded.bytes, resolvedMime, request);
  } catch {
    return new Response('Bad Gateway', { status: 502 });
  }
}

/**
 * Serves registered HTML artifacts and per-view scoped static assets over Electron's
 * isolated custom protocol with authoritative CSP headers.
 */
export function handleArtifactRequest(request: Request): Response | Promise<Response> {
  try {
    const parsed = new URL(request.url);
    if (parsed.hostname !== 'sandbox') {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    const assetMatch = parsed.pathname.match(/^\/a\/([a-f0-9-]+)\/(a[0-9]{1,3})(?:\.[a-z0-9]{1,8})?$/i);
    if (assetMatch?.[1] && assetMatch[2]) {
      return handleArtifactAssetRequest(assetMatch[1], assetMatch[2].toLowerCase(), request);
    }

    const docMatch = parsed.pathname.match(/^\/([a-f0-9-]+)\.html$/i);
    const entry = docMatch?.[1] ? views.get(docMatch[1]) : undefined;
    if (!entry) {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response(entry.html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': entry.csp,
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
}

/**
 * Clears cached views (primarily for tests or session teardown).
 */
export function clearArtifactViews(): void {
  for (const entry of views.values()) {
    try {
      entry.abortController.abort();
    } catch {
      // Ignore abort error.
    }
  }
  views.clear();
  totalStoredBytes = 0;
  clearRemoteArtifactCacheForHost();
}
