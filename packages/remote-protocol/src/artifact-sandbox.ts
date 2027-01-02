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
 * Ephemeral opt-in CSP used only when a user explicitly enables external static
 * assets (e.g. CDN CSS/JS/fonts/images) for the currently viewed HTML file.
 * Strictly permits HTTPS static subresources while keeping network APIs
 * (`connect-src 'none'`), workers, nested frames, plugins, form submissions,
 * base-uri overrides, and WebRTC fully blocked.
 */
export const ARTIFACT_EXTERNAL_ASSETS_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https:",
  "style-src 'unsafe-inline' data: https:",
  'img-src data: https:',
  'font-src data: https:',
  'media-src data: https:',
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join('; ');

export type HtmlAssetSkipReason = 'missing' | 'too_large' | 'budget_exceeded' | 'unsupported_type' | 'blocked_path';

export interface SkippedHtmlAssetInfo {
  href: string;
  reason: HtmlAssetSkipReason;
  bytes?: number;
}

export type DeferredHtmlAssetKind = 'image' | 'style' | 'script' | 'font' | 'media';

export interface DeferredHtmlAssetDescriptor {
  id: string;
  relPath: string;
  kind: DeferredHtmlAssetKind;
  mimeType: string;
  bytes: number;
  sha256: string;
}

const VALID_ASSET_ORIGIN_PREFIX_RE = /^tidehand-artifact:\/\/sandbox\/a\/[a-f0-9-]+\/$/i;

/**
 * Builds the authoritative CSP header/meta value for an isolated HTML sandbox view.
 * When `assetOriginPrefix` is supplied (strictly validated per-view path prefix),
 * static subresources may load ONLY from that view's own `/a/<viewId>/` namespace
 * while `connect-src 'none'`, `worker-src 'none'`, `frame-src 'none'`, and `webrtc 'block'`
 * remain unconditionally enforced.
 */
export function buildArtifactSandboxCsp(options?: {
  allowExternalAssets?: boolean;
  assetOriginPrefix?: string;
  allowBlobAssets?: boolean;
}): string {
  const allowExternal = options?.allowExternalAssets === true;
  const prefix =
    typeof options?.assetOriginPrefix === 'string' && VALID_ASSET_ORIGIN_PREFIX_RE.test(options.assetOriginPrefix)
      ? options.assetOriginPrefix
      : undefined;
  const allowBlob = options?.allowBlobAssets === true;

  if (!prefix && !allowBlob) {
    return allowExternal ? ARTIFACT_EXTERNAL_ASSETS_CSP : ARTIFACT_SANDBOX_CSP;
  }

  const ext = allowExternal ? ' https:' : '';
  const local = prefix ? ` ${prefix}` : '';
  const blob = allowBlob ? ' blob:' : '';

  return [
    "default-src 'none'",
    `script-src 'unsafe-inline'${local}${ext}`,
    `style-src 'unsafe-inline' data:${local}${ext}`,
    `img-src data:${blob}${local}${ext}`,
    `font-src data:${blob}${local}${ext}`,
    `media-src data:${blob}${local}${ext}`,
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
  ].join('; ');
}

/**
 * Tiny frozen bridge injected into Mobile SandboxedWebViews when Layer 2B deferred
 * E2EE asset hydration is active. Reassembles chunked base64 payloads into local
 * Blob URLs (revoked on pagehide/unload) or inline stylesheets/scripts without
 * relaxing `allowFileAccess={false}` or `connect-src 'none'`.
 */
