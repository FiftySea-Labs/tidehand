/**
 * Serialized offscreen Electron renderer for local HTML/Markdown -> PDF export
 * (`docs_render_pdf`) and headless visual self-check screenshots (`html_preview`).
 *
 * Security & runtime invariants:
 * - Zero static Electron module imports or CommonJS require edges so
 *   headless Node servers and unit tests load cleanly without Electron.
 * - Strictly serialized execution via `runSerializedOffscreen` (at most 1 hidden
 *   offscreen `BrowserWindow` active at a time).
 * - Hardened ephemeral session (`sandbox: true`, `contextIsolation: true`,
 *   `nodeIntegration: false`, `webSecurity: true`, non-persistent partition) with
 *   all external network requests, downloads, popups, redirects, and permissions
 *   blocked.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeShareExportMetrics } from '@tidehand/composer-kit';
import { HostError } from '../../shared/host';
import { EphemeralSessionPool, type EphemeralSessionLike } from '../browser/ephemeral-session-pool';
import { redactOutboundText } from '../diagnostics/redact';
import { redactSecretTokens } from './bots/types';
import {
  type BgraTile,
  hasVisibleBgraVariation,
  planShareCaptureTiles,
  SHARE_OFFLINE_CSP,
  SHARE_STAGE_MEASURE_SCRIPT,
  stitchBgraTiles,
} from './share-image-stitch';

type ElectronModule = typeof import('electron');

export type HtmlPdfPageSize = 'A4' | 'Letter' | 'Legal';

export interface HtmlPdfMargins {
  top?: number | string;
  right?: number | string;
  bottom?: number | string;
  left?: number | string;
}

export interface HtmlPdfRenderOptions {
  html: string;
  title?: string;
  pageSize?: HtmlPdfPageSize;
  landscape?: boolean;
  printBackground?: boolean;
  margins?: HtmlPdfMargins;
  signal?: AbortSignal;
}

export interface HtmlPreviewCaptureOptions {
  html: string;
  width?: number;
  appearance?: 'light' | 'dark';
  signal?: AbortSignal;
}

export interface HtmlPreviewCaptureResult {
  pngBuffer: Buffer;
  width: number;
  contentHeight: number;
  clipped: boolean;
  consoleErrors: string[];
  consoleWarnings: string[];
  consoleLogs: string[];
}

export interface ShareHtmlPngOptions {
  html: string;
  width?: number;
  scale?: number;
  appearance?: 'light' | 'dark';
  signal?: AbortSignal;
}

export interface ShareHtmlPngResult {
  pngBuffer: Buffer;
  width: number;
  height: number;
}

export interface HtmlOffscreenRenderer {
  renderHtmlToPdf(opts: HtmlPdfRenderOptions): Promise<Buffer>;
  captureHtmlPreview(opts: HtmlPreviewCaptureOptions): Promise<HtmlPreviewCaptureResult>;
}

export interface ShareHtmlOffscreenRenderer extends HtmlOffscreenRenderer {
  renderShareHtmlToPng(opts: ShareHtmlPngOptions): Promise<ShareHtmlPngResult>;
}

export interface WrapEditorialPrintOptions {
  title?: string;
  pageSize?: HtmlPdfPageSize;
  landscape?: boolean;
  margins?: HtmlPdfMargins;
}

export const DEFAULT_PREVIEW_WIDTH = 728;
export const MIN_PREVIEW_WIDTH = 320;
export const MAX_PREVIEW_WIDTH = 1200;
export const MAX_PREVIEW_PIXELS = 4_000_000;
export const MAX_PREVIEW_DIMENSION = 7500;
export const MAX_CONSOLE_LINES = 30;
export const MAX_CONSOLE_LINE_CHARS = 400;

const OFFSCREEN_RENDER_TIMEOUT_MS = 30_000;
const FONTS_READY_TIMEOUT_MS = 5_000;
const PREVIEW_FONTS_READY_TIMEOUT_MS = 2_000;
const MIN_CAPTURE_HEIGHT = 120;
const OFFSCREEN_ISOLATED_WORLD_ID = 1;

const PDF_OFFLINE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";
const PREVIEW_OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline' data: blob:; script-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:;";

const HAS_STYLE_TAG_RE = /<style\b/i;
const HAS_STYLESHEET_LINK_RE =
  /<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i;
const HAS_AT_PAGE_RULE_RE = /@page\b/i;
const CSS_LENGTH_RE = /^\d+(?:\.\d+)?(?:mm|cm|in|pt|px)$/i;

// ---------------------------------------------------------------------------
// Dynamic Electron Runtime Loader (zero static electron import)
// ---------------------------------------------------------------------------

export function loadElectronRuntime(): ElectronModule | null {
  if (!process.versions.electron) return null;
  try {
    // Use `createRequire` with a non-literal specifier so Electron CJS bundles
    // resolve Electron reliably while headless Node builds carry zero static
    // Electron require dependency.
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const runtimeRequire = createRequire(anchor);
    const specifier = ['elec', 'tron'].join('');
    return runtimeRequire(specifier) as ElectronModule;
  } catch {
    // Electron runtime unavailable in this execution environment.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Serialized Offscreen Mutex Queue (at most 1 offscreen window at a time)
// ---------------------------------------------------------------------------

let offscreenQueue: Promise<void> = Promise.resolve();

export function runSerializedOffscreen<T>(fn: () => Promise<T>): Promise<T> {
  const previous = offscreenQueue;
  let release!: () => void;
  offscreenQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  return previous.then(fn).finally(() => {
    release();
  });
}

// ---------------------------------------------------------------------------
// Zero-Dependency Safe Markdown-to-HTML Renderer
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeLinkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    // Reject malformed or relative non-HTTP/mailto URLs.
    return false;
  }
}

function formatEmphasis(escapedText: string): string {
  let out = escapedText;
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^A-Za-z0-9_])__([^_\n]+?)__(?=$|[^A-Za-z0-9_])/g, '$1<strong>$2</strong>');
  out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  out = out.replace(/\*([^*\n]+?)\*/g, '<em>$1</em>');
  out = out.replace(/(^|[^A-Za-z0-9_])_([^_\n]+?)_(?=$|[^A-Za-z0-9_])/g, '$1<em>$2</em>');
  return out;
}

