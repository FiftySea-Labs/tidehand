import { readFileSync } from 'node:fs';
import { extname, posix } from 'node:path';
import {
  detectExternalHtmlResources,
  type HtmlAssetSkipReason,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import {
  artifactAssetUrl,
  createArtifactViewId,
  MAX_ARTIFACT_PROTOCOL_ASSET_BYTES,
  type RegisteredArtifactAsset,
} from '../../desktop/artifact-sandbox';

export const TRANSPARENT_1PX_GIF_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export const MAX_PROTOCOL_HTML_ASSETS = 64;
export const MAX_PROTOCOL_INLINE_CSS_BYTES = 2 * 1024 * 1024;
export const MAX_MOBILE_DEFERRED_ASSETS = 32;
export const MAX_MOBILE_DEFERRED_SINGLE_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_MOBILE_DEFERRED_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_REMOTE_DESKTOP_DEFERRED_ASSETS = 64;
export const MAX_REMOTE_DESKTOP_DEFERRED_SINGLE_BYTES = 25 * 1024 * 1024;
export const MAX_REMOTE_DESKTOP_DEFERRED_TOTAL_BYTES = 64 * 1024 * 1024;

export const INLINE_IMAGE_AND_FONT_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

export const INLINE_IMAGE_ONLY_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
};

export const PROTOCOL_MEDIA_AND_IMAGE_MIMES: Readonly<Record<string, string>> = {
  ...INLINE_IMAGE_ONLY_MIMES,
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg',
};

export const INLINE_SCRIPT_EXTS = new Set(['.js', '.mjs']);

export interface ResolvedLocalHtmlAsset {
  absPath: string;
  relPath: string;
  size: number;
  dev?: number;
  ino?: number;
}

export type LocalAssetResolution =
  | { ok: true; asset: ResolvedLocalHtmlAsset }
  | { ok: false; reason: 'missing' | 'blocked_path' };

export function isRelativeAssetHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  return true;
}

export function cleanRelativeHrefPath(rawHref: string): string | undefined {
  if (!isRelativeAssetHref(rawHref)) return undefined;
  const noHash = rawHref.trim().split('#')[0] ?? '';
  const noQuery = noHash.split('?')[0] ?? '';
  if (!noQuery) return undefined;
  try {
    const decoded = decodeURIComponent(noQuery).replace(/\\/g, '/');
    if (!decoded || decoded.includes('\0')) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

export function resolvePosixRelPath(baseDirRel: string, cleanHref: string): string | undefined {
  const joined = baseDirRel ? posix.normalize(`${baseDirRel}/${cleanHref}`) : posix.normalize(cleanHref);
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
    return undefined;
  }
  return joined;
}

export function escapeInlineStyleBody(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

export function escapeInlineScriptBody(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script');
}

export function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) return undefined;
  return m[1] ?? m[2] ?? m[3];
}

export function replaceOutsideBlocks(html: string, blockRe: RegExp, transform: (chunk: string) => string): string {
  const re = new RegExp(blockRe.source, blockRe.flags.includes('g') ? blockRe.flags : `${blockRe.flags}g`);
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match.index > lastIndex) {
      out += transform(html.slice(lastIndex, match.index));
    }
    out += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < html.length) {
    out += transform(html.slice(lastIndex));
  }
  return out;
}

export async function replaceOutsideBlocksAsync(
  html: string,
  blockRe: RegExp,
  transform: (chunk: string) => Promise<string>,
): Promise<string> {
  const re = new RegExp(blockRe.source, blockRe.flags.includes('g') ? blockRe.flags : `${blockRe.flags}g`);
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match.index > lastIndex) {
      out += await transform(html.slice(lastIndex, match.index));
    }
    out += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < html.length) {
    out += await transform(html.slice(lastIndex));
  }
  return out;
}

export async function replaceRegexAsync(
  input: string,
  regex: RegExp,
  replacer: (...args: string[]) => Promise<string>,
): Promise<string> {
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIndex) out += input.slice(lastIndex, match.index);
    const args = match.map((s) => s ?? '');
    out += await replacer(...args);
    lastIndex = match.index + match[0].length;
    if (match[0].length === 0) re.lastIndex += 1;
  }
  if (lastIndex < input.length) out += input.slice(lastIndex);
  return out;
}

