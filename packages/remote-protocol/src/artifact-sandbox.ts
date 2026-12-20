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
}

/**
 * Unconditionally prepends `<!doctype html>`, strict zero-egress CSP `<meta>`
 * (or ephemeral `ARTIFACT_EXTERNAL_ASSETS_CSP` when explicitly opted in),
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
  const csp = options?.allowExternalAssets === true ? ARTIFACT_EXTERNAL_ASSETS_CSP : ARTIFACT_SANDBOX_CSP;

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
  lines.push(`<script>${guardScript}</script>`, bodyContent);
  return lines.join('\n');
}
