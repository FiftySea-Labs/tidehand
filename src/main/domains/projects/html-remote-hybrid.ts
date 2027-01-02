import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, posix } from 'node:path';
import {
  detectExternalHtmlResources,
  type DeferredHtmlAssetDescriptor,
  type DeferredHtmlAssetKind,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import { HostError } from '../../../shared/host';
import type { ImageEncoderAdapter } from '../../platform/image-encoder';
import {
  cleanRelativeHrefPath,
  escapeInlineScriptBody,
  escapeInlineStyleBody,
  extractAttr,
  INLINE_IMAGE_AND_FONT_MIMES,
  INLINE_IMAGE_ONLY_MIMES,
  INLINE_SCRIPT_EXTS,
  isRelativeAssetHref,
  MAX_MOBILE_DEFERRED_ASSETS,
  MAX_MOBILE_DEFERRED_SINGLE_ASSET_BYTES,
  MAX_MOBILE_DEFERRED_TOTAL_BYTES,
  MAX_REMOTE_DESKTOP_DEFERRED_ASSETS,
  MAX_REMOTE_DESKTOP_DEFERRED_SINGLE_BYTES,
  MAX_REMOTE_DESKTOP_DEFERRED_TOTAL_BYTES,
  PROTOCOL_MEDIA_AND_IMAGE_MIMES,
  recordSkippedHtmlAsset,
  replaceOutsideBlocksAsync,
  replaceRegexAsync,
  TRANSPARENT_1PX_GIF_DATA_URL,
  type LocalAssetResolution,
  type ResolvedLocalHtmlAsset,
} from './html-asset-rewriter';
import { isOptimizableRemoteRasterExt, optimizeRemoteHtmlImage } from './html-remote-optimizer';

const MAX_REWRITTEN_REMOTE_INLINE_CSS_BYTES = 256 * 1024;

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
 * - Throws `HostError('FILE_TOO_LARGE')` whenever raw HTML exceeds `maxTotalBytes` so the
 *   response never breaches the 700 KiB gateway plaintext frame ceiling.
 * - Uses distinct `data-th-deferred-poster` vs `data-th-deferred` attributes on `<video>`.
 * - Strips un-inlinable relative `srcset` attributes cleanly instead of leaving broken relative
 *   candidates or registering orphan `deferredAssets`.
 * - Rewrites nested CSS `url(...)` inside external `<link rel="stylesheet">` into inline `data:`
 *   or `var(--th-asset-aN)` and inlines rewritten `<style>` when within budget so nested images
 *   and fonts resolve cleanly on both Remote Desktop and Mobile.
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
    throw new HostError('FILE_TOO_LARGE', {
      relPath: options.relPath,
      bytes: currentBytes,
      maxBytes: options.maxTotalBytes,
    });
  }

  const rasterCount = preferDeferred ? 0 : countDistinctRelativeRasterRefs(options.rawHtml);
  const availableInlineBytes = Math.max(0, options.maxTotalBytes - currentBytes - 16 * 1024);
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
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'too_large', asset.size);
      return undefined;
    }
    if (deferredByRelPath.size >= maxDeferredCount || deferredTotalBytes + asset.size > maxDeferredTotal) {
      truncated = true;
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'budget_exceeded', asset.size);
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
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'missing');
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
    opts?: { inlineOnly?: boolean },
  ): Promise<ResolvedBinaryPlacement> => {
    if (!isRelativeAssetHref(rawHref)) return { mode: 'skip' };
    const resolved = options.resolveAssetDetailed(rawHref, fromDirRel);
    if (!resolved.ok) {
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, resolved.reason);
      return { mode: 'skip' };
    }
    const asset = resolved.asset;
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) {
      recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'unsupported_type', asset.size);
      return { mode: 'skip' };
    }

    if (preferDeferred) {
      if (opts?.inlineOnly) return { mode: 'skip' };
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
      if (opts?.inlineOnly) return { mode: 'skip' };
      const id = registerDeferred(rawHref, asset, mime, kind);
      return id ? { mode: 'deferred', id } : { mode: 'skip' };
    }

    const remainingTotal = Math.max(0, options.maxTotalBytes - currentBytes);
    const maxRawThatFitsNow = Math.floor((remainingTotal - mime.length - 32) * 0.74);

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
        recordSkippedHtmlAsset(skippedMap, missingSet, rawHref, 'missing');
        return { mode: 'skip' };
      }
    }

    // Layer 2A: Host-side adaptive image optimization targeting fair per-image budget.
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

    if (opts?.inlineOnly) return { mode: 'skip' };

    // Layer 2B: Promote cleanly to progressive deferred E2EE hydration.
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
            const deferredAttr = isPoster
              ? `data-th-deferred-poster="${placement.id}"`
              : `data-th-deferred="${placement.id}"`;
            nextAttrs = nextAttrs.replace(attrRe, `$1"${placeholder}" ${deferredAttr}`);
          }
        }

        // Handle srcset without leaving broken relative paths or registering orphan deferredAssets.
        if (lowerTag === 'img' || lowerTag === 'source') {
          const srcsetRe = /\s+srcset\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
          const sm = srcsetRe.exec(nextAttrs);
          if (sm) {
            const rawSrcset = sm[1] ?? sm[2] ?? '';
            const segments = rawSrcset.split(',');
            let hasRelative = false;
            let allRelativeInlined = true;
            let firstRelativeHref: string | undefined;
            const rebuilt: string[] = [];
            for (const seg of segments) {
              const trimmed = seg.trim();
              if (!trimmed) continue;
              const wsIdx = trimmed.search(/\s/);
              const rawUrl = wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx);
              const descriptor = wsIdx === -1 ? '' : trimmed.slice(wsIdx);
              if (!isRelativeAssetHref(rawUrl)) {
                rebuilt.push(trimmed);
                continue;
              }
              hasRelative = true;
              if (!firstRelativeHref) firstRelativeHref = rawUrl;
              const placed = await placeBinaryAsset(rawUrl, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES, 'image', {
                inlineOnly: true,
              });
              if (placed.mode === 'inline') {
                rebuilt.push(`${placed.dataUrl}${descriptor}`);
              } else {
                allRelativeInlined = false;
              }
            }
            if (hasRelative) {
              if (allRelativeInlined && rebuilt.length > 0) {
                nextAttrs = nextAttrs.replace(srcsetRe, ` srcset="${rebuilt.join(', ')}"`);
              } else {
                // Strip un-inlinable relative srcset so browser falls back to rewritten/hydrated `src`.
                nextAttrs = nextAttrs.replace(srcsetRe, '');
                const hasSrcAttr = /(?:^|[\s/])src\s*=/i.test(nextAttrs);
                if (!hasSrcAttr && firstRelativeHref) {
                  const promoted = await placeBinaryAsset(
                    firstRelativeHref,
                    normalizedBaseDir,
                    INLINE_IMAGE_ONLY_MIMES,
                    'image',
                  );
                  if (promoted.mode === 'inline') {
                    nextAttrs = `${nextAttrs} src="${promoted.dataUrl}"`;
                  } else if (promoted.mode === 'deferred') {
                    nextAttrs = `${nextAttrs} src="${TRANSPARENT_1PX_GIF_DATA_URL}" data-th-deferred="${promoted.id}"`;
                  }
                }
              }
            }
          }
        }
        return `<${tag}${nextAttrs}>`;
      }),
  );

  // Pass 4: <link rel="stylesheet" href="..."> — rewrite nested url(...) into data: or var(--th-asset-aN)
  // and inline rewritten <style> when within budget (even in preferDeferredAssets mode for <= 256 KiB CSS
  // so nested images/fonts resolve cleanly without 404 on Remote Desktop and Mobile).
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
          recordSkippedHtmlAsset(skippedMap, missingSet, href, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (extname(asset.relPath).toLowerCase() !== '.css') {
          recordSkippedHtmlAsset(skippedMap, missingSet, href, 'unsupported_type', asset.size);
          return full;
        }
        const cssInlineCeiling = preferDeferred ? MAX_REWRITTEN_REMOTE_INLINE_CSS_BYTES : options.maxSingleAssetBytes;
        const delta = Math.max(0, asset.size + 48 - Buffer.byteLength(full, 'utf8'));
        if (asset.size <= cssInlineCeiling && currentBytes + delta <= options.maxTotalBytes) {
          try {
            const rawCss = readFileSync(asset.absPath, 'utf8');
            currentBytes += delta;
            inlinedAssetCount += 1;
            inlinedRelPathSet.add(asset.relPath);
            const cssDir = posix.dirname(asset.relPath.replace(/\\/g, '/'));
            const rewritten = await rewriteCssUrlsAsync(rawCss, cssDir === '.' ? '' : cssDir);
            return `<style data-th-inlined="1">${escapeInlineStyleBody(rewritten)}</style>`;
          } catch {
            recordSkippedHtmlAsset(skippedMap, missingSet, href, 'missing');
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
          recordSkippedHtmlAsset(skippedMap, missingSet, src, resolved.reason);
          return full;
        }
        const asset = resolved.asset;
        if (!INLINE_SCRIPT_EXTS.has(extname(asset.relPath).toLowerCase())) {
          recordSkippedHtmlAsset(skippedMap, missingSet, src, 'unsupported_type', asset.size);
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
            recordSkippedHtmlAsset(skippedMap, missingSet, src, 'missing');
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
