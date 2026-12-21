/**
 * Pure local inline SVG registry for Desktop Markdown links and atomic composer chips.
 *
 * - Provides built-in website brand marks (used as instant local fallbacks when website
 *   favicons are loading, unavailable, or ineligible), GitHub subtype glyphs, 12-kind file
 *   visual glyphs, and `@` mention glyphs using `currentColor` paths that adapt cleanly
 *   across Light, Dark, and High Contrast themes.
 * - Keeps all SVG markup strictly static and parameter-free to prevent XSS.
 */

import {
  WEB_BRAND_VECTORS,
  type ClassifiedInlineLink,
  type FileVisualKind,
  type GithubLinkSubkind,
  type MentionKind,
  type WebBrandKind,
  type WebBrandVectorPrimitive,
} from '@tidehand/composer-kit';
import type { IconName } from '../../ui/icons';

const STROKE_ATTRS =
  'width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const FILL_ATTRS = 'width="13" height="13" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true"';

/** Maps 12-kind `FileVisualKind` to TideHand Desktop's Reicon `IconName`. */
export function fileVisualToDesktopIcon(kind: FileVisualKind): IconName {
  switch (kind) {
    case 'code':
      return 'fileCode';
    case 'text':
      return 'file';
    case 'pdf':
      return 'filePdf';
    case 'document':
      return 'fileDoc';
    case 'sheet':
      return 'fileSheet';
    case 'slide':
      return 'fileSlide';
    case 'image':
      return 'image';
    case 'audio':
      return 'fileAudio';
    case 'video':
      return 'film';
    case 'archive':
      return 'fileArchive';
    case 'database':
      return 'database';
    default:
      return 'fileGeneric';
  }
}

/** Maps a `MentionKind` (+ optional filename/mimeType for `file`/`attachment`) to Desktop `IconName`. */
export function mentionKindToDesktopIcon(kind: MentionKind, fileVisual?: FileVisualKind): IconName {
  switch (kind) {
    case 'file':
    case 'attachment':
      return fileVisual ? fileVisualToDesktopIcon(fileVisual) : 'file';
    case 'dir':
      return 'folder';
    case 'bot':
      return 'bot';
    case 'all':
      return 'users';
    case 'skill':
      return 'sparkles';
    case 'flow':
      return 'flow';
    case 'session':
      return 'history';
  }
}

function wrapStrokeSvg(className: string, body: string): string {
  return `<svg class="${className}" ${STROKE_ATTRS}>${body}</svg>`;
}

function serializeBrandPrimitive(prim: WebBrandVectorPrimitive, defaultFilled: boolean): string {
  const fillAttrs = prim.fill ? (defaultFilled ? '' : ' fill="currentColor" stroke="none"') : '';
  const strokeWidthAttr = !prim.fill && prim.strokeWidth !== undefined ? ` stroke-width="${prim.strokeWidth}"` : '';
  if (prim.tag === 'path') {
    const ruleAttrs = prim.fillRule ? ` fill-rule="${prim.fillRule}" clip-rule="${prim.fillRule}"` : '';
    return `<path${ruleAttrs} d="${prim.d}"${fillAttrs}${strokeWidthAttr}/>`;
  }
  if (prim.tag === 'rect') {
    const rxAttr = prim.rx !== undefined ? ` rx="${prim.rx}"` : '';
    return `<rect x="${prim.x}" y="${prim.y}" width="${prim.width}" height="${prim.height}"${rxAttr}${fillAttrs}${strokeWidthAttr}/>`;
  }
  return `<circle cx="${prim.cx}" cy="${prim.cy}" r="${prim.r}"${fillAttrs}${strokeWidthAttr}/>`;
}