function renderInlineMarkdown(raw: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000T${idx}\u0000`;
  };

  // 1. Protect inline code spans first so inner markup is escaped literally.
  let working = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

  // 2. Parse Markdown links with strict scheme allowlist (`http:`, `https:`, `mailto:`).
  working = working.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (_m, label: string, rawTarget: string) => {
    const target = rawTarget
      .trim()
      .replace(/\s+(?:"[^"]*"|'[^']*')$/, '')
      .trim();
    const unbracketed = target.startsWith('<') && target.endsWith('>') ? target.slice(1, -1).trim() : target;
    const renderedLabel = formatEmphasis(escapeHtml(label));
    if (!isSafeLinkUrl(unbracketed)) {
      return stash(renderedLabel);
    }
    return stash(`<a href="${escapeHtml(unbracketed)}">${renderedLabel}</a>`);
  });

  // 3. Escape remaining raw HTML, apply emphasis, then restore stashed safe tokens.
  const formatted = formatEmphasis(escapeHtml(working));
  return formatted.replace(/\u0000T(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number.parseInt(idxStr, 10)] ?? '');
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function parseTableAlignments(separatorLine: string): Array<'left' | 'center' | 'right' | undefined> {
  return splitTableRow(separatorLine).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return undefined;
  });
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (!line.trim()) return true;
  if (/^(`{3,}|~{3,})/.test(line.trim())) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (line.includes('|') && index + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[index + 1]!)) return true;
  return false;
}

function renderMarkdownBlocks(markdown: string): string {
  const lines = markdown
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] || '';
      const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const classAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      blocks.push(`<pre><code${classAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(`<h${level}>${renderInlineMarkdown(headingMatch[2]!)}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      blocks.push('<hr>');
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(`<blockquote>${renderMarkdownBlocks(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        bodyRows.push(splitTableRow(lines[i]!));
        i++;
      }
      const alignAttr = (idx: number) => (alignments[idx] ? ` style="text-align:${alignments[idx]}"` : '');
      const thXml = headers.map((cell, idx) => `<th${alignAttr(idx)}>${renderInlineMarkdown(cell)}</th>`).join('');
      const trXml = bodyRows
        .map((row) => {
          const tdXml = headers
            .map((_h, idx) => `<td${alignAttr(idx)}>${renderInlineMarkdown(row[idx] ?? '')}</td>`)
            .join('');
          return `<tr>${tdXml}</tr>`;
        })
        .join('');
      blocks.push(`<table><thead><tr>${thXml}</tr></thead><tbody>${trXml}</tbody></table>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+(.+)$/.test(lines[i]!)) {
        const m = /^\s*[-*+]\s+(.+)$/.exec(lines[i]!)!;
        items.push(`<li>${renderInlineMarkdown(m[1]!)}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+(.+)$/.test(lines[i]!)) {
        const m = /^\s*\d+\.\s+(.+)$/.exec(lines[i]!)!;
        items.push(`<li>${renderInlineMarkdown(m[1]!)}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i++;
    }
    const rendered = paraLines
      .map((pl, idx) => {
        const hardBreak = idx < paraLines.length - 1 && / {2}$/.test(pl);
        return `${renderInlineMarkdown(pl.trimEnd())}${hardBreak ? '<br>' : ''}`;
      })
      .join(' ')
      .replace(/<br> /g, '<br>');
    blocks.push(`<p>${rendered}</p>`);
  }

  return blocks.join('\n');
}

