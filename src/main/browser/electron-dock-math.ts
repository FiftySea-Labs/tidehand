import type { BrowserDockBounds } from '../../shared/browser';

const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 5;

/**
 * Converts renderer DOM CSS bounds (`getBoundingClientRect()`) to native Electron
 * `WebContentsView` DIP bounds by multiplying by `mainWindow.webContents.getZoomFactor()`.
 */
export function scaleDomBoundsForWebContentsView(bounds: BrowserDockBounds, rawZoomFactor: number): BrowserDockBounds {
  const zoom =
    Number.isFinite(rawZoomFactor) && rawZoomFactor > 0
      ? Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, rawZoomFactor))
      : 1;
  const x = Number.isFinite(bounds.x) ? Math.max(0, Math.round(bounds.x * zoom)) : 0;
  const y = Number.isFinite(bounds.y) ? Math.max(0, Math.round(bounds.y * zoom)) : 0;
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? Math.max(1, Math.round(bounds.width * zoom)) : 0;
  const height =
    Number.isFinite(bounds.height) && bounds.height > 0 ? Math.max(1, Math.round(bounds.height * zoom)) : 0;
  return { x, y, width, height };
}

/**
 * Parses and sanitizes raw IPC dock bounds input. Returns undefined when invalid.
 */
export function parseDockBoundsInput(raw: unknown): BrowserDockBounds | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? obj.x : undefined;
  const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? obj.y : undefined;
  const width = typeof obj.width === 'number' && Number.isFinite(obj.width) ? obj.width : undefined;
  const height = typeof obj.height === 'number' && Number.isFinite(obj.height) ? obj.height : undefined;
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: Math.max(0, width),
    height: Math.max(0, height),
  };
}

const LOOPBACK_PREFIX_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i;

/**
 * Normalizes a user-typed dock URL bar string by defaulting local hosts to `http://`
 * and remote hosts to `https://` when no scheme is provided.
 */
export function normalizeDockNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed) || /^about:/i.test(trimmed)) return trimmed;
  if (LOOPBACK_PREFIX_RE.test(trimmed)) return `http://${trimmed}`;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}
