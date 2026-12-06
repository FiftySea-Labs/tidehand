/**
 * Shared zero-egress HTML Artifact sandbox CSP, resource-hint stripper, and
 * device-surface lockdown primitives consumed by both Desktop Electron iframes
 * and Mobile WebViews.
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
 * Core script body (to be executed inside an IIFE) that neutralizes network
 * egress, WebRTC, media/hardware device probing, window popups, and nested
 * document backdoors before any model-authored script runs.
 */
export const ARTIFACT_EGRESS_GUARD_BODY = `
  var freezeProp = function(obj, key, val) {
    if (!obj) return;
    try {
      Object.defineProperty(obj, key, { value: val, writable: false, configurable: false });
    } catch (_) {}
  };
  var blockFetch = function() { return Promise.reject(new Error('SANDBOX_EGRESS_BLOCKED')); };
  var blockCtor = function() { throw new Error('SANDBOX_EGRESS_BLOCKED'); };
  freezeProp(window, 'fetch', blockFetch);
  freezeProp(window, 'XMLHttpRequest', blockCtor);
  freezeProp(window, 'WebSocket', blockCtor);
  freezeProp(window, 'EventSource', blockCtor);
  freezeProp(window, 'open', function() { return null; });
  ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate'].forEach(function(k){
    freezeProp(window, k, undefined);
  });
  if (typeof navigator !== 'undefined') {
    ['mediaDevices','getUserMedia','webkitGetUserMedia','mozGetUserMedia','sendBeacon','bluetooth','usb','hid','serial','geolocation'].forEach(function(k){
      freezeProp(navigator, k, undefined);
    });
  }
  if (typeof HTMLIFrameElement !== 'undefined') {
    freezeProp(HTMLIFrameElement.prototype, 'contentWindow', undefined);
    freezeProp(HTMLIFrameElement.prototype, 'contentDocument', undefined);
  }
  if (typeof HTMLObjectElement !== 'undefined') {
    freezeProp(HTMLObjectElement.prototype, 'contentDocument', undefined);
    freezeProp(HTMLObjectElement.prototype, 'contentWindow', undefined);
  }
  if (typeof HTMLEmbedElement !== 'undefined') {
    freezeProp(HTMLEmbedElement.prototype, 'getSVGDocument', undefined);
  }
`;

export const ARTIFACT_DEVICE_SURFACE_GUARD_SCRIPT = `(function(){\n  'use strict';${ARTIFACT_EGRESS_GUARD_BODY}})();`;

function sanitizeArtifactThemeCss(rawCss?: string): string {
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

export interface SandboxedArtifactDocumentOptions {
  /** Optional sanitized CSS variable block appended to the base artifact style tag. */
  themeCss?: string;
  /** Optional full guard script replacing the default `ARTIFACT_DEVICE_SURFACE_GUARD_SCRIPT`. */
  guardScript?: string;
  /** Whether to inject the base `<style id="tidehand-artifact-theme">` reset (defaults to true). */
  includeBaseStyle?: boolean;
}

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`,
 * DNS-prefetch/referrer lockdown, optional host theme CSS, and the egress/device
 * guard `<script>` BEFORE any untrusted HTML/SVG content.
 *
 * Security invariant: never relies on regex-locating `<head>` (which can be
 * spoofed inside HTML comments like `<!-- <head></head> -->` or bypassed by
 * prepending `<script>...</script><head>`).
 */
export function buildSandboxedArtifactDocument(rawHtml: string, options?: SandboxedArtifactDocumentOptions): string {
  const safeTheme = sanitizeArtifactThemeCss(options?.themeCss);
  const trimmed = stripResourceHints(rawHtml.trim());
  const strippedDoctype = trimmed.replace(/^<!doctype\s+html[^>]*>/i, '').trim();
  const bodyContent = isStandaloneSvg(strippedDoctype)
    ? `<div style="display:grid;place-items:center;min-height:100%;padding:16px;box-sizing:border-box;">${strippedDoctype}</div>`
    : strippedDoctype;
  const guardScript = options?.guardScript ?? ARTIFACT_DEVICE_SURFACE_GUARD_SCRIPT;
  const includeBaseStyle = options?.includeBaseStyle !== false;

  const lines = [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
  ];
  if (includeBaseStyle) {
    lines.push(
      `<style id="tidehand-artifact-theme">*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:0;}svg{max-width:100%;height:auto;}${safeTheme}</style>`,
    );
  }
  lines.push(`<script>${guardScript}</script>`, bodyContent);
  return lines.join('\n');
}
