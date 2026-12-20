import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { resolveSafeProjectPath } from './files';

export const MAX_HTML_PREVIEW_INLINED_ASSETS = 32;
export const MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES = 1024 * 1024; // 1 MiB (local)
export const MAX_REMOTE_HTML_SINGLE_ASSET_BYTES = 380 * 1024; // 380 KiB (remote)
export const MAX_LOCAL_HTML_BUNDLE_BYTES = 4 * 1024 * 1024; // 4 MiB
/** Kept safely below gateway.ts 700 KiB plaintext frame ceiling after JSON escaping & metadata overhead. */
export const MAX_REMOTE_HTML_BUNDLE_BYTES = 560 * 1024; // 560 KiB
export const MAX_HTML_DRAFT_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

const INLINE_IMAGE_AND_FONT_MIMES: Readonly<Record<string, string>> = {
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

const INLINE_IMAGE_ONLY_MIMES: Readonly<Record<string, string>> = {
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

const INLINE_SCRIPT_EXTS = new Set(['.js', '.mjs']);

export interface ResolvedLocalHtmlAsset {
  absPath: string;
  relPath: string;
  size: number;
}

export interface BundleHtmlPreviewResult {
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  truncated: boolean;
  inlinedAssetCount: number;
  inlinedRelPaths: string[];
  missingLocalAssets: string[];
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

export interface BundleHtmlRelativeOptions {
  relPath: string;
  name: string;
  rawHtml: string;
  maxTotalBytes: number;
  maxSingleAssetBytes?: number;
  resolveAsset: (relativeHref: string, baseDirRel: string) => ResolvedLocalHtmlAsset | undefined;
}

function isRelativeAssetHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  return true;
}

function cleanRelativeHrefPath(rawHref: string): string | undefined {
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

function resolvePosixRelPath(baseDirRel: string, cleanHref: string): string | undefined {
  const joined = baseDirRel ? posix.normalize(`${baseDirRel}/${cleanHref}`) : posix.normalize(cleanHref);
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
    return undefined;
  }
  return joined;
}

function escapeInlineStyleBody(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

function escapeInlineScriptBody(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script');
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) return undefined;
  return m[1] ?? m[2] ?? m[3];
}

function replaceOutsideBlocks(html: string, blockRe: RegExp, transform: (chunk: string) => string): string {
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

/**
 * Rewrites bounded same-root relative CSS/JS/image/font references in an HTML document into
 * inline `<style>`, inline `<script>`, and `data:` URIs so multi-file HTML renders cleanly
 * inside TideHand's opaque-origin zero-egress sandbox across Desktop, Remote, and Mobile.
 */
export function bundleHtmlRelativeAssets(options: BundleHtmlRelativeOptions): BundleHtmlPreviewResult {
  const baseDirRel = posix.dirname(options.relPath.replace(/\\/g, '/'));
  const normalizedBaseDir = baseDirRel === '.' ? '' : baseDirRel;
  const maxSingleAssetBytes = options.maxSingleAssetBytes ?? MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES;
  const missingSet = new Set<string>();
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
      blockedExternalCount: external.count,
      blockedExternalOrigins: external.origins,
    };
  }

  const recordMissing = (href: string) => {
    if (missingSet.size < 24) missingSet.add(href.trim().slice(0, 160));
  };

  const canSpend = (addedBytes: number): boolean => {
    if (inlinedAssetCount >= MAX_HTML_PREVIEW_INLINED_ASSETS) {
      truncated = true;
      return false;
    }
    if (currentBytes + Math.max(0, addedBytes) > options.maxTotalBytes) {
      truncated = true;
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
      recordMissing(rawHref);
      return undefined;
    }
    const ext = extname(asset.relPath).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) return undefined;
    if (asset.size > maxSingleAssetBytes) {
      truncated = true;
      return undefined;
    }
    const estimatedBase64Bytes = Math.ceil((asset.size * 4) / 3) + mime.length + 24;
    if (!canSpend(estimatedBase64Bytes)) return undefined;
    try {
      const buf = readFileSync(asset.absPath);
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      currentBytes += Buffer.byteLength(dataUrl, 'utf8');
      inlinedAssetCount += 1;
      inlinedRelPathSet.add(asset.relPath);
      return dataUrl;
    } catch {
      recordMissing(rawHref);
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

  // Pass 2: Inline relative <img src>, <source src>, <video poster> strictly OUTSIDE comments,
  // <script>...</script>, and <style>...</style> so JS template strings are never mutated.
  const afterMediaTags = replaceOutsideBlocks(
    afterInlineStyles,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(/<(img|source|video)\b([^<>]*)>/gi, (full, tag: string, attrs: string) => {
        const attrName = tag.toLowerCase() === 'video' ? 'poster' : 'src';
        const attrRe = new RegExp(`((?:^|[\\s/])${attrName}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
        const m = attrRe.exec(attrs);
        if (!m) return full;
        const rawHref = m[2] ?? m[3] ?? m[4] ?? '';
        if (!isRelativeAssetHref(rawHref)) return full;
        const dataUrl = inlineBinaryToDataUrl(rawHref, normalizedBaseDir, INLINE_IMAGE_ONLY_MIMES);
        if (!dataUrl) return full;
        const replacedAttrs = attrs.replace(attrRe, `$1"${dataUrl}"`);
        return `<${tag}${replacedAttrs}>`;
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
          recordMissing(href);
          return full;
        }
        if (extname(asset.relPath).toLowerCase() !== '.css') return full;
        if (asset.size > maxSingleAssetBytes) {
          truncated = true;
          return full;
        }
        const cssWrapperDelta = Math.max(0, asset.size + 48 - Buffer.byteLength(full, 'utf8'));
        if (!canSpend(cssWrapperDelta)) return full;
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
          recordMissing(href);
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
        recordMissing(src);
        return full;
      }
      if (!INLINE_SCRIPT_EXTS.has(extname(asset.relPath).toLowerCase())) return full;
      if (asset.size > maxSingleAssetBytes) {
        truncated = true;
        return full;
      }
      if (!canSpend(asset.size + 48)) return full;
      try {
        const rawJs = readFileSync(asset.absPath, 'utf8');
        const typeAttr = scriptType === 'module' ? ' type="module"' : '';
        const replacement = `<script data-th-inlined="1"${typeAttr}>${escapeInlineScriptBody(rawJs)}</script>`;
        currentBytes += Math.max(0, Buffer.byteLength(replacement, 'utf8') - Buffer.byteLength(full, 'utf8'));
        inlinedAssetCount += 1;
        inlinedRelPathSet.add(asset.relPath);
        return replacement;
      } catch {
        recordMissing(src);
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
    blockedExternalCount: external.count,
    blockedExternalOrigins: external.origins,
  };
}

/**
 * Loads and bundles a Project `.html` / `.htm` file (or unsaved `draftHtml` for Split preview)
 * with strictly bounded same-project relative asset inlining and ACL/sensitive-path enforcement.
 */
export function bundleProjectHtmlPreview(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    draftHtml?: string;
    isRemote?: boolean;
    excludedSubdirs?: readonly string[];
  } = {},
): BundleHtmlPreviewResult {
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

  const maxTotalBytes = options.isRemote ? MAX_REMOTE_HTML_BUNDLE_BYTES : MAX_LOCAL_HTML_BUNDLE_BYTES;
  const maxSingleAssetBytes = options.isRemote
    ? MAX_REMOTE_HTML_SINGLE_ASSET_BYTES
    : MAX_HTML_PREVIEW_SINGLE_ASSET_BYTES;
  let rawHtml: string;
  if (typeof options.draftHtml === 'string') {
    const maxDraft = options.isRemote ? MAX_REMOTE_HTML_BUNDLE_BYTES : MAX_HTML_DRAFT_INPUT_BYTES;
    if (Buffer.byteLength(options.draftHtml, 'utf8') > maxDraft) {
      throw new HostError('FILE_TOO_LARGE', { relPath, maxBytes: maxDraft });
    }
    rawHtml = options.draftHtml;
  } else {
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
    }
    if (st.size > maxTotalBytes) {
      throw new HostError('FILE_TOO_LARGE', { relPath, bytes: st.size, maxBytes: maxTotalBytes });
    }
    rawHtml = readFileSync(absPath, 'utf8');
  }

  return bundleHtmlRelativeAssets({
    relPath,
    name,
    rawHtml,
    maxTotalBytes,
    maxSingleAssetBytes,
    resolveAsset: (relativeHref, baseDirRel) => {
      const clean = cleanRelativeHrefPath(relativeHref);
      if (!clean) return undefined;
      const targetRel = resolvePosixRelPath(baseDirRel, clean);
      if (!targetRel) return undefined;
      if (
        options.excludedSubdirs &&
        options.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(realRoot, targetRel, options.excludedSubdirs)
      ) {
        return undefined;
      }
      try {
        const resolved = resolveSafeProjectPath(project.rootPath, targetRel, { mustExist: true });
        if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, options.excludedSubdirs)) {
          return undefined;
        }
        const st = statSync(resolved.absPath);
        if (!st.isFile()) return undefined;
        return { absPath: resolved.absPath, relPath: resolved.relPath, size: st.size };
      } catch {
        return undefined;
      }
    },
  });
}

/**
 * Bundles relative local assets for a BOT workspace `.html` / `.htm` file strictly inside
 * the matched workspace root while honoring sensitive-path and excluded-subdir protections.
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

  return bundleHtmlRelativeAssets({
    relPath: params.relPath.replace(/\\/g, '/'),
    name: params.name,
    rawHtml: params.rawHtml,
    maxTotalBytes,
    maxSingleAssetBytes,
    resolveAsset: (relativeHref, baseDirRel) => {
      const clean = cleanRelativeHrefPath(relativeHref);
      if (!clean) return undefined;
      const targetRel = resolvePosixRelPath(baseDirRel, clean);
      if (!targetRel) return undefined;
      if (isSensitiveWorkspacePath(targetRel)) return undefined;
      try {
        const candidate = resolve(realRoot, targetRel);
        const realCandidate = realpathSync(candidate);
        const relCheck = relative(realRoot, realCandidate);
        if (!relCheck || isAbsolute(relCheck) || relCheck.startsWith('..') || relCheck.startsWith(`..${sep}`)) {
          return undefined;
        }
        const realRelPosix = relCheck.split(sep).join('/');
        if (
          isSensitiveWorkspacePath(realRelPosix) ||
          isSensitiveCredentialPath(realCandidate) ||
          isZeroFloorProtectedPath(realCandidate)
        ) {
          return undefined;
        }
        if (params.isExcluded?.(realCandidate)) return undefined;
        const st = statSync(realCandidate);
        if (!st.isFile()) return undefined;
        return { absPath: realCandidate, relPath: realRelPosix, size: st.size };
      } catch {
        return undefined;
      }
    },
  });
}
