import { randomUUID } from 'node:crypto';
import {
  ARTIFACT_EGRESS_GUARD_BODY,
  ARTIFACT_EXTERNAL_ASSETS_CSP,
  ARTIFACT_SANDBOX_CSP,
  buildSandboxedArtifactDocument as buildSharedSandboxedArtifactDocument,
  stripResourceHints,
} from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';

export { ARTIFACT_EXTERNAL_ASSETS_CSP, ARTIFACT_SANDBOX_CSP, stripResourceHints };
export const ARTIFACT_SCHEME = 'tidehand-artifact';
export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_STORED_ARTIFACTS = 32;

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

interface StoredArtifactView {
  html: string;
  csp: string;
  bytes: number;
}

const views = new Map<string, StoredArtifactView>();
let totalStoredBytes = 0;

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`
 * (or ephemeral `ARTIFACT_EXTERNAL_ASSETS_CSP` when opted in), host theme CSS
 * variables, and `DEVICE_SURFACE_GUARD` before any model HTML/SVG via the shared
 * `@tidehand/remote-protocol` sandbox builder.
 */
export function buildSandboxedArtifactDocument(
  rawHtml: string,
  themeCss?: string,
  options?: { allowExternalAssets?: boolean },
): string {
  return buildSharedSandboxedArtifactDocument(rawHtml, {
    themeCss,
    guardScript: DEVICE_SURFACE_GUARD_SCRIPT,
    includeBaseStyle: true,
    allowExternalAssets: options?.allowExternalAssets === true,
  });
}

function evictArtifactsIfNeeded(incomingBytes: number): void {
  while (views.size >= MAX_STORED_ARTIFACTS || totalStoredBytes + incomingBytes > MAX_TOTAL_ARTIFACT_BYTES) {
    const oldestKey = views.keys().next().value;
    if (!oldestKey) break;
    const removed = views.get(oldestKey);
    views.delete(oldestKey);
    if (removed) totalStoredBytes = Math.max(0, totalStoredBytes - removed.bytes);
  }
}

/**
 * Registers bounded model HTML/SVG for an isolated sandbox origin (`tidehand-artifact://sandbox/<id>.html`),
 * physically separate from both the main window and `tidehand-mcp-app://`.
 */
export function registerArtifactView(
  html: string,
  themeCss?: string,
  options?: { allowExternalAssets?: boolean },
): { id: string; url: string } {
  if (typeof html !== 'string' || !html.trim()) throw new HostError('ARTIFACT_UNAVAILABLE');
  if (Buffer.byteLength(html, 'utf8') > MAX_ARTIFACT_BYTES) throw new HostError('ARTIFACT_TOO_LARGE');
  const allowExternalAssets = options?.allowExternalAssets === true;
  const documentHtml = buildSandboxedArtifactDocument(html, themeCss, { allowExternalAssets });
  const csp = allowExternalAssets ? ARTIFACT_EXTERNAL_ASSETS_CSP : ARTIFACT_SANDBOX_CSP;
  const docBytes = Buffer.byteLength(documentHtml, 'utf8');
  evictArtifactsIfNeeded(docBytes);
  const token = randomUUID();
  views.set(token, { html: documentHtml, csp, bytes: docBytes });
  totalStoredBytes += docBytes;
  return { id: token, url: `${ARTIFACT_SCHEME}://sandbox/${token}.html` };
}

/**
 * Serves registered HTML artifacts over Electron's isolated custom protocol with authoritative CSP headers.
 */
export function handleArtifactRequest(request: Request): Response {
  try {
    const parsed = new URL(request.url);
    const match = parsed.pathname.match(/^\/([a-f0-9-]+)\.html$/i);
    const entry = parsed.hostname === 'sandbox' && match ? views.get(match[1]!) : undefined;
    if (!entry) {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response(entry.html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': entry.csp,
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
  views.clear();
  totalStoredBytes = 0;
}