export function renderMarkdownToHtml(markdown: string, title?: string): string {
  const body = renderMarkdownBlocks(markdown);
  const titleTag = title?.trim() ? `<title>${escapeHtml(title.trim())}</title>` : '';
  return `<!doctype html><html><head><meta charset="utf-8">${titleTag}</head><body>${body}</body></html>`;
}

// ---------------------------------------------------------------------------
// Editorial Print CSS Wrapper
// ---------------------------------------------------------------------------

function formatCssMargin(value: number | string | undefined, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return `${value}in`;
  }
  if (typeof value === 'string' && CSS_LENGTH_RE.test(value.trim())) {
    return value.trim();
  }
  return fallback;
}

function buildEditorialPrintCss(options?: WrapEditorialPrintOptions): string {
  const pageSize = options?.pageSize ?? 'A4';
  const orientation = options?.landscape ? ' landscape' : '';
  const top = formatCssMargin(options?.margins?.top, '18mm');
  const right = formatCssMargin(options?.margins?.right, '18mm');
  const bottom = formatCssMargin(options?.margins?.bottom, '20mm');
  const left = formatCssMargin(options?.margins?.left, '18mm');

  return [
    `@page { size: ${pageSize}${orientation}; margin: ${top} ${right} ${bottom} ${left}; }`,
    '*, *::before, *::after { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; color: #181818; background: #ffffff; }',
    'body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; font-size: 10.5pt; line-height: 1.6; -webkit-print-color-adjust: exact; print-color-adjust: exact; }',
    'h1, h2, h3, h4, h5, h6 { color: #111111; font-weight: 600; line-height: 1.3; margin: 1.25em 0 0.5em; break-after: avoid; page-break-after: avoid; }',
    'h1 { font-size: 20pt; margin-top: 0; padding-bottom: 0.3em; border-bottom: 1px solid #e5e5e5; }',
    'h2 { font-size: 15pt; }',
    'h3 { font-size: 12.5pt; }',
    'p { margin: 0 0 0.85em; }',
    'ul, ol { margin: 0 0 0.9em; padding-left: 1.5em; }',
    'li { margin: 0.25em 0; }',
    'blockquote { margin: 0.9em 0; padding: 0.2em 0 0.2em 1em; border-left: 2.5px solid #d4d4d4; color: #4a4a4a; break-inside: avoid; }',
    'code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; background: #f4f4f2; padding: 0.12em 0.35em; border-radius: 4px; }',
    'pre { margin: 0.9em 0; padding: 10pt 12pt; background: #f6f6f4; border: 1px solid #e6e6e3; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; break-inside: avoid; }',
    'pre code { background: transparent; padding: 0; font-size: 8.8pt; line-height: 1.5; }',
    'table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 9.5pt; font-variant-numeric: tabular-nums; }',
    'thead { display: table-header-group; }',
    'tr { break-inside: avoid; page-break-inside: avoid; }',
    'th, td { border: 1px solid #e0e0dc; padding: 6pt 8pt; text-align: left; vertical-align: top; overflow-wrap: break-word; }',
    'th { background: #f5f5f2; font-weight: 600; color: #181818; }',
    'hr { border: none; border-top: 1px solid #e5e5e5; margin: 1.25em 0; }',
    'a { color: #181818; text-decoration: underline; text-underline-offset: 2px; }',
    'img { max-width: 100%; height: auto; }',
  ].join('\n');
}