export const ARTIFACT_DEFERRED_HYDRATION_SCRIPT = `(function(){
  'use strict';
  var chunks = Object.create(null);
  var blobUrls = [];
  var decodeBase64Bytes = function(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  };
  var notifyResize = function() {
    try {
      if (window.tidehandArtifact && typeof window.tidehandArtifact.requestResize === 'function') {
        window.tidehandArtifact.requestResize();
      } else if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
        var b = document.body;
        if (b) {
          var h = Math.ceil(Math.max(b.scrollHeight, b.offsetHeight));
          if (h > 0) window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'artifact/resize', height: h }));
        }
      }
    } catch (_) {}
  };
  var applyAsset = function(id, bytes, mime, kind) {
    if (kind === 'style') {
      var cssText = new TextDecoder('utf-8').decode(bytes);
      var styleEl = document.createElement('style');
      styleEl.setAttribute('data-th-hydrated', id);
      styleEl.textContent = cssText;
      var placeholderLink = document.querySelector('link[data-th-deferred="' + id + '"]');
      if (placeholderLink && placeholderLink.parentNode) {
        placeholderLink.parentNode.replaceChild(styleEl, placeholderLink);
      } else {
        (document.head || document.documentElement).appendChild(styleEl);
      }
      notifyResize();
      return;
    }
    if (kind === 'script') {
      var jsText = new TextDecoder('utf-8').decode(bytes);
      var scriptEl = document.createElement('script');
      scriptEl.setAttribute('data-th-hydrated', id);
      var placeholderScript = document.querySelector('script[data-th-deferred="' + id + '"]');
      if (placeholderScript && placeholderScript.getAttribute('data-th-deferred-type') === 'module') {
        scriptEl.type = 'module';
      }
      scriptEl.textContent = jsText;
      if (placeholderScript && placeholderScript.parentNode) {
        placeholderScript.parentNode.replaceChild(scriptEl, placeholderScript);
      } else {
        (document.body || document.documentElement).appendChild(scriptEl);
      }
      notifyResize();
      return;
    }
    var blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    blobUrls.push(url);
    var posterEls = document.querySelectorAll('[data-th-deferred-poster="' + id + '"]');
    for (var p = 0; p < posterEls.length; p += 1) {
      posterEls[p].setAttribute('poster', url);
      posterEls[p].removeAttribute('data-th-deferred-poster');
    }
    var els = document.querySelectorAll('[data-th-deferred="' + id + '"]');
    for (var i = 0; i < els.length; i += 1) {
      var el = els[i];
      var tag = el.tagName ? el.tagName.toUpperCase() : '';
      if (tag === 'VIDEO' && el.getAttribute('data-th-deferred-attr') === 'poster') {
        el.setAttribute('poster', url);
      } else {
        el.setAttribute('src', url);
        if (tag === 'IMG') {
          el.addEventListener('load', notifyResize, { once: true });
        } else if (tag === 'SOURCE' && el.parentElement) {
          var pTag = el.parentElement.tagName ? el.parentElement.tagName.toUpperCase() : '';
          if ((pTag === 'VIDEO' || pTag === 'AUDIO') && typeof el.parentElement.load === 'function') {
            try { el.parentElement.load(); } catch (_) {}
          }
        }
      }
      el.removeAttribute('data-th-deferred');
    }
    var cssEls = document.querySelectorAll('[data-th-deferred-bg="' + id + '"]');
    for (var j = 0; j < cssEls.length; j += 1) {
      cssEls[j].style.setProperty('--th-asset-' + id, 'url("' + url + '")');
    }
    if (document.documentElement) {
      document.documentElement.style.setProperty('--th-asset-' + id, 'url("' + url + '")');
    }
    notifyResize();
  };
  Object.defineProperty(window, '__thHydrateChunk', {
    configurable: false,
    writable: false,
    value: function(id, seq, total, b64Chunk, mime, kind) {
      try {
        if (typeof id !== 'string' || !/^a[0-9]{1,3}$/.test(id)) return false;
        if (typeof seq !== 'number' || typeof total !== 'number' || total < 1 || total > 64 || seq < 0 || seq >= total) return false;
        var entry = chunks[id];
        if (!entry || entry.total !== total) {
          entry = { total: total, parts: new Array(total), received: 0, mime: mime, kind: kind };
          chunks[id] = entry;
        }
        if (entry.parts[seq] === undefined) {
          entry.parts[seq] = typeof b64Chunk === 'string' ? b64Chunk : '';
          entry.received += 1;
        }
        if (entry.received === entry.total) {
          var fullB64 = entry.parts.join('');
          delete chunks[id];
          var bytes = decodeBase64Bytes(fullB64);
          applyAsset(id, bytes, entry.mime, entry.kind);
        }
        return true;
      } catch (_) {
        return false;
      }
    },
  });
  var cleanup = function() {
    for (var i = 0; i < blobUrls.length; i += 1) {
      try { URL.revokeObjectURL(blobUrls[i]); } catch (_) {}
    }
    blobUrls.length = 0;
  };
  window.addEventListener('pagehide', cleanup);
  window.addEventListener('unload', cleanup);
})();`;

export interface ExternalHtmlResourcesSummary {
  count: number;
  origins: string[];
}

const MAX_EXTERNAL_ORIGINS_REPORTED = 12;

