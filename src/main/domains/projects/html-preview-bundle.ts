import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import {
  detectExternalHtmlResources,
  type DeferredHtmlAssetDescriptor,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import type { ImageEncoderAdapter } from '../../platform/image-encoder';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { resolveSafeProjectPath } from './files';
import {
  cleanRelativeHrefPath,
  escapeInlineScriptBody,
  escapeInlineStyleBody,
  extractAttr,
  INLINE_IMAGE_AND_FONT_MIMES,
  INLINE_IMAGE_ONLY_MIMES,
  INLINE_SCRIPT_EXTS,
  isRelativeAssetHref,
  prepareProtocolHtmlAssets,
  replaceOutsideBlocks,
  resolvePosixRelPath,
  rewriteSrcsetSync,
  type LocalAssetResolution,
  type ProtocolHtmlViewPrepared,
  type ResolvedLocalHtmlAsset,
} from './html-asset-rewriter';
import { bundleRemoteHybridHtmlAssets } from './html-remote-hybrid';

export type { ProtocolHtmlViewPrepared, ResolvedLocalHtmlAsset };

export const MAX_HTML_PREVIEW_INLINED_ASSETS = 32;
export const MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES = 1024 * 1024; // 1 MiB (local inline fallback)
export const MAX_REMOTE_HTML_SINGLE_ASSET_BYTES = 380 * 1024; // 380 KiB (remote inline)
export const MAX_LOCAL_HTML_BUNDLE_BYTES = 4 * 1024 * 1024; // 4 MiB
/** Kept safely below gateway.ts 700 KiB plaintext frame ceiling after JSON escaping & metadata overhead. */
export const MAX_REMOTE_HTML_BUNDLE_BYTES = 560 * 1024; // 560 KiB
export const MAX_HTML_DRAFT_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface BundleHtmlPreviewResult {
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  truncated: boolean;
  inlinedAssetCount: number;
  inlinedRelPaths: string[];
  missingLocalAssets: string[];
  skippedAssets?: SkippedHtmlAssetInfo[];
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount?: number;
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

export interface BundleHtmlRelativeOptions {
  relPath: string;
  name: string;
  rawHtml: string;
  maxTotalBytes: number;
  maxSingleAssetBytes?: number;
  maxInlinedAssets?: number;
  resolveAsset: (relativeHref: string, baseDirRel: string) => ResolvedLocalHtmlAsset | undefined;
}

/**
 * Rewrites bounded same-root relative CSS/JS/image/font references in an HTML document into
 * inline `<style>`, inline `<script>`, and `data:` URIs so standalone HTML exports and legacy
 * inline callers render cleanly inside TideHand's opaque-origin zero-egress sandbox.
 */
export function bundleHtmlRelativeAssets(options: BundleHtmlRelativeOptions): BundleHtmlPreviewResult {
  const baseDirRel = posix.dirname(options.relPath.replace(/\\/g, '/'));
  const normalizedBaseDir = baseDirRel === '.' ? '' : baseDirRel;
  const maxSingleAssetBytes = options.maxSingleAssetBytes ?? MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES;
  const maxInlinedAssets = options.maxInlinedAssets ?? MAX_HTML_PREVIEW_INLINED_ASSETS;
  const missingSet = new Set<string>();
  const skippedMap = new Map<string, SkippedHtmlAssetInfo>();
  const inlinedRelPathSet = new Set<string>();
  let inlinedAssetCount = 0;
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
      blockedExternalCount: external.count,
      blockedExternalOrigins: external.origins,
    };
  }

  const recordSkip = (href: string, reason: SkippedHtmlAssetInfo['reason'], bytes?: number) => {
    const clean = href.trim().slice(0, 160);
    if (!clean) return;
    if (skippedMap.size < 32 && !skippedMap.has(clean)) {
      skippedMap.set(clean, { href: clean, reason, ...(bytes !== undefined ? { bytes } : {}) });
    }
    if (reason === 'missing' && missingSet.size < 24) missingSet.add(clean);
  };

  const canSpend = (addedBytes: number, href: string, assetBytes?: number): boolean => {
    if (inlinedAssetCount >= maxInlinedAssets) {
      truncated = true;
      recordSkip(href, 'budget_exceeded', assetBytes);
      return false;
    }
    if (currentBytes + Math.max(0, addedBytes) > options.maxTotalBytes) {
      truncated = true;
      recordSkip(href, 'budget_exceeded', assetBytes);
      return false;
    }
    return true;
  };

  const inlineBinaryToDataUrl = (
    rawHref: string,
    fromDirRel: string,
    mimeTable: Readonly<Record<string, string>>,
  ): string | undefined => {
    if (!isRelativeAssetHref(rawHref)) return undefined;
    const asset = options.resolveAsset(rawHref, fromDirRel);
    if (!asset) {
      recordSkip(rawHref, 'missing');
      return undefined;
    }
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) {
      recordSkip(rawHref, 'unsupported_type', asset.size);
      return undefined;
    }
    if (asset.size > maxSingleAssetBytes) {
      truncated = true;
      recordSkip(rawHref, 'too_large', asset.size);
      return undefined;
    }
    const estimatedBase64Bytes = Math.ceil((asset.size * 4) / 3) + mime.length + 24;
    if (!canSpend(estimatedBase64Bytes, rawHref, asset.size)) return undefined;
    try {
      const buf = readFileSync(asset.absPath);
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      currentBytes += Buffer.byteLength(dataUrl, 'utf8');
      inlinedAssetCount += 1;
      inlinedRelPathSet.add(asset.relPath);
      return dataUrl;
    } catch {
      recordSkip(rawHref, 'missing');
      return undefined;
    }
  };

  const rewriteCssUrls = (cssText: string, cssDirRel: string): string =>
    cssText.replace(/\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/gi, (full, q1, q2, q3) => {
      const rawUrl: string = q1 ?? q2 ?? q3 ?? '';
      if (!isRelativeAssetHref(rawUrl)) return full;
      const dataUrl = inlineBinaryToDataUrl(rawUrl, cssDirRel, INLINE_IMAGE_AND_FONT_MIMES);
      return dataUrl ? `url("${dataUrl}")` : full;
    });

  // Pass 1: Rewrite relative url(...) inside existing inline <style> blocks (skipping comments & <script>).
  const afterInlineStyles = replaceOutsideBlocks(
    options.rawHtml,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>/gi,
    (chunk) =>
      chunk.replace(/<style\b([^<>]*)>([\s\S]*?)<\/style>/gi, (full, attrs: string, cssBody: string) => {
        if (/\bdata-th-inlined=/i.test(attrs)) return full;
        const rewritten = rewriteCssUrls(cssBody, normalizedBaseDir);
        return `<style${attrs}>${rewritten}</style>`;
      }),
  );

  // Pass 1b: Rewrite relative url(...) inside inline style="..." attributes.
  const afterInlineStyleAttrs = replaceOutsideBlocks(
    afterInlineStyles,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<([a-z][a-z0-9-]*)\b([^<>]*\bstyle\s*=[^<>]*)>/gi, (full, tag: string, attrs: string) => {
        const styleRe = /((?:^|[\s/])style\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
        const m = styleRe.exec(attrs);
        if (!m) return full;
        const cssBody = m[2] ?? m[3] ?? '';
        if (!/\burl\s*\(/i.test(cssBody)) return full;
        const rewritten = rewriteCssUrls(cssBody, normalizedBaseDir);
        if (rewritten === cssBody) return full;
        const quote = m[2] !== undefined ? '"' : "'";
        const escaped = quote === '"' ? rewritten.replaceAll('"', '&quot;') : rewritten.replaceAll("'", '&#39;');
        return `<${tag}${attrs.replace(styleRe, `$1${quote}${escaped}${quote}`)}>`;
      }),
  );

  // Pass 2: Inline relative <img src|srcset>, <source src|srcset>, <video poster> strictly OUTSIDE comments,
  // <script>...</script>, and <style>...</style> so JS template strings are never mutated.
  const afterMediaTags = replaceOutsideBlocks(
    afterInlineStyleAttrs,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<(img|source|video)\b([^<>]*)>/gi, (_full, tag: string, attrs: string) => {
        const lowerTag = tag.toLowerCase();
        const attrName = lowerTag === 'video' ? 'poster' : 'src';
        const attrRe = new RegExp(`((?:^|[\\s/])${attrName}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
        let nextAttrs = attrs;
        const m = attrRe.exec(nextAttrs);
        if (m) {
          const rawHref = m[2] ?? m[3] ?? m[4] ?? '';
          if (isRelativeAssetHref(rawHref)) {
            const dataUrl = inlineBinaryToDataUrl(rawHref, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES);
            if (dataUrl) {
              nextAttrs = nextAttrs.replace(attrRe, `$1"${dataUrl}"`);
            }
          }
        }
        if (lowerTag === 'img' || lowerTag === 'source') {
          const srcsetRe = /((?:^|[\s/])srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
          const sm = srcsetRe.exec(nextAttrs);
          if (sm) {
            const rawSrcset = sm[2] ?? sm[3] ?? '';
            const rewritten = rewriteSrcsetSync(rawSrcset, (href) =>
              inlineBinaryToDataUrl(href, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES),
            );
            if (rewritten.changed) {
              nextAttrs = nextAttrs.replace(srcsetRe, `$1"${rewritten.value}"`);
            }
          }
        }
        return `<${tag}${nextAttrs}>`;
      }),
  );

  // Pass 3: Inline external relative <link rel="stylesheet"> (skipping comments, <script>, <style>)
  // and external relative <script src> (skipping comments & <style>) LAST.
  const afterLinks = replaceOutsideBlocks(
    afterMediaTags,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<link\b([^<>]*)\/?>/gi, (full, attrs: string) => {
        const rel = extractAttr(attrs, 'rel');
        if (!rel || !/\bstylesheet\b/i.test(rel)) return full;
        const href = extractAttr(attrs, 'href');
        if (!href || !isRelativeAssetHref(href)) return full;
        const asset = options.resolveAsset(href, normalizedBaseDir);
        if (!asset) {
          recordSkip(href, 'missing');
          return full;
        }
        if (extname(asset.relPath).toLowerCase() !== '.css') {
          recordSkip(href, 'unsupported_type', asset.size);
          return full;
        }
        if (asset.size > maxSingleAssetBytes) {
          truncated = true;
          recordSkip(href, 'too_large', asset.size);
          return full;
        }
        const cssWrapperDelta = Math.max(0, asset.size + 48 - Buffer.byteLength(full, 'utf8'));
        if (!canSpend(cssWrapperDelta, href, asset.size)) return full;
        try {
          const rawCss = readFileSync(asset.absPath, 'utf8');
          // Account for raw CSS bytes before rewriting nested url(...) so nested dataUrls are counted once.
          currentBytes += cssWrapperDelta;
          inlinedAssetCount += 1;
          inlinedRelPathSet.add(asset.relPath);
          const cssDir = posix.dirname(asset.relPath.replace(/\\/g, '/'));
          const rewritten = rewriteCssUrls(rawCss, cssDir === '.' ? '' : cssDir);
          return `<style data-th-inlined="1">${escapeInlineStyleBody(rewritten)}</style>`;
        } catch {
          recordSkip(href, 'missing');
          return full;
        }
      }),
  );

  const bundledHtml = replaceOutsideBlocks(afterLinks, /<!--[\s\S]*?-->|<style\b[^<>]*>[\s\S]*?<\/style>/gi, (chunk) =>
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
      const asset = options.resolveAsset(src, normalizedBaseDir);
      if (!asset) {
        recordSkip(src, 'missing');
        return full;
      }
      if (!INLINE_SCRIPT_EXTS.has(extname(asset.relPath).toLowerCase())) {
        recordSkip(src, 'unsupported_type', asset.size);
        return full;
      }
      if (asset.size > maxSingleAssetBytes) {
        truncated = true;
        recordSkip(src, 'too_large', asset.size);
        return full;
      }
      if (!canSpend(asset.size + 48, src, asset.size)) return full;
      try {
        const rawJs = readFileSync(asset.absPath, 'utf8');
        const typeAttr = scriptType === 'module' ? ' type="module"' : '';
        const replacement = `<script data-th-inlined="1"${typeAttr}>${escapeInlineScriptBody(rawJs)}</script>`;
        currentBytes += Math.max(0, Buffer.byteLength(replacement, 'utf8') - Buffer.byteLength(full, 'utf8'));
        inlinedAssetCount += 1;
        inlinedRelPathSet.add(asset.relPath);
        return replacement;
      } catch {
        recordSkip(src, 'missing');
        return full;
      }
    }),
  );

  const external = detectExternalHtmlResources(bundledHtml);
  const finalBytes = Buffer.byteLength(bundledHtml, 'utf8');

  return {
    relPath: options.relPath,
    name: options.name,
    html: bundledHtml,
    bytes: finalBytes,
    truncated,
    inlinedAssetCount,
    inlinedRelPaths: [...inlinedRelPathSet],
    missingLocalAssets: [...missingSet],
    skippedAssets: [...skippedMap.values()],
    blockedExternalCount: external.count,
    blockedExternalOrigins: external.origins,
  };
}

function createProjectAssetResolver(
  project: ProjectRecord,
  realRoot: string,
  excludedSubdirs?: readonly string[],
): (relativeHref: string, baseDirRel: string) => LocalAssetResolution {
  return (relativeHref, baseDirRel) => {
    const clean = cleanRelativeHrefPath(relativeHref);
    if (!clean) return { ok: false, reason: 'blocked_path' };
    const targetRel = resolvePosixRelPath(baseDirRel, clean);
    if (!targetRel) return { ok: false, reason: 'blocked_path' };
    if (excludedSubdirs && excludedSubdirs.length > 0 && isPathInExcludedSubdir(realRoot, targetRel, excludedSubdirs)) {
      return { ok: false, reason: 'blocked_path' };
    }
    try {
      const resolved = resolveSafeProjectPath(project.rootPath, targetRel, { mustExist: true });
      if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, excludedSubdirs)) {
        return { ok: false, reason: 'blocked_path' };
      }
      const st = statSync(resolved.absPath);
      if (!st.isFile()) return { ok: false, reason: 'missing' };
      return {
        ok: true,
        asset: { absPath: resolved.absPath, relPath: resolved.relPath, size: st.size, dev: st.dev, ino: st.ino },
      };
    } catch (err) {
      const code = err instanceof HostError ? err.code : '';
      if (code === 'SENSITIVE_PATH_BLOCKED' || code === 'INVALID_PATH' || code === 'PROJECT_PATH_OUTSIDE_ROOT') {
        return { ok: false, reason: 'blocked_path' };
      }
      return { ok: false, reason: 'missing' };
    }
  };
}

function createWorkspaceAssetResolver(params: {
  realRoot: string;
  isExcluded?: (realAbsPath: string) => boolean;
}): (relativeHref: string, baseDirRel: string) => LocalAssetResolution {
  const { realRoot, isExcluded } = params;
  return (relativeHref, baseDirRel) => {
    const clean = cleanRelativeHrefPath(relativeHref);
    if (!clean) return { ok: false, reason: 'blocked_path' };
    const targetRel = resolvePosixRelPath(baseDirRel, clean);
    if (!targetRel) return { ok: false, reason: 'blocked_path' };
    if (isSensitiveWorkspacePath(targetRel)) return { ok: false, reason: 'blocked_path' };
    try {
      const candidate = resolve(realRoot, targetRel);
      const realCandidate = realpathSync(candidate);
      const relCheck = relative(realRoot, realCandidate);
      if (!relCheck || isAbsolute(relCheck) || relCheck.startsWith('..') || relCheck.startsWith(`..${sep}`)) {
        return { ok: false, reason: 'blocked_path' };
      }
      const realRelPosix = relCheck.split(sep).join('/');
      if (
        isSensitiveWorkspacePath(realRelPosix) ||
        isSensitiveCredentialPath(realCandidate) ||
        isZeroFloorProtectedPath(realCandidate)
      ) {
        return { ok: false, reason: 'blocked_path' };
      }
      if (isExcluded?.(realCandidate)) return { ok: false, reason: 'blocked_path' };
      const st = statSync(realCandidate);
      if (!st.isFile()) return { ok: false, reason: 'missing' };
      return {
        ok: true,
        asset: { absPath: realCandidate, relPath: realRelPosix, size: st.size, dev: st.dev, ino: st.ino },
      };
    } catch {
      return { ok: false, reason: 'missing' };
    }
  };
}

function loadProjectHtmlSource(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    draftHtml?: string;
    maxRawBytes: number;
    maxDraftBytes: number;
    excludedSubdirs?: readonly string[];
  },
): { realRoot: string; relPath: string; name: string; rawHtml: string } {
  if (
    options.excludedSubdirs &&
    options.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, rawRelPath, options.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, {
    mustExist: options.draftHtml === undefined,
  });
  if (isPathInExcludedSubdir(realRoot, absPath, options.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const name = basename(relPath);
  const ext = extname(name).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Expected an .html or .htm file.' });
  }

  let rawHtml: string;
  if (typeof options.draftHtml === 'string') {
    if (Buffer.byteLength(options.draftHtml, 'utf8') > options.maxDraftBytes) {
      throw new HostError('FILE_TOO_LARGE', { relPath, maxBytes: options.maxDraftBytes });
    }
    rawHtml = options.draftHtml;
  } else {
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
    }
    if (st.size > options.maxRawBytes) {
      throw new HostError('FILE_TOO_LARGE', { relPath, bytes: st.size, maxBytes: options.maxRawBytes });
    }
    rawHtml = readFileSync(absPath, 'utf8');
  }
  return { realRoot, relPath, name, rawHtml };
}

/**
 * Loads and bundles a Project `.html` / `.htm` file synchronously with inline `data:` URIs
 * (used by standalone exports and legacy synchronous callers).
 */
export function bundleProjectHtmlPreview(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    draftHtml?: string;
    isRemote?: boolean;
    excludedSubdirs?: readonly string[];
    maxTotalBytes?: number;
    maxSingleAssetBytes?: number;
    maxInlinedAssets?: number;
  } = {},
): BundleHtmlPreviewResult {
  const maxTotalBytes =
    options.maxTotalBytes ?? (options.isRemote ? MAX_REMOTE_HTML_BUNDLE_BYTES : MAX_LOCAL_HTML_BUNDLE_BYTES);
  const maxSingleAssetBytes =
    options.maxSingleAssetBytes ??
    (options.isRemote ? MAX_REMOTE_HTML_SINGLE_ASSET_BYTES : MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES);
  const maxDraft = options.isRemote ? MAX_REMOTE_HTML_BUNDLE_BYTES : MAX_HTML_DRAFT_INPUT_BYTES;

  const { realRoot, relPath, name, rawHtml } = loadProjectHtmlSource(project, rawRelPath, {
    draftHtml: options.draftHtml,
    maxRawBytes: maxTotalBytes,
    maxDraftBytes: maxDraft,
    excludedSubdirs: options.excludedSubdirs,
  });

  const detailed = createProjectAssetResolver(project, realRoot, options.excludedSubdirs);
  return bundleHtmlRelativeAssets({
    relPath,
    name,
    rawHtml,
    maxTotalBytes,
    maxSingleAssetBytes,
    maxInlinedAssets: options.maxInlinedAssets,
    resolveAsset: (href, base) => {
      const r = detailed(href, base);
      return r.ok ? r.asset : undefined;
    },
  });
}

/**
 * P1 local Desktop direct protocol view builder for Project `.html` / `.htm` files.
 */
export function prepareProjectHtmlProtocolView(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    draftHtml?: string;
    excludedSubdirs?: readonly string[];
  } = {},
): ProtocolHtmlViewPrepared {
  const { realRoot, relPath, name, rawHtml } = loadProjectHtmlSource(project, rawRelPath, {
    draftHtml: options.draftHtml,
    maxRawBytes: MAX_LOCAL_HTML_BUNDLE_BYTES,
    maxDraftBytes: MAX_LOCAL_HTML_BUNDLE_BYTES,
    excludedSubdirs: options.excludedSubdirs,
  });
  return prepareProtocolHtmlAssets({
    relPath,
    name,
    rawHtml,
    resolveAssetDetailed: createProjectAssetResolver(project, realRoot, options.excludedSubdirs),
  });
}

/**
 * P1 local Desktop direct protocol view builder for BOT Workspace `.html` / `.htm` files.
 */
export function prepareWorkspaceHtmlProtocolView(params: {
  rootPath: string;
  relPath: string;
  name: string;
  rawHtml: string;
  isExcluded?: (realAbsPath: string) => boolean;
}): ProtocolHtmlViewPrepared {
  const realRoot = realpathSync(params.rootPath);
  if (Buffer.byteLength(params.rawHtml, 'utf8') > MAX_LOCAL_HTML_BUNDLE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { relPath: params.relPath, maxBytes: MAX_LOCAL_HTML_BUNDLE_BYTES });
  }
  return prepareProtocolHtmlAssets({
    relPath: params.relPath.replace(/\\/g, '/'),
    name: params.name,
    rawHtml: params.rawHtml,
    resolveAssetDetailed: createWorkspaceAssetResolver({ realRoot, isExcluded: params.isExcluded }),
  });
}

/**
 * P2 async bundler for `projects.files.renderHtml`:
 * - Local callers keep bounded inline bundling.
 * - Remote callers run Layer 2A adaptive image compression + Layer 2B `deferredAssets` (or direct
 *   `deferredAssets` when `preferDeferredAssets` is requested by Remote Desktop).
 */
export async function bundleProjectHtmlPreviewAsync(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    draftHtml?: string;
    isRemote?: boolean;
    preferDeferredAssets?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
    encoder?: ImageEncoderAdapter;
  } = {},
): Promise<BundleHtmlPreviewResult> {
  if (!options.isRemote) {
    return bundleProjectHtmlPreview(project, rawRelPath, options);
  }
  const { realRoot, relPath, name, rawHtml } = loadProjectHtmlSource(project, rawRelPath, {
    draftHtml: options.draftHtml,
    maxRawBytes: MAX_REMOTE_HTML_BUNDLE_BYTES,
    maxDraftBytes: MAX_REMOTE_HTML_BUNDLE_BYTES,
    excludedSubdirs: options.excludedSubdirs,
  });
  return bundleRemoteHybridHtmlAssets({
    relPath,
    name,
    rawHtml,
    maxTotalBytes: MAX_REMOTE_HTML_BUNDLE_BYTES,
    maxSingleAssetBytes: MAX_REMOTE_HTML_SINGLE_ASSET_BYTES,
    preferDeferredAssets: options.preferDeferredAssets === true,
    dataRoot: options.dataRoot,
    scopeId: project.id,
    encoder: options.encoder,
    resolveAssetDetailed: createProjectAssetResolver(project, realRoot, options.excludedSubdirs),
  });
}

/**
 * Bundles relative local assets for a BOT workspace `.html` / `.htm` file synchronously.
 */
export function bundleWorkspaceHtmlPreview(params: {
  rootPath: string;
  relPath: string;
  name: string;
  rawHtml: string;
  isRemote?: boolean;
  isExcluded?: (realAbsPath: string) => boolean;
}): BundleHtmlPreviewResult {
  const realRoot = realpathSync(params.rootPath);
  const maxTotalBytes = params.isRemote ? MAX_REMOTE_HTML_BUNDLE_BYTES : MAX_LOCAL_HTML_BUNDLE_BYTES;
  const maxSingleAssetBytes = params.isRemote
    ? MAX_REMOTE_HTML_SINGLE_ASSET_BYTES
    : MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES;
  const detailed = createWorkspaceAssetResolver({ realRoot, isExcluded: params.isExcluded });

  return bundleHtmlRelativeAssets({
    relPath: params.relPath.replace(/\\/g, '/'),
    name: params.name,
    rawHtml: params.rawHtml,
    maxTotalBytes,
    maxSingleAssetBytes,
    resolveAsset: (href, base) => {
      const r = detailed(href, base);
      return r.ok ? r.asset : undefined;
    },
  });
}

/**
 * P2 async workspace HTML bundler (Layer 2A adaptive compression + Layer 2B `deferredAssets`).
 */
export async function bundleWorkspaceHtmlPreviewAsync(params: {
  rootPath: string;
  relPath: string;
  name: string;
  rawHtml: string;
  isRemote?: boolean;
  preferDeferredAssets?: boolean;
  maxTotalBytes?: number;
  dataRoot?: string;
  scopeId?: string;
  encoder?: ImageEncoderAdapter;
  isExcluded?: (realAbsPath: string) => boolean;
}): Promise<BundleHtmlPreviewResult> {
  if (!params.isRemote) {
    return bundleWorkspaceHtmlPreview(params);
  }
  const realRoot = realpathSync(params.rootPath);
  const effectiveMaxTotal = Math.min(
    MAX_REMOTE_HTML_BUNDLE_BYTES,
    params.maxTotalBytes ?? MAX_REMOTE_HTML_BUNDLE_BYTES,
  );
  return bundleRemoteHybridHtmlAssets({
    relPath: params.relPath.replace(/\\/g, '/'),
    name: params.name,
    rawHtml: params.rawHtml,
    maxTotalBytes: effectiveMaxTotal,
    maxSingleAssetBytes: MAX_REMOTE_HTML_SINGLE_ASSET_BYTES,
    preferDeferredAssets: params.preferDeferredAssets === true,
    dataRoot: optionsScope(params.dataRoot),
    scopeId: params.scopeId ?? 'workspace',
    encoder: params.encoder,
    resolveAssetDetailed: createWorkspaceAssetResolver({ realRoot, isExcluded: params.isExcluded }),
  });
}

function optionsScope(dataRoot?: string): string | undefined {
  return dataRoot;
}
