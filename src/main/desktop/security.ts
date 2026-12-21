import { fileURLToPath } from 'node:url';
import type { OnHeadersReceivedListenerDetails, Session } from 'electron';

export interface RendererTrustContext {
  devServerUrl?: string;
  rendererFile: string;
}

export interface RendererPermissionCheckDetails {
  mediaType?: string;
}

export interface RendererPermissionRequestDetails {
  requestingUrl: string;
  isMainFrame: boolean;
  mediaTypes?: readonly string[];
}

export interface MainWindowCspContext {
  isDev: boolean;
  devServerOrigin: string | null;
}

const CSP_HEADER = 'Content-Security-Policy';
const installedSessions = new WeakSet<Session>();

/** Parses a URL string into its normalized origin, returning null on invalid input. */
export function parseUrlOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies whether a URL or origin belongs strictly to the trusted TideHand renderer
 * (exact dev-server origin or exact packaged index.html file path).
 */
export function isTrustedRendererUrl(rawUrl: string, ctx: RendererTrustContext): boolean {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (ctx.devServerUrl) {
      const expected = new URL(ctx.devServerUrl);
      if (url.origin !== expected.origin) return false;
      // Permission check handlers pass origin-only strings (`http://localhost:5173`), while
      // request handlers and main-frame responses pass full document paths.
      return url.pathname === '/' || url.pathname === expected.pathname || url.pathname === '/index.html';
    }
    if (url.protocol !== 'file:') return false;
    // Origin checks for `file://` documents pass `file://` without a file path.
    if (!url.pathname || url.pathname === '/') return true;
    return fileURLToPath(url) === ctx.rendererFile;
  } catch {
    return false;
  }
}

/** Default-deny synchronous permission check handler for the main desktop session. */
export function canCheckRendererPermission(
  permission: string,
  requestingOrigin: string,
  details: RendererPermissionCheckDetails,
  ctx: RendererTrustContext,
): boolean {
  if (!isTrustedRendererUrl(requestingOrigin, ctx)) return false;
  if (permission === 'clipboard-sanitized-write') return true;
  return permission === 'media' && details.mediaType === 'audio';
}

/** Default-deny asynchronous permission request handler for the main desktop session. */
export function canRequestRendererPermission(
  permission: string,
  request: RendererPermissionRequestDetails,
  ctx: RendererTrustContext,
): boolean {
  if (!request.isMainFrame || !isTrustedRendererUrl(request.requestingUrl, ctx)) return false;
  if (permission === 'clipboard-sanitized-write') return true;
  const mediaTypes = request.mediaTypes ?? [];
  return permission === 'media' && mediaTypes.length > 0 && mediaTypes.every((type) => type === 'audio');
}

/**
 * Builds the authoritative HTTP Content-Security-Policy header enforced on top-level
 * TideHand renderer documents. Prod strictly forbids inline/eval scripts; dev permits
 * Vite HMR inline scripts and websocket connections.
 */
export function buildMainWindowCsp(ctx: MainWindowCspContext): string {
  const scriptSrc = ctx.isDev ? ["'self'", "'unsafe-inline'"] : ["'self'"];
  const connectSrc = ["'self'", 'blob:', 'tidehand-preview:', 'ws://127.0.0.1:*', 'ws://localhost:*'];
  if (ctx.isDev && ctx.devServerOrigin) {
    connectSrc.push(ctx.devServerOrigin);
  }

  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': scriptSrc,
    'worker-src': ["'self'", 'blob:'],
    'style-src': ["'self'", "'unsafe-inline'"],
    'font-src': ["'self'", 'data:'],
    'img-src': ["'self'", 'data:', 'blob:', 'https:', 'tidehand-preview:'],
    'media-src': ["'self'", 'blob:', 'tidehand-preview:'],
    'connect-src': connectSrc,
    'frame-src': ['tidehand-mcp-app:', 'tidehand-artifact:', 'tidehand-preview:', 'tidehand-viewer:'],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  };

  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ');
}

/**
 * Installs default-deny Web permission handlers and authoritative HTTP CSP header
 * injection on the provided Electron session (idempotent per session instance).
 */
export function installMainWindowSecurity(session: Session, ctx: RendererTrustContext): void {
  if (installedSessions.has(session)) return;
  installedSessions.add(session);

  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
    canCheckRendererPermission(permission, requestingOrigin, details, ctx),
  );

  session.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const allowed = canRequestRendererPermission(
      permission,
      {
        requestingUrl: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        mediaTypes: 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined,
      },
      ctx,
    );
    callback(allowed);
  });

  const devServerOrigin = parseUrlOrigin(ctx.devServerUrl);
  const policy = buildMainWindowCsp({ isDev: Boolean(ctx.devServerUrl), devServerOrigin });

  session.webRequest.onHeadersReceived((details: OnHeadersReceivedListenerDetails, callback) => {
    if (details.resourceType !== 'mainFrame') {
      callback({});
      return;
    }
    const url = details.url ?? '';
    const isAppDocument = ctx.devServerUrl
      ? devServerOrigin !== null && parseUrlOrigin(url) === devServerOrigin
      : isTrustedRendererUrl(url, ctx);
    if (!isAppDocument) {
      callback({});
      return;
    }

    const responseHeaders: Record<string, string | string[]> = {
      ...(details.responseHeaders ?? {}),
    };
    for (const key of Object.keys(responseHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'content-security-policy' || lower === 'content-security-policy-report-only') {
        delete responseHeaders[key];
      }
    }
    responseHeaders[CSP_HEADER] = [policy];
    callback({ responseHeaders });
  });
}