export function rewriteSrcsetSync(
  srcsetValue: string,
  rewriteUrl: (rawHref: string) => string | undefined,
): { value: string; changed: boolean } {
  let changed = false;
  const parts = srcsetValue.split(',').map((segment) => {
    const trimmed = segment.trim();
    if (!trimmed) return segment;
    const wsIdx = trimmed.search(/\s/);
    const rawUrl = wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx);
    const descriptor = wsIdx === -1 ? '' : trimmed.slice(wsIdx);
    if (!isRelativeAssetHref(rawUrl)) return trimmed;
    const replaced = rewriteUrl(rawUrl);
    if (!replaced) return trimmed;
    changed = true;
    return `${replaced}${descriptor}`;
  });
  return { value: parts.join(', '), changed };
}

export function recordSkippedHtmlAsset(
  skippedMap: Map<string, SkippedHtmlAssetInfo>,
  missingSet: Set<string>,
  rawHref: string,
  reason: HtmlAssetSkipReason,
  bytes?: number,
): void {
  const clean = rawHref.trim().slice(0, 160);
  if (!clean) return;
  if (skippedMap.size < 32 && !skippedMap.has(clean)) {
    skippedMap.set(clean, { href: clean, reason, ...(bytes !== undefined ? { bytes } : {}) });
  }
  if ((reason === 'missing' || reason === 'blocked_path') && missingSet.size < 24) {
    missingSet.add(clean);
  }
}

export interface ProtocolHtmlViewPrepared {
  viewId: string;
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  assets: Map<string, RegisteredArtifactAsset>;
  protocolAssetCount: number;
  inlinedAssetCount: number;
  inlinedRelPaths: string[];
  missingLocalAssets: string[];
  skippedAssets: SkippedHtmlAssetInfo[];
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
  truncated: boolean;
}

/**
 * Rewrites same-root relative HTML/CSS/JS/media references into per-view protocol URLs
 * (`tidehand-artifact://sandbox/a/<viewId>/<assetId><ext>`) backed by disk-streamed
 * `O_NOFOLLOW` + `dev`/`ino` entries (zero Base64 bloat and zero multi-MB IPC copies).
 */