function extractExternalHostname(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  } else if (!/^https?:\/\//i.test(candidate)) {
    return undefined;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

const SUBRESOURCE_LINK_RELS = new Set([
  'stylesheet',
  'icon',
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
  'mask-icon',
  'manifest',
]);

function isSubresourceLinkRel(rawRel: string): boolean {
  const tokens = rawRel.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.some((tok) => SUBRESOURCE_LINK_RELS.has(tok));
}

/**
 * Statically detects external HTTP(S) subresource references in an HTML document
 * in strict linear O(N) time (zero catastrophic regex backtracking):
 * - Inspects `<script>`, `<link>` (subresource rels only, excluding `canonical`,
 *   `alternate`, `license`, `author`, and stripped resource hints), `<img>`,
 *   `<source>`, `<audio>`, `<video>`, `<iframe>`, `<embed>`, and `<image>` tags
 *   for `src`, `href`, `poster`, and `srcset` attributes (ignoring `data-*`).
 * - Inspects CSS `@import` and `url(...)` strictly inside `<style>` blocks and
 *   `style="..."` attributes (after stripping CSS comments), never matching prose
 *   or JavaScript string literals.
 */
export function detectExternalHtmlResources(rawHtml: string): ExternalHtmlResourcesSummary {
  if (!rawHtml || typeof rawHtml !== 'string') return { count: 0, origins: [] };
  const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/g, '');
  const origins = new Set<string>();
  let count = 0;

  const record = (rawUrl: string) => {
    const host = extractExternalHostname(rawUrl);
    if (!host) return;
    count += 1;
    if (origins.size < MAX_EXTERNAL_ORIGINS_REPORTED) {
      origins.add(host);
    }
  };

  const scanCss = (css: string) => {
    const cleanCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const cssUrlRe = /(?:@import\s+(?:url\(\s*)?|\burl\(\s*)(?:"([^"]*)"|'([^']*)'|([^)\s"']*))/gi;
    let m: RegExpExecArray | null;
    while ((m = cssUrlRe.exec(cleanCss)) !== null) {
      record(m[1] ?? m[2] ?? m[3] ?? '');
    }
  };

  const scanTagAttrs = (tagName: string, attrs: string) => {
    const lowerTag = tagName.toLowerCase();
    const attrRe = /(?:^|[\s/])([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    let relVal = '';
    const candidateUrls: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(attrs)) !== null) {
      const name = (m[1] ?? '').toLowerCase();
      const val = m[2] ?? m[3] ?? m[4] ?? '';
      if (name === 'rel') {
        relVal = val;
      } else if (name === 'style') {
        scanCss(val);
      } else if (name === 'src' || name === 'href' || name === 'poster') {
        candidateUrls.push(val);
      } else if (name === 'srcset') {
        for (const item of val.split(',')) {
          const urlToken = item.trim().split(/\s+/)[0] ?? '';
          if (urlToken) candidateUrls.push(urlToken);
        }
      }
    }
    if (lowerTag === 'link' && !isSubresourceLinkRel(relVal)) {
      return;
    }
    if (
      lowerTag === 'script' ||
      lowerTag === 'link' ||
      lowerTag === 'img' ||
      lowerTag === 'source' ||
      lowerTag === 'audio' ||
      lowerTag === 'video' ||
      lowerTag === 'iframe' ||
      lowerTag === 'embed' ||
      lowerTag === 'image'
    ) {
      for (const u of candidateUrls) record(u);
    }
  };

  // Single linear pass: handle <script>...</script> and <style>...</style> as atomic raw-text
  // elements so JS/CSS text is never misparsed as HTML tags, and scan all other opening tags.
  const tokenRe =
    /<(script)\b([^<>]*)>[\s\S]*?<\/script>|<(style)\b([^<>]*)>([\s\S]*?)<\/style>|<([a-z][a-z0-9-]*)\b([^<>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(withoutComments)) !== null) {
    if (match[1]) {
      scanTagAttrs('script', match[2] ?? '');
    } else if (match[3]) {
      scanTagAttrs('style', match[4] ?? '');
      scanCss(match[5] ?? '');
    } else if (match[6]) {
      scanTagAttrs(match[6], match[7] ?? '');
    }
  }

  return { count, origins: [...origins] };
}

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
  /**
   * Ephemeral per-view opt-in permitting HTTPS-only static CDN assets (`script`/`style`/`img`/`font`/`media`)
   * while keeping `connect-src 'none'`, opaque origin, and egress guards enforced. Defaults to `false`.
   */
  allowExternalAssets?: boolean;
  /**
   * Optional per-view Desktop custom-protocol path prefix (`tidehand-artifact://sandbox/a/<viewId>/`)
   * permitting static local relative assets exclusively for this view without relaxing origin isolation.
   */
  assetOriginPrefix?: string;
  /**
   * When true (Mobile Layer 2B deferred hydration), allows locally constructed `blob:` URLs for
   * images/fonts/media while keeping `connect-src 'none'` and `allowFileAccess={false}` enforced.
   */
  allowBlobAssets?: boolean;
  /**
   * When true, appends the frozen `ARTIFACT_DEFERRED_HYDRATION_SCRIPT` bridge before untrusted markup.
   */
  includeDeferredHydrationBridge?: boolean;
}

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`
 * (or ephemeral `ARTIFACT_EXTERNAL_ASSETS_CSP` / per-view scoped CSP when requested),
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
  const csp = buildArtifactSandboxCsp({
    allowExternalAssets: options?.allowExternalAssets === true,
    assetOriginPrefix: options?.assetOriginPrefix,
    allowBlobAssets: options?.allowBlobAssets === true,
  });

  const lines = [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="referrer" content="no-referrer">',
  ];
  if (includeBaseStyle) {
    lines.push(
      `<style id="tidehand-artifact-theme">*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:0;}svg{max-width:100%;height:auto;}${safeTheme}</style>`,
    );
  }
  lines.push(`<script>${guardScript}</script>`);
  if (options?.includeDeferredHydrationBridge === true) {
    lines.push(`<script>${ARTIFACT_DEFERRED_HYDRATION_SCRIPT}</script>`);
  }
  lines.push(bodyContent);
  return lines.join('\n');
}
