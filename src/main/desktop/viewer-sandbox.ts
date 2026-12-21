import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { HostError } from '../../shared/host';
import type { ViewerCspProfile } from '../../shared/plugins';

export const VIEWER_SCHEME = 'tidehand-viewer';

export const VIEWER_STRICT_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export const VIEWER_WASM_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
};

const MAX_PLUGIN_ASSET_BYTES = 16 * 1024 * 1024;
const MAX_ACTIVE_FILE_TOKENS = 64;
const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000;

interface RegisteredViewerRoot {
  pluginId: string;
  realInstallDir: string;
  csp: string;
}

interface ViewerFileTokenEntry {
  token: string;
  pluginId: string;
  realFilePath: string;
  fileName: string;
  mimeType: string;
  maxBytes: number;
  expiresAtMs: number;
}

const viewerRoots = new Map<string, RegisteredViewerRoot>();
const fileTokens = new Map<string, ViewerFileTokenEntry>();

function isSafePluginHost(pluginId: string): boolean {
  return /^[a-z0-9][a-z0-9.-]{1,80}$/i.test(pluginId) && !pluginId.includes('..');
}

function isWithinDir(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`));
}

export function resolveViewerCsp(profile: ViewerCspProfile): string {
  return profile === 'offline_wasm' ? VIEWER_WASM_CSP : VIEWER_STRICT_CSP;
}

export function registerViewerPluginRoot(
  pluginId: string,
  installDir: string,
  cspProfile: ViewerCspProfile = 'offline_strict',
): void {
  const normalizedId = pluginId.trim().toLowerCase();
  if (!isSafePluginHost(normalizedId)) {
    throw new HostError('INVALID_FIELD', { field: 'pluginId', reason: 'Invalid viewer plugin ID.' });
  }
  const realInstallDir = realpathSync(installDir);
  viewerRoots.set(normalizedId, {
    pluginId: normalizedId,
    realInstallDir,
    csp: resolveViewerCsp(cspProfile),
  });
}

export function unregisterViewerPluginRoot(pluginId: string): void {
  const normalizedId = pluginId.trim().toLowerCase();
  viewerRoots.delete(normalizedId);
  for (const [token, entry] of fileTokens.entries()) {
    if (entry.pluginId === normalizedId) {
      fileTokens.delete(token);
    }
  }
}

function pruneExpiredTokens(nowMs: number): void {
  for (const [token, entry] of fileTokens.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      fileTokens.delete(token);
    }
  }
  while (fileTokens.size >= MAX_ACTIVE_FILE_TOKENS) {
    const oldest = fileTokens.keys().next().value;
    if (!oldest) break;
    fileTokens.delete(oldest);
  }
}

/**
 * Registers a bounded, single-file, TTL-scoped read-only URL (`tidehand-viewer://<pluginId>/__file/<token>`)
 * so the isolated viewer iframe can fetch ONLY the active file opened by the user without filesystem access.
 */
export function registerViewerFileToken(params: {
  pluginId: string;
  absPath: string;
  fileName: string;
  mimeType?: string;
  maxBytes?: number;
  ttlMs?: number;
  nowMs?: number;
}): { token: string; entryUrl: string; fileUrl: string } {
  const normalizedId = params.pluginId.trim().toLowerCase();
  const root = viewerRoots.get(normalizedId);
  if (!root) {
    throw new HostError('PLUGIN_NOT_INSTALLED', { pluginId: normalizedId });
  }
  const realFilePath = realpathSync(params.absPath);
  const st = statSync(realFilePath);
  if (!st.isFile()) {
    throw new HostError('FILE_NOT_FOUND', { path: params.fileName });
  }
  const maxBytes = params.maxBytes ?? 50 * 1024 * 1024;
  if (st.size > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { bytes: st.size, maxBytes });
  }
  const nowMs = params.nowMs ?? Date.now();
  pruneExpiredTokens(nowMs);
  const token = randomUUID();
  fileTokens.set(token, {
    token,
    pluginId: normalizedId,
    realFilePath,
    fileName: params.fileName,
    mimeType: params.mimeType || 'application/octet-stream',
    maxBytes,
    expiresAtMs: nowMs + (params.ttlMs ?? DEFAULT_TOKEN_TTL_MS),
  });
  return {
    token,
    entryUrl: `${VIEWER_SCHEME}://${normalizedId}/index.html`,
    fileUrl: `${VIEWER_SCHEME}://${normalizedId}/__file/${token}`,
  };
}

/**
 * Serves isolated Viewer Plugin static assets and single-file read-only tokens over
 * `tidehand-viewer://<pluginId>/...` with strict zero-egress CSP headers.
 */
export function handleViewerRequest(request: Request, nowMs = Date.now()): Response {
  try {
    const parsed = new URL(request.url);
    if (parsed.protocol !== `${VIEWER_SCHEME}:`) {
      return new Response('Bad Request', { status: 400 });
    }
    const pluginId = parsed.hostname.toLowerCase();
    const root = viewerRoots.get(pluginId);
    if (!root) {
      return new Response('Plugin Not Registered', { status: 404 });
    }

    // 1. Single-file read-only token route: `tidehand-viewer://<pluginId>/__file/<token>`
    const fileMatch = parsed.pathname.match(/^\/__file\/([a-f0-9-]+)$/i);
    if (fileMatch) {
      const token = fileMatch[1]!;
      const entry = fileTokens.get(token);
      if (!entry || entry.pluginId !== pluginId || entry.expiresAtMs <= nowMs) {
        if (entry && entry.expiresAtMs <= nowMs) fileTokens.delete(token);
        return new Response('File Token Expired', { status: 404 });
      }
      if (!existsSync(entry.realFilePath)) {
        return new Response('Not Found', { status: 404 });
      }
      const st = statSync(entry.realFilePath);
      if (!st.isFile() || st.size > entry.maxBytes) {
        return new Response('File Unavailable', { status: 413 });
      }
      const body = readFileSync(entry.realFilePath);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': entry.mimeType,
          'Content-Length': String(body.byteLength),
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        },
      });
    }

    // 2. Plugin static asset route confined strictly inside `root.realInstallDir`
    if (/%5c|\\/i.test(parsed.pathname)) {
      return new Response('Forbidden', { status: 403 });
    }
    const relPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (
      !relPath ||
      relPath.includes('\0') ||
      relPath.includes('\\') ||
      relPath.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      return new Response('Forbidden', { status: 403 });
    }
    if (relPath === 'receipt.json') {
      return new Response('Forbidden', { status: 403 });
    }
    const candidate = resolve(root.realInstallDir, relPath);
    if (!isWithinDir(root.realInstallDir, candidate) || !existsSync(candidate)) {
      return new Response('Not Found', { status: 404 });
    }
    const realCandidate = realpathSync(candidate);
    if (!isWithinDir(root.realInstallDir, realCandidate)) {
      return new Response('Forbidden', { status: 403 });
    }
    const st = statSync(realCandidate);
    if (!st.isFile() || st.size > MAX_PLUGIN_ASSET_BYTES) {
      return new Response('Forbidden', { status: 403 });
    }
    const ext = extname(realCandidate).toLowerCase();
    const mime = ASSET_MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const data = readFileSync(realCandidate);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Security-Policy': root.csp,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
}

export function clearViewerSandboxState(): void {
  viewerRoots.clear();
  fileTokens.clear();
}
