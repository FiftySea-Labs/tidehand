import { randomUUID } from 'node:crypto';
import { HostError } from '../../shared/host';

export const ARTIFACT_SCHEME = 'tidehand-artifact';
export const MAX_ARTIFACT_BYTES = 512_000;
const MAX_STORED_ARTIFACTS = 64;

/**
 * Strict zero-egress CSP for untrusted model-generated HTML/SVG previews.
 * Blocks all network requests (including external images, fetch, XHR, workers, frames, and WebRTC)
 * so prompt-injected markup can never exfiltrate conversation data.
 */
export const ARTIFACT_SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' data:",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join('; ');

/**
 * Neutralizes WebRTC, media device probing, and nested document backdoors before any
 * model-authored script executes.
 */
export const DEVICE_SURFACE_GUARD_SCRIPT = `(function(){
  'use strict';
  var freezeProp = function(obj, key) {
    if (!obj) return;
    try {
      Object.defineProperty(obj, key, { value: undefined, writable: false, configurable: false });
    } catch (_) {}
  };
  ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate'].forEach(function(k){
    freezeProp(window, k);
  });
  if (typeof navigator !== 'undefined') {
    ['mediaDevices','getUserMedia','webkitGetUserMedia','mozGetUserMedia','sendBeacon','bluetooth','usb','hid','serial','geolocation'].forEach(function(k){
      freezeProp(navigator, k);
    });
  }
  if (typeof HTMLIFrameElement !== 'undefined') {
    freezeProp(HTMLIFrameElement.prototype, 'contentWindow');
    freezeProp(HTMLIFrameElement.prototype, 'contentDocument');
  }
  if (typeof HTMLObjectElement !== 'undefined') {
    freezeProp(HTMLObjectElement.prototype, 'contentDocument');
    freezeProp(HTMLObjectElement.prototype, 'contentWindow');
  }
  if (typeof HTMLEmbedElement !== 'undefined') {
    freezeProp(HTMLEmbedElement.prototype, 'getSVGDocument');
  }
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

const views = new Map<string, string>();

function sanitizeThemeCss(rawCss?: string): string {
  if (!rawCss || typeof rawCss !== 'string') return '';
  if (rawCss.length > 16_000) return '';
  // Prevent closing the <style> tag or injecting @import external URLs.
  if (/<\/style|@import|url\s*\(\s*['"]?\s*https?:/i.test(rawCss)) return '';
  return rawCss;
}

function isStandaloneSvg(trimmed: string): boolean {
  return /^<svg[\s>]/i.test(trimmed) && !/<html[\s>]|<!doctype/i.test(trimmed);
}

/**
 * Strips resource-hint `<link>` tags (`dns-prefetch`, `preconnect`, `prefetch`,
 * `prerender`, `preload`, `modulepreload`) so sandboxed HTML previews never leak
 * DNS or preconnect probes before explicit user interaction.
 */
export function stripResourceHints(html: string): string {
  return html.replace(
    /<link\b[^>]*\brel\s*=\s*(?:"[^"]*\b(?:dns-prefetch|preconnect|prefetch|prerender|preload|modulepreload)\b[^"]*"|'[^']*\b(?:dns-prefetch|preconnect|prefetch|prerender|preload|modulepreload)\b[^']*'|\b(?:dns-prefetch|preconnect|prefetch|prerender|preload|modulepreload)\b)[^>]*\/?>/gi,
    '',
  );
}

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`,
 * host theme CSS variables, and `DEVICE_SURFACE_GUARD` before any model HTML/SVG.
 * Never relies on regex-locating `<head>` (which can be spoofed inside comments).
 */
export function buildSandboxedArtifactDocument(rawHtml: string, themeCss?: string): string {
  const safeTheme = sanitizeThemeCss(themeCss);
  const trimmed = stripResourceHints(rawHtml.trim());
  const strippedDoctype = trimmed.replace(/^<!doctype\s+html[^>]*>/i, '').trim();
  const bodyContent = isStandaloneSvg(strippedDoctype)
    ? `<div style="display:grid;place-items:center;min-height:100%;padding:16px;box-sizing:border-box;">${strippedDoctype}</div>`
    : strippedDoctype;

  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<style id="tidehand-artifact-theme">*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:0;}svg{max-width:100%;height:auto;}${safeTheme}</style>`,
    `<script>${DEVICE_SURFACE_GUARD_SCRIPT}</script>`,
    bodyContent,
  ].join('\n');
}

/**
 * Registers bounded model HTML/SVG for an isolated sandbox origin (`tidehand-artifact://sandbox/<id>.html`),
 * physically separate from both the main window and `tidehand-mcp-app://`.
 */
export function registerArtifactView(html: string, themeCss?: string): { id: string; url: string } {
  if (typeof html !== 'string' || !html.trim()) throw new HostError('ARTIFACT_UNAVAILABLE');
  if (Buffer.byteLength(html, 'utf8') > MAX_ARTIFACT_BYTES) throw new HostError('ARTIFACT_TOO_LARGE');
  const documentHtml = buildSandboxedArtifactDocument(html, themeCss);
  const token = randomUUID();
  if (views.size >= MAX_STORED_ARTIFACTS) {
    const oldest = views.keys().next().value;
    if (oldest) views.delete(oldest);
  }
  views.set(token, documentHtml);
  return { id: token, url: `${ARTIFACT_SCHEME}://sandbox/${token}.html` };
}

/**
 * Serves registered HTML artifacts over Electron's isolated custom protocol with zero-egress CSP headers.
 */
export function handleArtifactRequest(request: Request): Response {
  try {
    const parsed = new URL(request.url);
    const match = parsed.pathname.match(/^\/([a-f0-9-]+)\.html$/i);
    const html = parsed.hostname === 'sandbox' && match ? views.get(match[1]!) : undefined;
    if (!html) {
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': ARTIFACT_SANDBOX_CSP,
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
}