/** Pure 16×16 stroke icon bodies for all 12 file visual kinds. */
export function fileVisualSvg(kind: FileVisualKind, className = 'md-link-icon'): string {
  switch (kind) {
    case 'code':
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M6.5 9.8L5.1 8.4 6.5 7M9.5 7l1.4 1.4-1.4 1.4"/>',
      );
    case 'text':
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M5.5 7.5h5M5.5 10.5h3.5"/>',
      );
    case 'pdf':
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M9.25 2.25V5.5h3.25M5.5 10.5h5"/>',
      );
    case 'document':
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M5.5 6.5h5M5.5 9h5M5.5 11.5h3"/>',
      );
    case 'sheet':
      return wrapStrokeSvg(
        className,
        '<rect x="2.5" y="2.5" width="11" height="11" rx="1.75"/><path d="M2.5 6.25h11M2.5 9.75h11M6.5 6.25v7.25"/>',
      );
    case 'slide':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="3" width="11.5" height="8" rx="1.5"/><path d="M8 11v2.5M5.5 13.5h5M5.25 8.5V6.5M8 8.5V5.25M10.75 8.5V7"/>',
      );
    case 'image':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75"/><circle cx="5.75" cy="6" r="1"/><path d="M2.75 11.25l3-3 2.25 2 2-2.25 3.25 3.25"/>',
      );
    case 'audio':
      return wrapStrokeSvg(
        className,
        '<path d="M6.5 11.5V4.5l6-1.5v7"/><circle cx="4.75" cy="11.5" r="1.75"/><circle cx="10.75" cy="10" r="1.75"/>',
      );
    case 'video':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="1.75"/><path d="M6.75 6.25l3.5 1.75-3.5 1.75z" fill="currentColor" stroke="none"/>',
      );
    case 'archive':
      return wrapStrokeSvg(
        className,
        '<rect x="2.5" y="2.75" width="11" height="10.5" rx="1.75"/><path d="M2.5 6h11M6.75 8.75h2.5"/>',
      );
    case 'database':
      return wrapStrokeSvg(
        className,
        '<ellipse cx="8" cy="4.25" rx="5" ry="1.85"/><path d="M3 4.25v7.5c0 1.02 2.24 1.85 5 1.85s5-.83 5-1.85v-7.5M3 8c0 1.02 2.24 1.85 5 1.85s5-.83 5-1.85"/>',
      );
    default:
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M9.25 2.25V5.5h3.25"/>',
      );
  }
}

/** Pure 16×16 stroke SVG for each of the 8 GitHub URL subtypes. */
export function githubSubkindSvg(
  subkind: GithubLinkSubkind,
  fileVisual?: FileVisualKind,
  className = 'md-link-icon',
): string {
  switch (subkind) {
    case 'pull':
      return wrapStrokeSvg(
        className,
        '<circle cx="4.5" cy="4" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="12" r="1.5"/><path d="M4.5 5.5v5M8.5 4h1.5A1.5 1.5 0 0 1 11.5 5.5v5M9.5 2.5L8 4l1.5 1.5"/>',
      );
    case 'issue':
      return wrapStrokeSvg(
        className,
        '<circle cx="8" cy="8" r="5.75"/><circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none"/>',
      );
    case 'discussion':
      return wrapStrokeSvg(
        className,
        '<path d="M3 4.25A1.75 1.75 0 0 1 4.75 2.5h6.5A1.75 1.75 0 0 1 13 4.25v4.5a1.75 1.75 0 0 1-1.75 1.75H7.25L4.25 13v-2.5H4.75A1.75 1.75 0 0 1 3 8.75z"/>',
      );
    case 'commit':
      return wrapStrokeSvg(className, '<circle cx="8" cy="8" r="2.25"/><path d="M2 8h3.75M10.25 8H14"/>');
    case 'file':
      return fileVisualSvg(fileVisual ?? 'code', className);
    case 'folder':
      return wrapStrokeSvg(
        className,
        '<path d="M2.25 4.5A1.5 1.5 0 0 1 3.75 3h2.4l1.35 1.5h4.75a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-7z"/>',
      );
    case 'release':
      return wrapStrokeSvg(
        className,
        '<path d="M8.4 2.5H3.75A1.25 1.25 0 0 0 2.5 3.75V8.4a1.25 1.25 0 0 0 .37.88l4.9 4.9a1.25 1.25 0 0 0 1.76 0l4.65-4.65a1.25 1.25 0 0 0 0-1.76l-4.9-4.9a1.25 1.25 0 0 0-.88-.37z"/><circle cx="5.75" cy="5.75" r="0.9" fill="currentColor" stroke="none"/>',
      );
    case 'repo':
      return wrapStrokeSvg(
        className,
        '<path d="M3.5 3.25A1.5 1.5 0 0 1 5 1.75h7.5v11.5H5a1.5 1.5 0 0 0-1.5 1.5z"/><path d="M3.5 12.25A1.5 1.5 0 0 1 5 10.75h7.5"/>',
      );
  }
}

