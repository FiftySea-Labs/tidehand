import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, posix } from 'node:path';
import {
  detectExternalHtmlResources,
  type DeferredHtmlAssetDescriptor,
  type DeferredHtmlAssetKind,
  type HtmlAssetSkipReason,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import {
  artifactAssetUrl,
  createArtifactViewId,
  MAX_ARTIFACT_PROTOCOL_ASSET_BYTES,
  type RegisteredArtifactAsset,
} from '../../desktop/artifact-sandbox';
import type { ImageEncoderAdapter } from '../../platform/image-encoder';
import { isOptimizableRemoteRasterExt, optimizeRemoteHtmlImage } from './html-remote-optimizer';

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

async function replaceRegexAsync(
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

async function rewriteSrcsetAsync(
  srcsetValue: string,
  rewriteUrl: (rawHref: string) => Promise<string | undefined>,
): Promise<{ value: string; changed: boolean }> {
  let changed = false;
  const rawParts = srcsetValue.split(',');
  const parts: string[] = [];
  for (const segment of rawParts) {
    const trimmed = segment.trim();
    if (!trimmed) {
      parts.push(segment);
      continue;
    }
    const wsIdx = trimmed.search(/\s/);
    const rawUrl = wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx);
    const descriptor = wsIdx === -1 ? '' : trimmed.slice(wsIdx);
    if (!isRelativeAssetHref(rawUrl)) {
      parts.push(trimmed);
      continue;
    }
    const replaced = await rewriteUrl(rawUrl);
    if (!replaced) {
      parts.push(trimmed);
      continue;
    }
    changed = true;
    parts.push(`${replaced}${descriptor}`);
  }
  return { value: parts.join(', '), changed };
}

function recordSkipped(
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
      recordSkipped(skippedMap, missingSet, rawHref, resolved.reason);
      return undefined;
    }
    const asset = resolved.asset;
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) {
      recordSkipped(skippedMap, missingSet, rawHref, 'unsupported_type', asset.size);
      return undefined;
    }
    const existing = relPathToAsset.get(asset.relPath);
    if (existing) return existing.url;
    if (asset.size > maxSingleAssetBytes) {
      truncated = true;
      recordSkipped(skippedMap, missingSet, rawHref, 'too_large', asset.size);
      return undefined;
    }
    if (assets.size >= maxAssets) {
      truncated = true;
      recordSkipped(skippedMap, missingSet, rawHref, 'budget_exceeded', asset.size);
      return undefined;
    }
    if (asset.dev === undefined || asset.ino === undefined) {
      recordSkipped(skippedMap, missingSet, rawHref, 'missing');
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
      return url ? `url("${url}")` : full;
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

        // Handle src (all four tags) and poster (video)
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

        // Handle srcset on <img> and <source>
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
          recordSkipped(skippedMap, missingSet, href, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (extname(asset.relPath).toLowerCase() !== '.css') {
          recordSkipped(skippedMap, missingSet, href, 'unsupported_type', asset.size);
          return full;
        }
        const existing = relPathToAsset.get(asset.relPath);
        if (existing) {
          const hrefRe = /((?:^|[\s/])href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
          return `<link${attrs.replace(hrefRe, `$1"${existing.url}"`)}>`;
        }
        if (asset.size > MAX_PROTOCOL_INLINE_CSS_BYTES) {
          truncated = true;
          recordSkipped(skippedMap, missingSet, href, 'too_large', asset.size);
          return full;
        }
        if (assets.size >= maxAssets) {
          truncated = true;
          recordSkipped(skippedMap, missingSet, href, 'budget_exceeded', asset.size);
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
          recordSkipped(skippedMap, missingSet, href, 'missing');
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

export interface RemoteHybridHtmlResult {
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  truncated: boolean;
  inlinedAssetCount: number;
  inlinedRelPaths: string[];
  missingLocalAssets: string[];
  skippedAssets: SkippedHtmlAssetInfo[];
  deferredAssets: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount: number;
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

/**
 * Counts distinct relative raster image hrefs in an HTML document so Layer 2A can divide
 * the remaining single-RPC budget fairly across all images in the page.
 */
function countDistinctRelativeRasterRefs(rawHtml: string): number {
  const seen = new Set<string>();
  const withoutScripts = rawHtml.replace(/<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>/gi, '');
  const srcRe = /\b(?:src|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = srcRe.exec(withoutScripts)) !== null) {
    const href = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!isRelativeAssetHref(href)) continue;
    const clean = cleanRelativeHrefPath(href);
    if (clean && isOptimizableRemoteRasterExt(extname(clean))) seen.add(clean);
  }
  const urlRe = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/gi;
  while ((m = urlRe.exec(withoutScripts)) !== null) {
    const href = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!isRelativeAssetHref(href)) continue;
    const clean = cleanRelativeHrefPath(href);
    if (clean && isOptimizableRemoteRasterExt(extname(clean))) seen.add(clean);
  }
  return seen.size;
}

/**
 * P2 hybrid remote HTML bundler (`html-preview-v2`):
 * - When `preferDeferredAssets` is true (Remote Desktop), leaves assets un-inlined and returns
 *   a compact `deferredAssets` manifest so the Desktop client serves them lazily via E2EE chunks.
 * - Otherwise (Mobile / iPad), runs Layer 2A adaptive image compression to fit typical multi-image
 *   HTML documents inside one `<= 560 KiB` RPC, and promotes any overflow / large / non-raster
 *   assets cleanly into Layer 2B `deferredAssets` for progressive client-side E2EE hydration.
 */
export async function bundleRemoteHybridHtmlAssets(options: {
  relPath: string;
  name: string;
  rawHtml: string;
  maxTotalBytes: number;
  maxSingleAssetBytes: number;
  preferDeferredAssets?: boolean;
  dataRoot?: string;
  scopeId?: string;
  encoder?: ImageEncoderAdapter;
  resolveAssetDetailed: (relativeHref: string, baseDirRel: string) => LocalAssetResolution;
}): Promise<RemoteHybridHtmlResult> {
  const baseDirRel = posix.dirname(options.relPath.replace(/\\/g, '/'));
  const normalizedBaseDir = baseDirRel === '.' ? '' : baseDirRel;
  const preferDeferred = options.preferDeferredAssets === true;

  const maxDeferredCount = preferDeferred ? MAX_REMOTE_DESKTOP_DEFERRED_ASSETS : MAX_MOBILE_DEFERRED_ASSETS;
  const maxDeferredSingle = preferDeferred
    ? MAX_REMOTE_DESKTOP_DEFERRED_SINGLE_BYTES
    : MAX_MOBILE_DEFERRED_SINGLE_ASSET_BYTES;
  const maxDeferredTotal = preferDeferred ? MAX_REMOTE_DESKTOP_DEFERRED_TOTAL_BYTES : MAX_MOBILE_DEFERRED_TOTAL_BYTES;

  const missingSet = new Set<string>();
  const skippedMap = new Map<string, SkippedHtmlAssetInfo>();
  const inlinedRelPathSet = new Set<string>();
  const deferredByRelPath = new Map<string, DeferredHtmlAssetDescriptor>();
  const inlineDataUrlCache = new Map<string, string>();
  let inlinedAssetCount = 0;
  let optimizedAssetCount = 0;
  let deferredTotalBytes = 0;
  let truncated = false;
  let currentBytes = Buffer.byteLength(options.rawHtml, 'utf8');

  if (currentBytes > options.maxTotalBytes) {
    const external = detectExternalHtmlResources(options.rawHtml);
    return {
      relPath: options.relPath,
      name: options.name,
      html: options.rawHtml,
      bytes: currentBytes,
      truncated: true,
      inlinedAssetCount: 0,
      inlinedRelPaths: [],
      missingLocalAssets: [],
      skippedAssets: [],
      deferredAssets: [],
      optimizedAssetCount: 0,
      blockedExternalCount: external.count,
      blockedExternalOrigins: external.origins,
    };
  }

  const rasterCount = preferDeferred ? 0 : countDistinctRelativeRasterRefs(options.rawHtml);
  const availableInlineBytes = Math.max(0, options.maxTotalBytes - currentBytes - 16 * 1024);
  // Fair raw-byte target per raster image (accounting for 4/3 base64 expansion).
  const perRasterRawTarget =
    rasterCount > 0
      ? Math.min(options.maxSingleAssetBytes, Math.floor((availableInlineBytes * 0.72) / rasterCount))
      : 0;

  const registerDeferred = (
    rawHref: string,
    asset: ResolvedLocalHtmlAsset,
    mimeType: string,
    kind: DeferredHtmlAssetKind,
  ): string | undefined => {
    const existing = deferredByRelPath.get(asset.relPath);
    if (existing) return existing.id;
    if (asset.size > maxDeferredSingle) {
      truncated = true;
      recordSkipped(skippedMap, missingSet, rawHref, 'too_large', asset.size);
      return undefined;
    }
    if (deferredByRelPath.size >= maxDeferredCount || deferredTotalBytes + asset.size > maxDeferredTotal) {
      truncated = true;
      recordSkipped(skippedMap, missingSet, rawHref, 'budget_exceeded', asset.size);
      return undefined;
    }
    try {
      const id = `a${deferredByRelPath.size}`;
      const sha256 = sha256File(asset.absPath);
      deferredByRelPath.set(asset.relPath, {
        id,
        relPath: asset.relPath,
        kind,
        mimeType,
        bytes: asset.size,
        sha256,
      });
      deferredTotalBytes += asset.size;
      inlinedRelPathSet.add(asset.relPath);
      return id;
    } catch {
      recordSkipped(skippedMap, missingSet, rawHref, 'missing');
      return undefined;
    }
  };

  type ResolvedBinaryPlacement =
    | { mode: 'inline'; dataUrl: string }
    | { mode: 'deferred'; id: string }
    | { mode: 'skip' };

  const placeBinaryAsset = async (
    rawHref: string,
    fromDirRel: string,
    mimeTable: Readonly<Record<string, string>>,
    kind: DeferredHtmlAssetKind,
  ): Promise<ResolvedBinaryPlacement> => {
    if (!isRelativeAssetHref(rawHref)) return { mode: 'skip' };
    const resolved = options.resolveAssetDetailed(rawHref, fromDirRel);
    if (!resolved.ok) {
      recordSkipped(skippedMap, missingSet, rawHref, resolved.reason);
      return { mode: 'skip' };
    }
    const asset = resolved.asset;
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) {
      recordSkipped(skippedMap, missingSet, rawHref, 'unsupported_type', asset.size);
      return { mode: 'skip' };
    }

    if (preferDeferred) {
      const id = registerDeferred(rawHref, asset, mime, kind);
      return id ? { mode: 'deferred', id } : { mode: 'skip' };
    }

    const cachedInline = inlineDataUrlCache.get(asset.relPath);
    if (cachedInline) {
      const added = Buffer.byteLength(cachedInline, 'utf8');
      if (currentBytes + added <= options.maxTotalBytes) {
        currentBytes += added;
        return { mode: 'inline', dataUrl: cachedInline };
      }
      const id = registerDeferred(rawHref, asset, mime, kind);
      return id ? { mode: 'deferred', id } : { mode: 'skip' };
    }

    const remainingTotal = Math.max(0, options.maxTotalBytes - currentBytes);
    const maxRawThatFitsNow = Math.floor((remainingTotal - mime.length - 32) * 0.74);

    // 1. Direct inline when small enough without exceeding single-asset or fair raster cap.
    const shouldTryOptimizeFirst =
      kind === 'image' &&
      isOptimizableRemoteRasterExt(ext) &&
      (asset.size > Math.min(options.maxSingleAssetBytes, Math.max(96 * 1024, perRasterRawTarget)) ||
        asset.size > maxRawThatFitsNow);

    if (!shouldTryOptimizeFirst && asset.size <= options.maxSingleAssetBytes && asset.size <= maxRawThatFitsNow) {
      try {
        const rawBuf = readFileSync(asset.absPath);
        const dataUrl = `data:${mime};base64,${rawBuf.toString('base64')}`;
        const added = Buffer.byteLength(dataUrl, 'utf8');
        if (currentBytes + added <= options.maxTotalBytes) {
          currentBytes += added;
          inlinedAssetCount += 1;
          inlinedRelPathSet.add(asset.relPath);
          inlineDataUrlCache.set(asset.relPath, dataUrl);
          return { mode: 'inline', dataUrl };
        }
      } catch {
        recordSkipped(skippedMap, missingSet, rawHref, 'missing');
        return { mode: 'skip' };
      }
    }

    // 2. Layer 2A: Host-side adaptive image optimization targeting fair budget.
    if (kind === 'image' && isOptimizableRemoteRasterExt(ext) && maxRawThatFitsNow >= 16 * 1024) {
      try {
        const rawBuf = readFileSync(asset.absPath);
        const targetRaw = Math.min(maxRawThatFitsNow, Math.max(48 * 1024, perRasterRawTarget || maxRawThatFitsNow));
        const optimized = await optimizeRemoteHtmlImage({
          rawBytes: rawBuf,
          ext,
          maxRawBytes: targetRaw,
          dataRoot: options.dataRoot,
          scopeId: options.scopeId,
          encoder: options.encoder,
        });
        if (optimized) {
          const added = Buffer.byteLength(optimized.dataUrl, 'utf8');
          if (currentBytes + added <= options.maxTotalBytes) {
            currentBytes += added;
            inlinedAssetCount += 1;
            optimizedAssetCount += 1;
            inlinedRelPathSet.add(asset.relPath);
            inlineDataUrlCache.set(asset.relPath, optimized.dataUrl);
            return { mode: 'inline', dataUrl: optimized.dataUrl };
          }
        }
      } catch {
        // Fall through to Layer 2B deferred asset.
      }
    }

    // 3. Layer 2B: Promote cleanly to progressive deferred E2EE hydration.
    const id = registerDeferred(rawHref, asset, mime, kind);
    return id ? { mode: 'deferred', id } : { mode: 'skip' };
  };

  const rewriteCssUrlsAsync = async (cssText: string, cssDirRel: string): Promise<string> =>
    replaceRegexAsync(cssText, /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/gi, async (full, q1, q2, q3) => {
      const rawUrl = q1 || q2 || q3 || '';
      if (!isRelativeAssetHref(rawUrl)) return full;
      const clean = cleanRelativeHrefPath(rawUrl);
      const ext = clean ? extname(clean).toLowerCase() : '';
      const kind: DeferredHtmlAssetKind =
        ext === '.woff' || ext === '.woff2' || ext === '.ttf' || ext === '.otf' ? 'font' : 'image';
      const placement = await placeBinaryAsset(rawUrl, cssDirRel, INLINE_IMAGE_AND_FONT_MIMES, kind);
      if (placement.mode === 'inline') return `url("${placement.dataUrl}")`;
      if (placement.mode === 'deferred') return `var(--th-asset-${placement.id})`;
      return full;
    });

  // Pass 1: Rewrite <style> blocks
  const afterStyles = await replaceOutsideBlocksAsync(
    options.rawHtml,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>/gi,
    async (chunk) =>
      replaceRegexAsync(chunk, /<style\b([^<>]*)>([\s\S]*?)<\/style>/gi, async (full, attrs, cssBody) => {
        if (/\bdata-th-inlined=/i.test(attrs)) return full;
        return `<style${attrs}>${await rewriteCssUrlsAsync(cssBody, normalizedBaseDir)}</style>`;
      }),
  );

  // Pass 2: Rewrite inline style="...url(...)..." attributes
  const afterInlineStyle = await replaceOutsideBlocksAsync(
    afterStyles,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    async (chunk) =>
      replaceRegexAsync(chunk, /<([a-z][a-z0-9-]*)\b([^<>]*\bstyle\s*=[^<>]*)>/gi, async (full, tag, attrs) => {
        const styleRe = /((?:^|[\s/])style\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
        const m = styleRe.exec(attrs);
        if (!m) return full;
        const cssBody = m[2] ?? m[3] ?? '';
        if (!/\burl\s*\(/i.test(cssBody)) return full;
        const rewritten = await rewriteCssUrlsAsync(cssBody, normalizedBaseDir);
        if (rewritten === cssBody) return full;
        const quote = m[2] !== undefined ? '"' : "'";
        const escaped = quote === '"' ? rewritten.replaceAll('"', '&quot;') : rewritten.replaceAll("'", '&#39;');
        return `<${tag}${attrs.replace(styleRe, `$1${quote}${escaped}${quote}`)}>`;
      }),
  );

  // Pass 3: Rewrite <img>, <source>, <video>, <audio>
  const afterMedia = await replaceOutsideBlocksAsync(
    afterInlineStyle,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    async (chunk) =>
      replaceRegexAsync(chunk, /<(img|source|video|audio)\b([^<>]*)>/gi, async (_full, tag, attrs) => {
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
          const isPoster = attrName === 'poster';
          const table = isPoster ? INLINE_IMAGE_ONLY_MIMES : mimeTable;
          const kind: DeferredHtmlAssetKind = lowerTag === 'img' || isPoster ? 'image' : 'media';
          const placement = await placeBinaryAsset(rawHref, normalizedBaseDir, table, kind);
          if (placement.mode === 'inline') {
            nextAttrs = nextAttrs.replace(attrRe, `$1"${placement.dataUrl}"`);
          } else if (placement.mode === 'deferred') {
            const placeholder = kind === 'image' ? TRANSPARENT_1PX_GIF_DATA_URL : '';
            nextAttrs = nextAttrs.replace(
              attrRe,
              `$1"${placeholder}" data-th-deferred="${placement.id}"${isPoster ? ' data-th-deferred-attr="poster"' : ''}`,
            );
          }
        }

        if (lowerTag === 'img' || lowerTag === 'source') {
          const srcsetRe = /((?:^|[\s/])srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
          const sm = srcsetRe.exec(nextAttrs);
          if (sm) {
            const rawSrcset = sm[2] ?? sm[3] ?? '';
            const rewritten = await rewriteSrcsetAsync(rawSrcset, async (href) => {
              const p = await placeBinaryAsset(href, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES, 'image');
              return p.mode === 'inline' ? p.dataUrl : undefined;
            });
            if (rewritten.changed) {
              nextAttrs = nextAttrs.replace(srcsetRe, `$1"${rewritten.value}"`);
            }
          }
        }
        return `<${tag}${nextAttrs}>`;
      }),
  );

  // Pass 4: <link rel="stylesheet" href="...">
  const afterLinks = await replaceOutsideBlocksAsync(
    afterMedia,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    async (chunk) =>
      replaceRegexAsync(chunk, /<link\b([^<>]*)\/?>/gi, async (full, attrs) => {
        const rel = extractAttr(attrs, 'rel');
        if (!rel || !/\bstylesheet\b/i.test(rel)) return full;
        const href = extractAttr(attrs, 'href');
        if (!href || !isRelativeAssetHref(href)) return full;
        const resolved = options.resolveAssetDetailed(href, normalizedBaseDir);
        if (!resolved.ok) {
          recordSkipped(skippedMap, missingSet, href, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (extname(asset.relPath).toLowerCase() !== '.css') {
          recordSkipped(skippedMap, missingSet, href, 'unsupported_type', asset.size);
          return full;
        }
        if (preferDeferred) {
          const id = registerDeferred(href, asset, 'text/css; charset=utf-8', 'style');
          return id ? `<link rel="stylesheet" data-th-deferred="${id}">` : full;
        }
        const delta = Math.max(0, asset.size + 48 - Buffer.byteLength(full, 'utf8'));
        if (asset.size <= options.maxSingleAssetBytes && currentBytes + delta <= options.maxTotalBytes) {
          try {
            const rawCss = readFileSync(asset.absPath, 'utf8');
            currentBytes += delta;
            inlinedAssetCount += 1;
            inlinedRelPathSet.add(asset.relPath);
            const cssDir = posix.dirname(asset.relPath.replace(/\\/g, '/'));
            const rewritten = await rewriteCssUrlsAsync(rawCss, cssDir === '.' ? '' : cssDir);
            return `<style data-th-inlined="1">${escapeInlineStyleBody(rewritten)}</style>`;
          } catch {
            recordSkipped(skippedMap, missingSet, href, 'missing');
            return full;
          }
        }
        const id = registerDeferred(href, asset, 'text/css; charset=utf-8', 'style');
        return id ? `<link rel="stylesheet" data-th-deferred="${id}">` : full;
      }),
  );

  // Pass 5: <script src="..."></script>
  const bundledHtml = await replaceOutsideBlocksAsync(
    afterLinks,
    /<!--[\s\S]*?-->|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    async (chunk) =>
      replaceRegexAsync(chunk, /<script\b([^<>]*)>([\s\S]*?)<\/script>/gi, async (full, attrs, inner) => {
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
        const resolved = options.resolveAssetDetailed(src, normalizedBaseDir);
        if (!resolved.ok) {
          recordSkipped(skippedMap, missingSet, src, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (!INLINE_SCRIPT_EXTS.has(extname(asset.relPath).toLowerCase())) {
          recordSkipped(skippedMap, missingSet, src, 'unsupported_type', asset.size);
          return full;
        }
        const typeAttr = scriptType === 'module' ? ' type="module"' : '';
        if (preferDeferred) {
          const id = registerDeferred(src, asset, 'text/javascript; charset=utf-8', 'script');
          return id
            ? `<script data-th-deferred="${id}"${scriptType === 'module' ? ' data-th-deferred-type="module"' : ''}></script>`
            : full;
        }
        if (asset.size <= options.maxSingleAssetBytes && currentBytes + asset.size + 48 <= options.maxTotalBytes) {
          try {
            const rawJs = readFileSync(asset.absPath, 'utf8');
            const replacement = `<script data-th-inlined="1"${typeAttr}>${escapeInlineScriptBody(rawJs)}</script>`;
            currentBytes += Math.max(0, Buffer.byteLength(replacement, 'utf8') - Buffer.byteLength(full, 'utf8'));
            inlinedAssetCount += 1;
            inlinedRelPathSet.add(asset.relPath);
            return replacement;
          } catch {
            recordSkipped(skippedMap, missingSet, src, 'missing');
            return full;
          }
        }
        const id = registerDeferred(src, asset, 'text/javascript; charset=utf-8', 'script');
        return id
          ? `<script data-th-deferred="${id}"${scriptType === 'module' ? ' data-th-deferred-type="module"' : ''}></script>`
          : full;
      }),
  );

  const external = detectExternalHtmlResources(bundledHtml);
  return {
    relPath: options.relPath,
    name: options.name,
    html: bundledHtml,
    bytes: Buffer.byteLength(bundledHtml, 'utf8'),
    truncated,
    inlinedAssetCount,
    inlinedRelPaths: [...inlinedRelPathSet],
    missingLocalAssets: [...missingSet],
    skippedAssets: [...skippedMap.values()],
    deferredAssets: [...deferredByRelPath.values()],
    optimizedAssetCount,
    blockedExternalCount: external.count,
    blockedExternalOrigins: external.origins,
  };
}