export function prepareProtocolHtmlAssets(options: {
  relPath: string;
  name: string;
  rawHtml: string;
  resolveAssetDetailed: (relativeHref: string, baseDirRel: string) => LocalAssetResolution;
  maxAssets?: number;
  maxSingleAssetBytes?: number;
}): ProtocolHtmlViewPrepared {
  const viewId = createArtifactViewId();
  const baseDirRel = posix.dirname(options.relPath.replace(/\\/g, '/'));
  const normalizedBaseDir = baseDirRel === '.' ? '' : baseDirRel;
  const maxAssets = options.maxAssets ?? MAX_PROTOCOL_HTML_ASSETS;
  const maxSingleAssetBytes = options.maxSingleAssetBytes ?? MAX_ARTIFACT_PROTOCOL_ASSET_BYTES;

  const assets = new Map<string, RegisteredArtifactAsset>();
  const relPathToAsset = new Map<string, { assetId: string; url: string }>();
  const inlinedRelPathSet = new Set<string>();
  const missingSet = new Set<string>();
  const skippedMap = new Map<string, SkippedHtmlAssetInfo>();
  let truncated = false;
  let nextId = 0;

  const allocateLocalFileUrl = (
    rawHref: string,
    fromDirRel: string,
    mimeTable: Readonly<Record<string, string>>,
  ): string | undefined => {
    if (!isRelativeAssetHref(rawHref)) return undefined;
    const resolved = options.resolveAssetDetailed(rawHref, fromDirRel);
    if (!resolved.ok) {
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, resolved.reason);
      return undefined;
    }
    const asset = resolved.asset;
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) {
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'unsupported_type', asset.size);
      return undefined;
    }
    const existing = relPathToAsset.get(asset.relPath);
    if (existing) return existing.url;
    if (asset.size > maxSingleAssetBytes) {
      truncated = true;
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'too_large', asset.size);
      return undefined;
    }
    if (assets.size >= maxAssets) {
      truncated = true;
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'budget_exceeded', asset.size);
      return undefined;
    }
    if (asset.dev === undefined || asset.ino === undefined) {
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'missing');
      return undefined;
    }
    const assetId = `a${nextId++}`;
    const url = artifactAssetUrl(viewId, assetId, ext);
    assets.set(assetId, {
      kind: 'local-file',
      realAbsPath: asset.absPath,
      expectedDev: asset.dev,
      expectedIno: asset.ino,
      mimeType: mime,
      maxBytes: maxSingleAssetBytes,
    });
    relPathToAsset.set(asset.relPath, { assetId, url });
    inlinedRelPathSet.add(asset.relPath);
    return url;
  };

  const rewriteCssUrlsToProtocol = (cssText: string, cssDirRel: string): string =>
    cssText.replace(/\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/gi, (full, q1, q2, q3) => {
      const rawUrl: string = q1 ?? q2 ?? q3 ?? '';
      if (!isRelativeAssetHref(rawUrl)) return full;
      const url = allocateLocalFileUrl(rawUrl, cssDirRel, INLINE_IMAGE_AND_FONT_MIMES);
      return url ? `url(${url})` : full;
    });

  // Pass 1: Rewrite relative url(...) inside existing <style> blocks.
  const afterStyleBlocks = replaceOutsideBlocks(
    options.rawHtml,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>/gi,
    (chunk) =>
      chunk.replace(/<style\b([^<>]*)>([\s\S]*?)<\/style>/gi, (full, attrs: string, cssBody: string) => {
        if (/\bdata-th-inlined=/i.test(attrs)) return full;
        return `<style${attrs}>${rewriteCssUrlsToProtocol(cssBody, normalizedBaseDir)}</style>`;
      }),
  );

  // Pass 2: Rewrite inline style="...url(...)..." attributes outside comments/<script>/<style>.
  const afterInlineStyleAttrs = replaceOutsideBlocks(
    afterStyleBlocks,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<([a-z][a-z0-9-]*)\b([^<>]*\bstyle\s*=[^<>]*)>/gi, (full, tag: string, attrs: string) => {
        const styleRe = /((?:^|[\s/])style\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
        const m = styleRe.exec(attrs);
        if (!m) return full;
        const cssBody = m[2] ?? m[3] ?? '';
        if (!/\burl\s*\(/i.test(cssBody)) return full;
        const rewritten = rewriteCssUrlsToProtocol(cssBody, normalizedBaseDir);
        if (rewritten === cssBody) return full;
        const quote = m[2] !== undefined ? '"' : "'";
        const escaped = quote === '"' ? rewritten.replaceAll('"', '&quot;') : rewritten.replaceAll("'", '&#39;');
        const nextAttrs = attrs.replace(styleRe, `$1${quote}${escaped}${quote}`);
        return `<${tag}${nextAttrs}>`;
      }),
  );

  // Pass 3: Rewrite <img src|srcset>, <source src|srcset>, <video src|poster>, <audio src>.
  const afterMediaTags = replaceOutsideBlocks(
    afterInlineStyleAttrs,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<(img|source|video|audio)\b([^<>]*)>/gi, (_full, tag: string, attrs: string) => {
        const lowerTag = tag.toLowerCase();
        let nextAttrs = attrs;
        const mimeTable = lowerTag === 'img' ? INLINE_IMAGE_ONLY_MIMES : PROTOCOL_MEDIA_AND_IMAGE_MIMES;

        const singleAttrs = lowerTag === 'video' ? ['poster', 'src'] : ['src'];
        for (const attrName of singleAttrs) {
          const attrRe = new RegExp(
            `((?:^|[\\s/])${attrName}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`,
            'i',
          );
          const m = attrRe.exec(nextAttrs);
          if (!m) continue;
          const rawHref = m[2] ?? m[3] ?? m[4] ?? '';
          if (!isRelativeAssetHref(rawHref)) continue;
          const table = attrName === 'poster' ? INLINE_IMAGE_ONLY_MIMES : mimeTable;
          const url = allocateLocalFileUrl(rawHref, normalizedBaseDir, table);
          if (url) {
            nextAttrs = nextAttrs.replace(attrRe, `$1"${url}"`);
          }
        }

        if (lowerTag === 'img' || lowerTag === 'source') {
          const srcsetRe = /((?:^|[\s/])srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
          const sm = srcsetRe.exec(nextAttrs);
          if (sm) {
            const rawSrcset = sm[2] ?? sm[3] ?? '';
            const rewritten = rewriteSrcsetSync(rawSrcset, (href) =>
              allocateLocalFileUrl(href, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES),
            );
            if (rewritten.changed) {
              nextAttrs = nextAttrs.replace(srcsetRe, `$1"${rewritten.value}"`);
            }
          }
        }
        return `<${tag}${nextAttrs}>`;
      }),
  );

  // Pass 4: Rewrite <link rel="stylesheet" href="..."> to protocol CSS buffer (with nested url() rewritten).
  const afterLinks = replaceOutsideBlocks(
    afterMediaTags,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<link\b([^<>]*)\/?>/gi, (full, attrs: string) => {
        const rel = extractAttr(attrs, 'rel');
        if (!rel || !/\bstylesheet\b/i.test(rel)) return full;
        const href = extractAttr(attrs, 'href');
        if (!href || !isRelativeAssetHref(href)) return full;
        const resolved = options.resolveAssetDetailed(href, normalizedBaseDir);
        if (!resolved.ok) {
          recordSkippedHtmlAsset(skippedMap, missingSet, href, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (extname(asset.relPath).toLowerCase() !== '.css') {
          recordSkippedHtmlAsset(skippedMap, missingSet, href, 'unsupported_type', asset.size);
          return full;
        }
        const existing = relPathToAsset.get(asset.relPath);
        if (existing) {
          const hrefRe = /((?:^|[\s/])href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
          return `<link${attrs.replace(hrefRe, `$1"${existing.url}"`)}>`;
        }
        if (asset.size > MAX_PROTOCOL_INLINE_CSS_BYTES) {
          truncated = true;
          recordSkippedHtmlAsset(skippedMap, missingSet, href, 'too_large', asset.size);
          return full;
        }
        if (assets.size >= maxAssets) {
          truncated = true;
          recordSkippedHtmlAsset(skippedMap, missingSet, href, 'budget_exceeded', asset.size);
          return full;
        }
        try {
          const rawCss = readFileSync(asset.absPath, 'utf8');
          const cssDir = posix.dirname(asset.relPath.replace(/\\/g, '/'));
          const rewrittenCss = rewriteCssUrlsToProtocol(rawCss, cssDir === '.' ? '' : cssDir);
          const assetId = `a${nextId++}`;
          const url = artifactAssetUrl(viewId, assetId, '.css');
          assets.set(assetId, {
            kind: 'inline-buffer',
            bytes: Buffer.from(rewrittenCss, 'utf8'),
            mimeType: 'text/css; charset=utf-8',
          });
          relPathToAsset.set(asset.relPath, { assetId, url });
          inlinedRelPathSet.add(asset.relPath);
          const hrefRe = /((?:^|[\s/])href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
          return `<link${attrs.replace(hrefRe, `$1"${url}"`)}>`;
        } catch {
          recordSkippedHtmlAsset(skippedMap, missingSet, href, 'missing');
          return full;
        }
      }),
  );

  // Pass 5: Rewrite external relative <script src="..."> to protocol JS asset.
  const finalHtml = replaceOutsideBlocks(afterLinks, /<!--[\s\S]*?-->|<style\b[^<>]*>[\s\S]*?<\/style>/gi, (chunk) =>
    chunk.replace(/<script\b([^<>]*)>([\s\S]*?)<\/script>/gi, (full, attrs: string, inner: string) => {
      const src = extractAttr(attrs, 'src');
      if (!src || !isRelativeAssetHref(src)) return full;
      if (inner.trim().length > 0) return full;
      const scriptType = extractAttr(attrs, 'type')?.trim().toLowerCase();
      if (
        scriptType &&
        scriptType !== 'text/javascript' &&
        scriptType !== 'application/javascript' &&
        scriptType !== 'module'
      ) {
        return full;
      }
      const url = allocateLocalFileUrl(src, normalizedBaseDir, {
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
      });
      if (!url) return full;
      const srcRe = /((?:^|[\s/])src\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
      return `<script${attrs.replace(srcRe, `$1"${url}"`)}></script>`;
    }),
  );

  const external = detectExternalHtmlResources(finalHtml);
  return {
    viewId,
    relPath: options.relPath,
    name: options.name,
    html: finalHtml,
    bytes: Buffer.byteLength(finalHtml, 'utf8'),
    assets,
    protocolAssetCount: assets.size,
    inlinedAssetCount: assets.size,
    inlinedRelPaths: [...inlinedRelPathSet],
    missingLocalAssets: [...missingSet],
    skippedAssets: [...skippedMap.values()],
    blockedExternalCount: external.count,
    blockedExternalOrigins: external.origins,
    truncated,
  };
}
