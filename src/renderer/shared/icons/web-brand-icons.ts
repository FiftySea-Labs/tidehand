/**
 * Pure local inline SVG registry for Desktop Markdown links and atomic composer chips.
 *
 * - Zero remote favicon egress: every website brand mark, GitHub subtype glyph,
 *   12-kind file visual glyph, and `@` mention glyph is rendered locally using
 *   monochrome/semantic `currentColor` paths that adapt cleanly across Light,
 *   Dark, and High Contrast themes.
 * - Keeps all SVG markup strictly static and parameter-free to prevent XSS.
 */

import type {
  ClassifiedInlineLink,
  FileVisualKind,
  GithubLinkSubkind,
  MentionKind,
  WebBrandKind,
} from '@tidehand/composer-kit';
import type { IconName } from '../../ui/icons';

const STROKE_ATTRS =
  'viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const FILL_ATTRS = 'viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true"';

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
      return 'user';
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

function wrapFillSvg(className: string, body: string): string {
  return `<svg class="${className}" ${FILL_ATTRS}>${body}</svg>`;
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
 * Designed for optical clarity at 13px–14px in both Light and Dark themes.
 */
export function webBrandSvg(brand: WebBrandKind, className = 'md-link-icon'): string {
  switch (brand) {
    case 'notion':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.25"/><path d="M5.5 11V5l5 6V5"/>',
      );
    case 'feishu':
      return wrapStrokeSvg(
        className,
        '<path d="M3.25 4.25L12.75 2.75 9.25 13.25 6.75 9.25z"/><path d="M6.75 9.25l6-6.5"/>',
      );
    case 'google_docs':
      return wrapStrokeSvg(
        className,
        '<path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M5.5 7.25h5M5.5 9.5h5M5.5 11.75h3"/>',
      );
    case 'google_sheets':
      return wrapStrokeSvg(
        className,
        '<rect x="2.5" y="2.5" width="11" height="11" rx="1.75"/><path d="M2.5 6.25h11M2.5 9.75h11M6.75 6.25v7.25"/>',
      );
    case 'google_slides':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="3" width="11.5" height="10" rx="1.75"/><rect x="4.75" y="5.5" width="6.5" height="5" rx="0.75"/>',
      );
    case 'google_drive':
      return wrapStrokeSvg(
        className,
        '<path d="M5.75 2.75h4.5l3.5 6.25-2.25 3.75h-7L2.25 9z"/><path d="M5.75 2.75L10.25 12.75M2.25 9h11.5"/>',
      );
    case 'google_calendar':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="3.25" width="11.5" height="10.25" rx="1.75"/><path d="M2.25 6.5h11.5M5.5 2v2.25M10.5 2v2.25M6.25 9.75h3.5"/>',
      );
    case 'gmail':
      return wrapStrokeSvg(
        className,
        '<rect x="2" y="3.5" width="12" height="9" rx="1.5"/><path d="M2.5 4.25L8 8.5l5.5-4.25"/>',
      );
    case 'yuque':
      return wrapStrokeSvg(
        className,
        '<path d="M4 12.5c1.5-5.5 4.5-8.5 8.75-9.25-.5 4.5-3.25 7.5-7.75 8.75"/><path d="M4.25 12.25l3.25-3.25"/>',
      );
    case 'dingtalk':
      return wrapStrokeSvg(
        className,
        '<circle cx="8" cy="8" r="5.75"/><path d="M6.25 5.25l4.5 1.75-2.5 2h2l-3.25 3.25.75-2.5h-1.75z"/>',
      );
    case 'confluence':
      return wrapStrokeSvg(
        className,
        '<path d="M3 10.75c2.25-1.5 4.5-1.5 7 0l2.5 1.5M13 5.25c-2.25 1.5-4.5 1.5-7 0L3.5 3.75"/>',
      );
    case 'github':
      return wrapFillSvg(
        className,
        '<path fill-rule="evenodd" clip-rule="evenodd" d="M8 1.75a6.25 6.25 0 0 0-1.98 12.18c.31.06.43-.14.43-.3v-1.1c-1.74.38-2.1-.84-2.1-.84-.28-.72-.7-.91-.7-.91-.57-.39.04-.38.04-.38.63.04.96.65.96.65.56.96 1.47.68 1.83.52.06-.41.22-.68.4-.84-1.39-.16-2.85-.7-2.85-3.1 0-.68.24-1.24.65-1.68-.07-.16-.28-.8.06-1.66 0 0 .53-.17 1.72.64a6 6 0 0 1 3.14 0c1.19-.81 1.72-.64 1.72-.64.34.86.13 1.5.06 1.66.41.44.65 1 .65 1.68 0 2.41-1.46 2.94-2.86 3.1.23.2.43.58.43 1.17v1.73c0 .16.12.36.43.3A6.25 6.25 0 0 0 8 1.75Z"/>',
      );
    case 'gitlab':
      return wrapStrokeSvg(className, '<path d="M8 13.5L2.5 9.25 4.25 3l1.75 4.5h4L11.75 3 13.5 9.25z"/>');
    case 'linear':
      return wrapStrokeSvg(
        className,
        '<circle cx="8" cy="8" r="5.75"/><path d="M3.4 9.6l3 3M2.8 7.2l6 6M4.7 4.7l6.6 6.6"/>',
      );
    case 'jira':
      return wrapStrokeSvg(
        className,
        '<path d="M8 2.25L13.25 7.5 8 12.75 2.75 7.5z"/><path d="M5.5 7.5L8 10l2.5-2.5"/>',
      );
    case 'figma':
      return wrapStrokeSvg(
        className,
        '<path d="M6.25 2.25h3.5a1.75 1.75 0 0 1 0 3.5h-3.5a1.75 1.75 0 0 1 0-3.5zM6.25 5.75H8v3.5H6.25a1.75 1.75 0 0 1 0-3.5zM6.25 9.25H8v1.75a1.75 1.75 0 1 1-1.75-1.75z"/><circle cx="9.75" cy="7.5" r="1.75"/>',
      );
    case 'vercel':
      return wrapFillSvg(className, '<path d="M8 2.5L14 13H2L8 2.5z"/>');
    case 'cloudflare':
      return wrapStrokeSvg(
        className,
        '<path d="M4.25 11.75h7.75a2.25 2.25 0 0 0 .35-4.47A3.5 3.5 0 0 0 5.6 6.1a2.75 2.75 0 0 0-1.35 5.65z"/>',
      );
    case 'huggingface':
      return wrapStrokeSvg(
        className,
        '<circle cx="8" cy="8" r="5.75"/><circle cx="6.1" cy="6.8" r="0.65" fill="currentColor" stroke="none"/><circle cx="9.9" cy="6.8" r="0.65" fill="currentColor" stroke="none"/><path d="M5.75 9.5c.6.9 1.35 1.35 2.25 1.35s1.65-.45 2.25-1.35"/>',
      );
    case 'sentry':
      return wrapStrokeSvg(
        className,
        '<path d="M8 2.5L13.5 12h-2.4M8 2.5L5.25 7.25M3.5 10.25L2.5 12h5.25c0-2-1.15-3.8-2.9-4.7"/>',
      );
    case 'stackoverflow':
      return wrapStrokeSvg(
        className,
        '<path d="M3.25 9.75v3.5h9.5v-3.5M5.25 11.25h5.5M5.5 8.75l5.35.9M6.25 6.3l5 1.95M7.5 4l4.2 3.25"/>',
      );
    case 'npm':
      return wrapStrokeSvg(
        className,
        '<rect x="2" y="4.25" width="12" height="7.5" rx="1.25"/><path d="M5.25 11.75V7h2v4.75M9.5 7v2.75"/>',
      );
    case 'pypi':
      return wrapStrokeSvg(
        className,
        '<path d="M8 2L13 4.75v6.5L8 14l-5-2.75v-6.5z"/><path d="M8 8l5-3.25M8 8L3 4.75M8 8v6"/>',
      );
    case 'slack':
      return wrapStrokeSvg(className, '<path d="M6.25 2.75v10.5M9.75 2.75v10.5M2.75 6.25h10.5M2.75 9.75h10.5"/>');
    case 'discord':
      return wrapStrokeSvg(
        className,
        '<path d="M4.2 4.2c2.4-.9 5.2-.9 7.6 0 .8 2.1 1.2 4.4 1.1 6.7-1.1.8-2.2 1.2-3.4 1.4l-.6-1.1M11.8 4.2M4.2 4.2c-.8 2.1-1.2 4.4-1.1 6.7 1.1.8 2.2 1.2 3.4 1.4l.6-1.1"/><circle cx="6.1" cy="8.4" r="0.8" fill="currentColor" stroke="none"/><circle cx="9.9" cy="8.4" r="0.8" fill="currentColor" stroke="none"/>',
      );
    case 'x':
      return wrapStrokeSvg(className, '<path d="M3 2.75L13 13.25M13 2.75L3 13.25"/>');
    case 'youtube':
      return wrapStrokeSvg(
        className,
        '<rect x="1.75" y="3.5" width="12.5" height="9" rx="2.5"/><path d="M6.75 6.25L10.5 8l-3.75 1.75z" fill="currentColor" stroke="none"/>',
      );
    case 'bilibili':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="4.5" width="11.5" height="8.5" rx="2"/><path d="M5.5 2.5L7 4.5M10.5 2.5L9 4.5M6 8v1.5M10 8v1.5"/>',
      );
    case 'wechat_mp':
      return wrapStrokeSvg(
        className,
        '<path d="M6.5 11.25c-2.5 0-4.25-1.6-4.25-3.65S4 3.95 6.5 3.95s4.25 1.6 4.25 3.65c0 .75-.25 1.45-.7 2.05l.6 1.7-1.75-.6c-.7.3-1.5.5-2.4.5z"/><circle cx="5.2" cy="7.2" r="0.65" fill="currentColor" stroke="none"/><circle cx="7.8" cy="7.2" r="0.65" fill="currentColor" stroke="none"/>',
      );
    case 'zhihu':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path d="M5.25 5.5h5.5l-5.5 5h5.5"/>',
      );
    case 'xiaohongshu':
      return wrapStrokeSvg(
        className,
        '<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path d="M5.25 6h5.5M5.25 8.5h5.5M5.25 11h3.5"/>',
      );
    case 'reddit':
      return wrapStrokeSvg(
        className,
        '<circle cx="8" cy="9.25" r="4.25"/><path d="M8 5l.9-2.25 2.35.5"/><circle cx="12" cy="3.5" r="0.8"/><circle cx="6.5" cy="9" r="0.65" fill="currentColor" stroke="none"/><circle cx="9.5" cy="9" r="0.65" fill="currentColor" stroke="none"/>',
      );
    case 'arxiv':
      return wrapStrokeSvg(className, '<path d="M4.25 12.75L11.75 3.25M4.25 3.25L11.75 12.75M6 3.25h4"/>');
    case 'wikipedia':
      return wrapStrokeSvg(className, '<path d="M2.25 4.25L5.25 12l2.75-6 2.75 6 3-7.75"/>');
  }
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