export function wrapEditorialPrintHtml(
  html: string,
  options?: WrapEditorialPrintOptions,
): { html: string; templateOwnsMargins: boolean } {
  if (HAS_STYLE_TAG_RE.test(html) || HAS_STYLESHEET_LINK_RE.test(html)) {
    return { html, templateOwnsMargins: HAS_AT_PAGE_RULE_RE.test(html) };
  }

  const css = buildEditorialPrintCss(options);
  const safeTitle = options?.title?.trim() ? `<title>${escapeHtml(options.title.trim())}</title>` : '';

  if (/<\/head>/i.test(html)) {
    const titleInsert = safeTitle && !/<title\b/i.test(html) ? safeTitle : '';
    const wrapped = html.replace(/<\/head>/i, () => `${titleInsert}<style>${css}</style></head>`);
    return { html: wrapped, templateOwnsMargins: true };
  }

  if (/<html\b[^>]*>/i.test(html)) {
    const wrapped = html.replace(
      /<html\b[^>]*>/i,
      (match) => `${match}<head><meta charset="utf-8">${safeTitle}<style>${css}</style></head>`,
    );
    return { html: wrapped, templateOwnsMargins: true };
  }

  const wrapped = `<!doctype html><html><head><meta charset="utf-8">${safeTitle}<style>${css}</style></head><body>${html}</body></html>`;
  return { html: wrapped, templateOwnsMargins: true };
}

// ---------------------------------------------------------------------------
// Network Lock & Console Sanitization Helpers
// ---------------------------------------------------------------------------

export function isAllowedOffscreenRequestUrl(
  url: string,
  resourceType: string | undefined,
  entryFileUrl: string,
): boolean {
  if (url === entryFileUrl && resourceType === 'mainFrame') return true;
  const lower = url.toLowerCase();
  return lower.startsWith('data:') || lower.startsWith('blob:') || lower.startsWith('about:');
}

