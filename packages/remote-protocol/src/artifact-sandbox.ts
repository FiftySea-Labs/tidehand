/**
 * Shared zero-egress HTML Artifact sandbox CSP and device-surface lockdown
 * primitives consumed by both Desktop Electron iframes and Mobile WebViews.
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

/**
 * Wraps an untrusted HTML Artifact in a zero-egress offline document enforcing
 * `ARTIFACT_SANDBOX_CSP` and `ARTIFACT_DEVICE_SURFACE_GUARD_SCRIPT`.
 */
export function buildSandboxedArtifactDocument(rawHtml: string, extraScriptBody?: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}">`;
  const scriptBody = extraScriptBody
    ? `(function(){\n  'use strict';${ARTIFACT_EGRESS_GUARD_BODY}\n${extraScriptBody}\n})();`
    : ARTIFACT_DEVICE_SURFACE_GUARD_SCRIPT;
  const headInjection = `${metaTag}\n<script>${scriptBody}</script>`;
  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head[^>]*>/i, (m) => `${m}\n${headInjection}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headInjection}</head><body>${rawHtml}</body></html>`;
}