/**
 * Crisp 16×16 local brand mark SVGs for ~34 high-frequency websites/platforms.
 * Rendered directly from `@tidehand/composer-kit`'s shared `WEB_BRAND_VECTORS` table.
 */
export function webBrandSvg(brand: WebBrandKind, className = 'md-link-icon'): string {
  const spec = WEB_BRAND_VECTORS[brand];
  const allFilled = spec.primitives.every((p) => p.fill === true);
  const body = spec.primitives.map((p) => serializeBrandPrimitive(p, allFilled)).join('');
  return allFilled ? `<svg class="${className}" ${FILL_ATTRS}>${body}</svg>` : wrapStrokeSvg(className, body);
}

/** Pure 16×16 stroke SVG for any `@` mention kind (used in rich composer DOM nodes & Markdown mentions). */
export function mentionKindSvg(kind: MentionKind, fileVisual?: FileVisualKind, className = 'md-link-icon'): string {
  switch (kind) {
    case 'file':
    case 'attachment':
      return fileVisualSvg(fileVisual ?? 'file', className);
    case 'dir':
      return wrapStrokeSvg(
        className,
        '<path d="M2.25 4.5A1.5 1.5 0 0 1 3.75 3h2.4l1.35 1.5h4.75a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-7z"/>',
      );
    case 'bot':
      return wrapStrokeSvg(
        className,
        '<rect x="2.75" y="4.5" width="10.5" height="8" rx="2.25"/><path d="M8 2.25v2.25"/><circle cx="6.1" cy="8.5" r="0.75" fill="currentColor" stroke="none"/><circle cx="9.9" cy="8.5" r="0.75" fill="currentColor" stroke="none"/>',
      );
    case 'all':
      return wrapStrokeSvg(
        className,
        '<circle cx="6" cy="5.5" r="2"/><path d="M2.5 12.75c.35-1.9 1.75-3 3.5-3s3.15 1.1 3.5 3"/><circle cx="10.75" cy="6" r="1.5"/><path d="M11.25 9.75c1.15.25 2.05 1.1 2.25 2.5"/>',
      );
    case 'skill':
      return wrapStrokeSvg(
        className,
        '<path d="M8 2.25l1.35 3.65L13 7.25 9.35 8.6 8 12.25 6.65 8.6 3 7.25 6.65 5.9z"/><path d="M12.25 2.5v2M11.25 3.5h2"/>',
      );
    case 'flow':
      return wrapStrokeSvg(
        className,
        '<circle cx="4.5" cy="4.25" r="1.5"/><circle cx="11.5" cy="11.75" r="1.5"/><path d="M6 4.25h2.25a2 2 0 0 1 2 2V9.5"/><path d="M9.5 8.5L10.25 10l1.25-.75"/>',
      );
    case 'session':
      return wrapStrokeSvg(className, '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.25l2.25 1.5"/>');
  }
}

/** Resolves the best static local 16×16 SVG for any classified Markdown inline link. */
export function inlineLinkVisualSvg(classified: ClassifiedInlineLink, className = 'md-link-icon'): string {
  if (classified.githubSubkind) {
    return githubSubkindSvg(classified.githubSubkind, classified.fileVisualKind, className);
  }
  if (classified.kind === 'github_pr') return githubSubkindSvg('pull', undefined, className);
  if (classified.kind === 'github_issue') return githubSubkindSvg('issue', undefined, className);
  if (classified.kind === 'folder') return mentionKindSvg('dir', undefined, className);
  if (classified.kind === 'flow_entity') return mentionKindSvg('flow', undefined, className);
  if (classified.kind === 'mail') {
    return wrapStrokeSvg(
      className,
      '<rect x="2.25" y="3.5" width="11.5" height="9" rx="1.5"/><path d="M2.75 4.5L8 8.4l5.25-3.9"/>',
    );
  }
  if (classified.fileVisualKind) {
    return fileVisualSvg(classified.fileVisualKind, className);
  }
  if (classified.webBrand) {
    return webBrandSvg(classified.webBrand, className);
  }
  return wrapStrokeSvg(
    className,
    '<circle cx="8" cy="8" r="5.75"/><path d="M2.5 8h11M8 2.25A8.8 8.8 0 0 1 10.25 8 8.8 8.8 0 0 1 8 13.75 8.8 8.8 0 0 1 5.75 8 8.8 8.8 0 0 1 8 2.25z"/>',
  );
}