export function computePreviewResizeTarget(width: number, height: number): { width: number; height: number } | null {
  if (width <= 0 || height <= 0) return null;
  const pixels = width * height;
  const maxDim = Math.max(width, height);
  if (pixels <= MAX_PREVIEW_PIXELS && maxDim <= MAX_PREVIEW_DIMENSION) return null;
  const scale = Math.min(Math.sqrt(MAX_PREVIEW_PIXELS / pixels), MAX_PREVIEW_DIMENSION / maxDim);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

function injectOfflineCspMeta(html: string, csp: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}${metaTag}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${metaTag}</head>`);
  }
  return `${metaTag}${html}`;
}

export function sanitizeConsoleLine(raw: string): string {
  const redacted = redactOutboundText(redactSecretTokens(raw)).replace(/\s+/g, ' ').trim();
  if (redacted.length <= MAX_CONSOLE_LINE_CHARS) return redacted;
  return `${redacted.slice(0, MAX_CONSOLE_LINE_CHARS - 1)}…`;
}

export function sanitizeConsoleLines(lines: readonly string[], remainingBudget = MAX_CONSOLE_LINES): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (out.length >= remainingBudget) break;
    const clean = sanitizeConsoleLine(line);
    if (clean) out.push(clean);
  }
  return out;
}

function toNumericMarginInches(value: number | string | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const m = /^(\d+(?:\.\d+)?)(mm|cm|in|pt|px)$/i.exec(value.trim());
    if (m) {
      const n = Number.parseFloat(m[1]!);
      const unit = m[2]!.toLowerCase();
      if (unit === 'in') return n;
      if (unit === 'cm') return n / 2.54;
      if (unit === 'mm') return n / 25.4;
      if (unit === 'pt') return n / 72;
      if (unit === 'px') return n / 96;
    }
  }
  return fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Electron Offscreen Renderer Implementation
// ---------------------------------------------------------------------------

interface OffscreenSessionHandle {
  win: Electron.BrowserWindow;
  ses: Electron.Session;
  entryFileUrl: string;
  tempDir: string;
  consoleErrors: string[];
  consoleWarnings: string[];
  consoleLogs: string[];
  debuggerAttached: boolean;
  cleanup: () => void;
}

const offscreenSessionPools = new WeakMap<object, EphemeralSessionPool<Electron.Session>>();

function getOffscreenSessionPool(electronSession: ElectronModule['session']): EphemeralSessionPool<Electron.Session> {
  let pool = offscreenSessionPools.get(electronSession);
  if (!pool) {
    pool = new EphemeralSessionPool<Electron.Session>({ prefix: 'temp:th-offscreen', maxIdle: 2 });
    offscreenSessionPools.set(electronSession, pool);
  }
  return pool;
}

function createOffscreenWindowHandle(
  electron: ElectronModule,
  htmlContent: string,
  options: {
    width: number;
    height: number;
    appearance: 'light' | 'dark';
    captureConsole: boolean;
    cspOverride?: string;
  },
): OffscreenSessionHandle {
  const csp = options.cspOverride ?? (options.captureConsole ? PREVIEW_OFFLINE_CSP : PDF_OFFLINE_CSP);
  const tempDir = mkdtempSync(join(tmpdir(), 'th-offscreen-'));
  const entryPath = join(tempDir, 'index.html');
  writeFileSync(entryPath, injectOfflineCspMeta(htmlContent, csp), 'utf8');
  const entryFileUrl = pathToFileURL(entryPath).href;

  const sessionPool = getOffscreenSessionPool(electron.session);
  const leased = sessionPool.acquire({
    fromPartition: (name, opts) => electron.session.fromPartition(name, opts) as unknown as EphemeralSessionLike,
  });
  const partition = leased.partition;
  const ses = leased.session;

  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const onWillDownload = (event: Electron.Event) => {
    event.preventDefault();
  };
  ses.on('will-download', onWillDownload);
  ses.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isAllowedOffscreenRequestUrl(details.url, details.resourceType, entryFileUrl);
    callback({ cancel: !allowed });
  });
  const hasHeadersReceived = typeof ses.webRequest.onHeadersReceived === 'function';
  if (hasHeadersReceived) {
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [csp],
        },
      });
    });
  }

  const win = new electron.BrowserWindow({
    width: options.width,
    height: options.height,
    show: false,
    skipTaskbar: true,
    paintWhenInitiallyHidden: true,
    useContentSize: true,
    enableLargerThanScreen: true,
    backgroundColor: options.appearance === 'dark' ? '#1c1b1a' : '#ffffff',
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
    },
  });

  if (typeof win.webContents.setWebRTCIPHandlingPolicy === 'function') {
    win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== entryFileUrl) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event) => {
    event.preventDefault();
  });

  const consoleErrors: string[] = [];
  const consoleWarnings: string[] = [];
  const consoleLogs: string[] = [];
  let totalConsoleLines = 0;

  if (options.captureConsole) {
    win.webContents.on('console-message', (event, legacyLevel, legacyMessage) => {
      if (totalConsoleLines >= MAX_CONSOLE_LINES) return;
      const rawMessage =
        typeof event.message === 'string' ? event.message : typeof legacyMessage === 'string' ? legacyMessage : '';
      const clean = sanitizeConsoleLine(rawMessage);
      if (!clean) return;
      totalConsoleLines++;
      const level =
        typeof event.level === 'string'
          ? event.level
          : legacyLevel === 3
            ? 'error'
            : legacyLevel === 2
              ? 'warning'
              : 'info';
      if (level === 'error') consoleErrors.push(clean);
      else if (level === 'warning') consoleWarnings.push(clean);
      else consoleLogs.push(clean);
    });
  }

  const handle: OffscreenSessionHandle = {
    win,
    ses,
    entryFileUrl,
    tempDir,
    consoleErrors,
    consoleWarnings,
    consoleLogs,
    debuggerAttached: false,
    cleanup: () => {
      try {
        ses.webRequest.onBeforeRequest(null);
      } catch {
        // Best-effort network hook cleanup.
      }
      if (hasHeadersReceived) {
        try {
          ses.webRequest.onHeadersReceived(null);
        } catch {
          // Best-effort response-header hook cleanup.
        }
      }
      try {
        ses.removeListener('will-download', onWillDownload);
      } catch {
        // Best-effort session listener cleanup.
      }
      let wc: Electron.WebContents | undefined;
      try {
        if (!win.isDestroyed()) wc = win.webContents;
      } catch {
        // Ignore webContents access failures on already-destroyed windows.
      }
      if (handle.debuggerAttached) {
        try {
          if (wc && !win.isDestroyed() && wc.debugger.isAttached()) {
            wc.debugger.detach();
          }
        } catch {
          // Best-effort debugger detach.
        }
        handle.debuggerAttached = false;
      }
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // Best-effort offscreen BrowserWindow disposal.
      }
      try {
        void sessionPool
          .release(ses, {
            closingPages: wc ? [wc] : [],
            getAllWebContents:
              typeof electron.webContents?.getAllWebContents === 'function'
                ? () => electron.webContents.getAllWebContents()
                : undefined,
          })
          .catch(() => {});
      } catch {
        // Best-effort session pool release.
      }
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp directory cleanup.
      }
    },
  };

  return handle;
}

async function evalInIsolatedWorld<T = unknown>(webContents: Electron.WebContents, code: string): Promise<T> {
  if (typeof webContents.executeJavaScriptInIsolatedWorld === 'function') {
    return (await webContents.executeJavaScriptInIsolatedWorld(OFFSCREEN_ISOLATED_WORLD_ID, [{ code }], true)) as T;
  }
  return (await webContents.executeJavaScript(code, true)) as T;
}

async function runWithOffscreenGuards<T>(
  win: Electron.BrowserWindow,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onFailLoad:
    | ((
        event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => void)
    | undefined;
  let onGone: ((event: Electron.Event, details: Electron.RenderProcessGoneDetails) => void) | undefined;
  let onAbort: (() => void) | undefined;

  const guardPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new HostError('TOOL_TIMEOUT', { message: `Offscreen render timed out after ${timeoutMs}ms.` }));
    }, timeoutMs);
    timer.unref?.();

    onFailLoad = (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      // Ignore subframe failures (e.g., offline blocked iframes) and aborted loads (ERR_ABORTED = -3).
      if (isMainFrame === false || errorCode === -3) return;
      const safeDescription = redactOutboundText(String(errorDescription ?? '')).slice(0, 300);
      reject(
        new HostError('RENDER_FAILED', {
          message: `Offscreen page failed to load (${errorCode}): ${safeDescription}`,
        }),
      );
    };
    win.webContents.on('did-fail-load', onFailLoad);

    onGone = (_event, details) => {
      const safeReason = redactOutboundText(String(details?.reason ?? 'unknown')).slice(0, 200);
      reject(
        new HostError('RENDER_FAILED', {
          message: `Offscreen renderer terminated unexpectedly (${safeReason}).`,
        }),
      );
    };
    win.webContents.on('render-process-gone', onGone);

    if (signal) {
      onAbort = () => reject(new HostError('EXECUTION_CANCELLED'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([task(), guardPromise]);
  } catch (error) {
    if (error instanceof HostError) throw error;
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new HostError('RENDER_FAILED', {
      message: redactOutboundText(rawMsg).slice(0, 400),
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (onFailLoad && !win.isDestroyed()) win.webContents.removeListener('did-fail-load', onFailLoad);
    if (onGone && !win.isDestroyed()) win.webContents.removeListener('render-process-gone', onGone);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function requireElectronRuntime(loadRuntime: () => ElectronModule | null): ElectronModule {
  const electron = loadRuntime();
  if (!electron) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      message: 'Offscreen HTML/PDF rendering requires the Desktop runtime.',
    });
  }
  return electron;
}

export function createElectronOffscreenRenderer(
  loadRuntime: () => ElectronModule | null = loadElectronRuntime,
): ShareHtmlOffscreenRenderer {
  return {
    async renderHtmlToPdf(opts: HtmlPdfRenderOptions): Promise<Buffer> {
      const electron = requireElectronRuntime(loadRuntime);
      return runSerializedOffscreen(async () => {
        const { html, templateOwnsMargins } = wrapEditorialPrintHtml(opts.html, {
          title: opts.title,
          pageSize: opts.pageSize,
          landscape: opts.landscape,
          margins: opts.margins,
        });
        const handle = createOffscreenWindowHandle(electron, html, {
          width: 1024,
          height: 768,
          appearance: 'light',
          captureConsole: false,
        });

        try {
          return await runWithOffscreenGuards(handle.win, OFFSCREEN_RENDER_TIMEOUT_MS, opts.signal, async () => {
            await handle.win.loadURL(handle.entryFileUrl);
            await Promise.race([
              evalInIsolatedWorld(
                handle.win.webContents,
                'document.fonts ? document.fonts.ready.then(() => true) : true',
              ).catch(() => false),
              delay(FONTS_READY_TIMEOUT_MS),
            ]);

            const margins = templateOwnsMargins
              ? { top: 0, right: 0, bottom: 0, left: 0 }
              : {
                  top: toNumericMarginInches(opts.margins?.top, 0.5),
                  right: toNumericMarginInches(opts.margins?.right, 0.5),
                  bottom: toNumericMarginInches(opts.margins?.bottom, 0.5),
                  left: toNumericMarginInches(opts.margins?.left, 0.5),
                };

            const pdfBytes = await handle.win.webContents.printToPDF({
              pageSize: opts.pageSize ?? 'A4',
              landscape: opts.landscape ?? false,
              printBackground: opts.printBackground ?? true,
              preferCSSPageSize: true,
              margins,
            });
            return Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);
          });
        } finally {
          handle.cleanup();
        }
      });
    },

    async captureHtmlPreview(opts: HtmlPreviewCaptureOptions): Promise<HtmlPreviewCaptureResult> {
      const electron = requireElectronRuntime(loadRuntime);
      const width = Math.max(
        MIN_PREVIEW_WIDTH,
        Math.min(MAX_PREVIEW_WIDTH, Math.round(opts.width ?? DEFAULT_PREVIEW_WIDTH)),
      );
      const appearance: 'light' | 'dark' = opts.appearance === 'dark' ? 'dark' : 'light';

      return runSerializedOffscreen(async () => {
        const handle = createOffscreenWindowHandle(electron, opts.html, {
          width,
          height: 600,
          appearance,
          captureConsole: true,
        });

        try {
          return await runWithOffscreenGuards(handle.win, OFFSCREEN_RENDER_TIMEOUT_MS, opts.signal, async () => {
            try {
              handle.win.webContents.debugger.attach('1.3');
              handle.debuggerAttached = true;
              await handle.win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
                features: [{ name: 'prefers-color-scheme', value: appearance }],
              });
            } catch {
              // Proceed without CDP color-scheme emulation if debugger attachment is unavailable.
            }

            await handle.win.loadURL(handle.entryFileUrl);
            await Promise.race([
              evalInIsolatedWorld(
                handle.win.webContents,
                'document.fonts ? document.fonts.ready.then(() => true) : true',
              ).catch(() => false),
              delay(PREVIEW_FONTS_READY_TIMEOUT_MS),
            ]);

            // Settle layout across two animation frames plus a brief timer tick.
            await evalInIsolatedWorld(
              handle.win.webContents,
              'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))))',
            );

            const measuredRaw = await evalInIsolatedWorld<unknown>(
              handle.win.webContents,
              'Math.ceil(Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0, 120))',
            );
            const measuredHeight =
              typeof measuredRaw === 'number' && Number.isFinite(measuredRaw) && measuredRaw > 0
                ? Math.ceil(measuredRaw)
                : MIN_CAPTURE_HEIGHT;

            const maxHeight = Math.max(MIN_CAPTURE_HEIGHT, Math.floor(MAX_PREVIEW_PIXELS / width));
            const clipped = measuredHeight > maxHeight;
            const contentHeight = Math.min(Math.max(MIN_CAPTURE_HEIGHT, measuredHeight), maxHeight);

            handle.win.setContentSize(width, contentHeight);
            await evalInIsolatedWorld(
              handle.win.webContents,
              'new Promise((r) => requestAnimationFrame(() => setTimeout(r, 25)))',
            );

            const capturedImg = await handle.win.webContents.capturePage({
              x: 0,
              y: 0,
              width,
              height: contentHeight,
            });
            const physicalSize = capturedImg.getSize();
            const resizeTarget = computePreviewResizeTarget(physicalSize.width, physicalSize.height);
            const finalImg = resizeTarget
              ? capturedImg.resize({
                  width: resizeTarget.width,
                  height: resizeTarget.height,
                  quality: 'good',
                })
              : capturedImg;
            const pngBuffer = finalImg.toPNG();

            return {
              pngBuffer,
              width,
              contentHeight,
              clipped,
              consoleErrors: [...handle.consoleErrors],
              consoleWarnings: [...handle.consoleWarnings],
              consoleLogs: [...handle.consoleLogs],
            };
          });
        } finally {
          handle.cleanup();
        }
      });
    },

    async renderShareHtmlToPng(opts: ShareHtmlPngOptions): Promise<ShareHtmlPngResult> {
      const electron = requireElectronRuntime(loadRuntime);
      const requestedWidth = Math.max(320, Math.min(720, Math.round(opts.width ?? 560)));
      const requestedScale = Math.max(1, Math.min(3, Number.isFinite(opts.scale) ? (opts.scale ?? 2) : 2));
      const appearance: 'light' | 'dark' = opts.appearance === 'dark' ? 'dark' : 'light';

      return runSerializedOffscreen(async () => {
        const handle = createOffscreenWindowHandle(electron, opts.html, {
          width: requestedWidth,
          height: 800,
          appearance,
          captureConsole: false,
          cspOverride: SHARE_OFFLINE_CSP,
        });

        try {
          return await runWithOffscreenGuards(handle.win, OFFSCREEN_RENDER_TIMEOUT_MS, opts.signal, async () => {
            await handle.win.loadURL(handle.entryFileUrl);
            const measured = await evalInIsolatedWorld<{ width: number; height: number; background: string }>(
              handle.win.webContents,
              SHARE_STAGE_MEASURE_SCRIPT,
            );
            const stageWidth = Math.max(320, Math.min(720, Math.ceil(measured?.width || requestedWidth)));
            const stageHeight = Math.max(MIN_CAPTURE_HEIGHT, Math.ceil(measured?.height || MIN_CAPTURE_HEIGHT));
            const metrics = computeShareExportMetrics(stageWidth, stageHeight, requestedScale);
            if (metrics.sourceTooLarge) {
              throw new HostError('SHARE_CONTENT_TOO_LARGE');
            }

            const tiles = planShareCaptureTiles(stageHeight);
            const viewportH = Math.min(stageHeight, 1200);
            let useCdp = false;
            try {
              handle.win.webContents.debugger.attach('1.3');
              handle.debuggerAttached = true;
              await handle.win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
                width: stageWidth,
                height: viewportH,
                deviceScaleFactor: metrics.effectiveScale,
                mobile: false,
              });
              try {
                await handle.win.webContents.debugger.sendCommand('Emulation.setScrollbarsHidden', { hidden: true });
              } catch {
                // Best-effort scrollbar hiding; CSS already hides scrollbars on html/body.
              }
              useCdp = true;
            } catch {
              useCdp = false;
            }

            const assertActive = () => {
              if (opts.signal?.aborted) throw new HostError('EXECUTION_CANCELLED');
              if (handle.win.isDestroyed()) {
                throw new HostError('RENDER_FAILED', { message: 'Offscreen window destroyed during capture.' });
              }
            };

            const pngTiles: Buffer[] = [];
            if (useCdp) {
              for (const tile of tiles) {
                assertActive();
                const shot = (await handle.win.webContents.debugger.sendCommand('Page.captureScreenshot', {
                  format: 'png',
                  fromSurface: true,
                  captureBeyondViewport: true,
                  clip: {
                    x: 0,
                    y: tile.y,
                    width: stageWidth,
                    height: tile.height,
                    scale: 1,
                  },
                })) as { data?: string };
                if (!shot?.data) {
                  throw new HostError('RENDER_FAILED', { message: 'Offscreen CDP screenshot returned empty data.' });
                }
                pngTiles.push(Buffer.from(shot.data, 'base64'));
              }
            } else {
              // Fixed viewport height + scrolled rect capture avoids OS minimum-window-height clamping
              // on short tail tiles and enforces `metrics.effectiveScale` via bounded tile resizing.
              handle.win.setContentSize(stageWidth, viewportH);
              const maxScrollY = Math.max(0, stageHeight - viewportH);
              for (const tile of tiles) {
                assertActive();
                const targetScrollY = Math.min(tile.y, maxScrollY);
                const rectY = tile.y - targetScrollY;
                await evalInIsolatedWorld(
                  handle.win.webContents,
                  `window.scrollTo(0, ${targetScrollY}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 25))))`,
                );
                assertActive();
                let captured = await handle.win.webContents.capturePage({
                  x: 0,
                  y: rectY,
                  width: stageWidth,
                  height: tile.height,
                });
                const targetTileW = metrics.outWidth;
                const targetTileH = Math.max(1, Math.round(tile.height * metrics.effectiveScale));
                const capSize = captured.getSize();
                if (capSize.width > targetTileW || capSize.height > targetTileH) {
                  captured = captured.resize({
                    width: targetTileW,
                    height: targetTileH,
                    quality: 'good',
                  });
                }
                pngTiles.push(captured.toPNG());
              }
            }

            assertActive();
            if (pngTiles.length === 1) {
              const singlePng = pngTiles[0]!;
              const img = electron.nativeImage.createFromBuffer(singlePng);
              const size = img.getSize();
              const bitmap = img.toBitmap();
              if (size.width <= 0 || size.height <= 0 || !hasVisibleBgraVariation(bitmap, size.width, size.height)) {
                throw new HostError('RENDER_FAILED', { message: 'Captured share image was blank.' });
              }
              return { pngBuffer: singlePng, width: size.width, height: size.height };
            }

            const bgraTiles: BgraTile[] = pngTiles.map((buf) => {
              const img = electron.nativeImage.createFromBuffer(buf);
              const size = img.getSize();
              return { bitmap: img.toBitmap(), width: size.width, height: size.height };
            });
            const stitched = stitchBgraTiles(bgraTiles);
            if (!hasVisibleBgraVariation(stitched.bitmap, stitched.width, stitched.height)) {
              throw new HostError('RENDER_FAILED', { message: 'Stitched share image was blank.' });
            }
            const finalImg = electron.nativeImage.createFromBitmap(stitched.bitmap, {
              width: stitched.width,
              height: stitched.height,
            });
            return {
              pngBuffer: finalImg.toPNG(),
              width: stitched.width,
              height: stitched.height,
            };
          });
        } finally {
          handle.cleanup();
        }
      });
    },
  };
}
