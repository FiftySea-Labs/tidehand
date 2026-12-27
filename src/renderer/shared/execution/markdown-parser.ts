import {
  blockChatMath,
  chatMathBlockStart,
  chatMathStart,
  classifyInlineLink,
  classifyLocalImageHref,
  getFileVisualKind,
  inlineChatMath,
  isStaticSvgMarkup,
  parseMentionTokens,
  parsePdfPageCitations,
  resolveLinkFaviconTarget,
  scanMarkdownFences,
  slugifyMarkdownHeading,
  type MentionKind,
} from '@tidehand/composer-kit';
import { Marked, type Token, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import katex from 'katex';
import { inlineLinkVisualSvg, mentionKindSvg } from '../icons/web-brand-icons';
import { isFaviconOriginFailed, onFaviconOriginFailed } from './link-favicon-runtime';
import { extractRemoteImageHost, isExternalRemoteImageUrl } from './RemoteImageGate';
import { computeDesktopTableLayout, type TableAlign } from './markdown-table-layout';

export type ContentSegment =
  | { key: string; kind: 'markdown'; text: string }
  | {
      key: string;
      kind: 'table';
      raw: string;
      headers: string[];
      rows: string[][];
      align: TableAlign[];
    }
  | { key: string; kind: 'code'; lang: string; code: string }
  | { key: string; kind: 'mermaid'; code: string }
  | { key: string; kind: 'chart'; code: string }
  | { key: string; kind: 'a2ui'; code: string; index: number }
  | {
      key: string;
      kind: 'html_artifact';
      lang: 'html' | 'svg';
      code: string;
      defaultView: 'preview' | 'code';
      index: number;
    };

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeHref(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Renders a validated LaTeX expression via KaTeX in strict error mode,
 * gracefully falling back to the escaped literal raw source if parsing fails.
 */
function renderKatexSafe(tex: string, raw: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: true,
      trust: false,
      strict: 'ignore',
    });
  } catch {
    return escapeHtml(raw);
  }
}

const REMOTE_IMAGE_LOAD_LABEL_TOKEN = '__TIDEHAND_REMOTE_IMG_LOAD_LABEL__';

function renderStructuredMentionHtml(kind: MentionKind, id: string, label: string): string {
  const fileVisual =
    kind === 'attachment'
      ? getFileVisualKind({ name: label || id })
      : kind === 'file'
        ? getFileVisualKind({ name: id || label })
        : undefined;
  const iconSvg = mentionKindSvg(kind, fileVisual, 'md-link-icon');
  const display = kind === 'all' ? '@all' : `@${label}`;
  const titleAttr = id && id !== label && kind !== 'all' ? ` title="${escapeHtml(id)}"` : '';
  const interactive = (kind === 'file' || kind === 'dir' || kind === 'flow' || kind === 'bot') && Boolean(id);
  const dataAttrs =
    (kind === 'file' || kind === 'dir') && id
      ? ` role="link" tabindex="0" data-copy-path="${escapeHtml(id)}"`
      : kind === 'flow' && id
        ? ` role="link" tabindex="0" data-internal-route="${escapeHtml(`flows/${id}`)}"`
        : kind === 'bot' && id
          ? ` role="link" tabindex="0" data-internal-route="${escapeHtml(`bots/${id}`)}"`
          : '';
  const fileClass = fileVisual ? ` is-file-${fileVisual}` : '';
  const interactiveClass = interactive ? ' is-interactive' : '';
  return `<span class="mention-chip mention-chip-${kind} is-${kind}${fileClass}${interactiveClass}" data-mention-kind="${kind}"${dataAttrs}${titleAttr}>${iconSvg}<span class="mention-chip-label">${escapeHtml(display)}</span></span>`;
}

/**
 * Extracts structured `@[Label](kind:id)` mention tokens outside inline code spans
 * so assistant/quoted Markdown prose renders matching clipboard-safe typed chips.
 */
function renderMentionPlaceholders(source: string): { text: string; tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  if (!source.includes('@[')) return { text: source, tokens };
  let mentionPrefix = 'TIDEHANDMENTION';
  while (source.includes(mentionPrefix)) mentionPrefix += 'X';
  let codePrefix = 'TIDEHANDMCODE';
  while (source.includes(codePrefix)) codePrefix += 'X';
  const codeSpans: string[] = [];
  let text = source.replace(/`+[^`\n]+`+/g, (match) => {
    const idx = codeSpans.push(match) - 1;
    return `${codePrefix}${idx}END`;
  });
  const parsed = parseMentionTokens(text);
  if (parsed.length > 0) {
    let out = '';
    let cursor = 0;
    let seq = 0;
    for (const tok of parsed) {
      if (tok.start > cursor) out += text.slice(cursor, tok.start);
      const key = `${mentionPrefix}${seq++}END`;
      tokens.set(key, renderStructuredMentionHtml(tok.kind, tok.id, tok.label));
      out += key;
      cursor = tok.end;
    }
    if (cursor < text.length) out += text.slice(cursor);
    text = out;
  }
  text = text.replace(new RegExp(`${codePrefix}(\\d+)END`, 'g'), (_, idx: string) => codeSpans[Number(idx)] ?? '');
  return { text, tokens };
}

const PDF_CITE_ICON_SVG =
  '<svg class="md-link-icon md-pdf-cite-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.5h4.5a2 2 0 0 1 2 2v8a1.5 1.5 0 0 0-1.5-1.5H2v-8.5z"/><path d="M14 3.5H9.5a2 2 0 0 0-2 2v8a1.5 1.5 0 0 1 1.5-1.5H14v-8.5z"/></svg>';

function renderPdfCitationPlaceholders(source: string): { text: string; tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  if (!source.includes('[')) return { text: source, tokens };
  const citations = parsePdfPageCitations(source);
  if (citations.length === 0) return { text: source, tokens };

  let prefix = 'TIDEHANDPDFCITE';
  while (source.includes(prefix)) prefix += 'X';
  let out = '';
  let cursor = 0;
  let seq = 0;
  for (const cite of citations) {
    if (cite.start > cursor) out += source.slice(cursor, cite.start);
    const key = `${prefix}${seq++}END`;
    const fileAttr = cite.fileName ? ` data-pdf-cite-file="${escapeHtml(cite.fileName)}"` : '';
    const endAttr = cite.endPage !== undefined ? ` data-pdf-cite-end-page="${cite.endPage}"` : '';
    const html = `<span role="link" tabindex="0" class="md-link md-link-chip md-pdf-cite-chip" data-pdf-cite-page="${cite.page}"${endAttr}${fileAttr} title="${escapeHtml(cite.label)}">${PDF_CITE_ICON_SVG}<span class="md-link-chip-label md-pdf-cite-label">${escapeHtml(cite.label)}</span></span>`;
    tokens.set(key, html);
    out += key;
    cursor = cite.end;
  }
  if (cursor < source.length) out += source.slice(cursor);
  return { text: out, tokens };
}

function tokensContainImage(tokens: readonly Token[] | undefined): boolean {
  if (!tokens) return false;
  for (const child of tokens) {
    if (child.type === 'image') return true;
    if ('tokens' in child && Array.isArray(child.tokens) && tokensContainImage(child.tokens as readonly Token[])) {
      return true;
    }
  }
  return false;
}

function extractPlainLinkLabel(tokens: readonly Token[] | undefined, fallback: string): string {
  if (!tokens || tokens.length === 0) return fallback;
  const parts: string[] = [];
  for (const child of tokens) {
    if ('tokens' in child && Array.isArray(child.tokens) && child.tokens.length > 0) {
      parts.push(extractPlainLinkLabel(child.tokens as readonly Token[], ''));
    } else if ('text' in child && typeof child.text === 'string') {
      parts.push(child.text);
    } else if ('raw' in child && typeof child.raw === 'string') {
      parts.push(child.raw);
    }
  }
  return parts.join('').trim() || fallback;
}

export interface MarkdownParserOptions {
  /**
   * Emits website `/favicon.ico` overlays for eligible public `https:` web links.
   * Defaults to `false` so standalone HTML exports and clipboard rich-text copies stay
   * strictly self-contained with local inline SVGs.
   */
  enableLinkFavicons?: boolean;
}

/**
 * Inserts display-only `<wbr>` break opportunities into long inline code tokens
 * (paths, commands, flags, key=value pairs) so lines wrap at semantic boundaries
 * without introducing copyable characters into clipboard selections.
 */
export function formatInlineCodeHtml(raw: string): string {
  const escaped = escapeHtml(raw);
  if (raw.length < 16 || !/[/\\\-_.=]/.test(raw)) {
    return escaped;
  }
  return escaped.replace(/([/\\=]|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9]))/g, '$1<wbr>');
}

export function createMarkdownParser(allowRemoteImages: boolean, options?: MarkdownParserOptions): Marked {
  const enableLinkFavicons = options?.enableLinkFavicons === true;
  const parser = new Marked({ gfm: true, breaks: true });
  parser.use(markedCjkFriendly());
  parser.use({
    extensions: [
      {
        name: 'blockMath',
        level: 'block',
        start(src: string) {
          return chatMathBlockStart(src);
        },
        tokenizer(src: string) {
          const match = blockChatMath(src);
          if (!match) return undefined;
          return {
            type: 'blockMath',
            raw: match.raw,
            text: match.tex,
          };
        },
        renderer(token) {
          const tex = typeof token.text === 'string' ? token.text : '';
          return `<div class="md-math-block">${renderKatexSafe(tex, token.raw, true)}</div>`;
        },
      },
      {
        name: 'inlineMath',
        level: 'inline',
        start(src: string) {
          return chatMathStart(src);
        },
        tokenizer(src: string, tokens: Token[]) {
          const prevToken = tokens.at(-1);
          const prevChar = prevToken?.raw ? prevToken.raw.slice(-1) : undefined;
          const match = inlineChatMath(src, prevChar);
          if (!match) return undefined;
          return {
            type: 'inlineMath',
            raw: match.raw,
            text: match.tex,
            display: match.display,
          };
        },
        renderer(token) {
          const tex = typeof token.text === 'string' ? token.text : '';
          const display = Boolean((token as { display?: boolean }).display);
          return renderKatexSafe(tex, token.raw, display);
        },
      },
    ],
  });
  parser.use({
    renderer: {
      // Escape raw HTML so model output can never execute arbitrary scripts or break layout.
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
      },
      codespan(token: Tokens.Codespan) {
        return `<code>${formatInlineCodeHtml(token.text)}</code>`;
      },
      heading(token: Tokens.Heading) {
        const inner = this.parser.parseInline(token.tokens);
        const plain = extractPlainLinkLabel(token.tokens, token.text ?? '');
        const slug = slugifyMarkdownHeading(plain);
        const slugAttr = slug ? ` data-heading-slug="${escapeHtml(slug)}"` : '';
        return `<h${token.depth}${slugAttr}>${inner}</h${token.depth}>\n`;
      },
      image(token: Tokens.Image) {
        const rawHref = token.href ?? '';
        const altText = token.text ?? '';
        if (!allowRemoteImages && isExternalRemoteImageUrl(rawHref)) {
          const safe = safeHref(rawHref);
          if (!safe) return `<span>${escapeHtml(altText)}</span>`;
          const host = extractRemoteImageHost(safe);
          const label = altText.trim() || host;
          return `<span class="remote-img-inline-gate" data-remote-img-src="${escapeHtml(safe)}" data-remote-img-alt="${escapeHtml(altText)}"><span class="remote-image-gate-title">${escapeHtml(label)}</span><span class="remote-image-gate-host">${escapeHtml(host)}</span><button type="button" class="md-code-copy remote-image-gate-btn" data-remote-img-load="1">${REMOTE_IMAGE_LOAD_LABEL_TOKEN}</button></span>`;
        }
        const safe =
          safeHref(rawHref) ?? (rawHref.startsWith('data:image/') || rawHref.startsWith('blob:') ? rawHref : undefined);
        if (!safe) {
          const localImg = classifyLocalImageHref(rawHref);
          if (localImg) {
            const label = altText.trim() || localImg.name;
            return `<span class="local-img-slot" data-local-img-path="${escapeHtml(localImg.path)}" data-local-img-alt="${escapeHtml(label)}" data-local-img-name="${escapeHtml(localImg.name)}"><span class="local-img-slot-label">${escapeHtml(label)}</span></span>`;
          }
          return `<span>${escapeHtml(altText)}</span>`;
        }
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        return `<img src="${escapeHtml(safe)}" alt="${escapeHtml(altText)}" loading="lazy"${title} />`;
      },
      link(token: Tokens.Link) {
        const richLabel = this.parser.parseInline(token.tokens);
        const rawHref = (token.href ?? '').trim();
        if (rawHref.startsWith('#project-link:')) {
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          return `<a href="${escapeHtml(rawHref)}" class="project-wiki-link"${titleAttr}>${richLabel}</a>`;
        }
        if (rawHref.startsWith('#') && rawHref.length > 1 && !rawHref.startsWith('#/')) {
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          return `<a href="${escapeHtml(rawHref)}" class="md-link md-link-prose"${titleAttr}><span class="md-link-prose-label">${richLabel}</span></a>`;
        }
        if (tokensContainImage(token.tokens)) {
          const safe = safeHref(token.href);
          if (!safe) return `<span>${richLabel}</span>`;
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${richLabel}</a>`;
        }
        const plainLabel = extractPlainLinkLabel(token.tokens, token.text ?? '');
        const classified = classifyInlineLink(token.href, plainLabel);
        if (!classified) {
          // Preserve relative document links carrying `#heading` fragments (e.g. `docs/spec.md#overview`).
          if (rawHref && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) && !rawHref.startsWith('//')) {
            const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
            return `<a href="${escapeHtml(rawHref)}" class="md-link md-link-prose"${titleAttr}><span class="md-link-prose-label">${richLabel}</span></a>`;
          }
          return `<span>${richLabel}</span>`;
        }

        const faviconTarget = enableLinkFavicons ? resolveLinkFaviconTarget(classified) : null;
        const iconVisualHtml =
          faviconTarget && !isFaviconOriginFailed(faviconTarget.origin)
            ? `<span class="md-link-icon-wrap" data-favicon-origin="${escapeHtml(faviconTarget.origin)}" aria-hidden="true">${inlineLinkVisualSvg(classified, 'md-link-icon md-link-icon-fallback')}<img class="md-link-favicon" src="${escapeHtml(faviconTarget.url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" /></span>`
            : inlineLinkVisualSvg(classified);
        const tooltip = token.title || classified.copyPath || classified.href || classified.internalRoute || '';
        const titleAttr = tooltip ? ` title="${escapeHtml(tooltip)}"` : '';
        const suffixClass = classified.suffix?.startsWith(':') ? 'md-link-suffix is-line' : 'md-link-suffix';
        const suffixHtml = classified.suffix
          ? `<span class="${suffixClass}">${escapeHtml(classified.suffix)}</span>`
          : '';
        const extraClasses = [
          `is-${classified.kind}`,
          classified.webBrand ? `is-brand-${classified.webBrand}` : '',
          classified.githubSubkind ? `is-gh-${classified.githubSubkind}` : '',
          classified.fileVisualKind ? `is-file-${classified.fileVisualKind}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        const brandAttr = classified.webBrand ? ` data-web-brand="${classified.webBrand}"` : '';

        if (classified.style === 'prose') {
          const proseBody = classified.isBareUrl ? escapeHtml(classified.displayText) : richLabel;
          const hrefAttr = classified.href ? ` href="${escapeHtml(classified.href)}"` : '';
          return `<a${hrefAttr} target="_blank" rel="noopener noreferrer" class="md-link md-link-prose ${extraClasses}"${brandAttr}${titleAttr}>${iconVisualHtml}<span class="md-link-prose-label">${proseBody}</span></a>`;
        }

        const chipInner = `${iconVisualHtml}<span class="md-link-chip-label">${escapeHtml(classified.displayText)}</span>${suffixHtml}`;

        if (classified.action === 'internal_route' && classified.internalRoute) {
          return `<a href="#/${escapeHtml(classified.internalRoute)}" data-internal-route="${escapeHtml(classified.internalRoute)}" class="md-link md-link-chip ${extraClasses}"${titleAttr}>${chipInner}</a>`;
        }

        if (classified.action === 'copy_path' && classified.copyPath) {
          return `<span role="link" tabindex="0" data-copy-path="${escapeHtml(classified.copyPath)}" class="md-link md-link-chip md-link-local ${extraClasses}"${titleAttr}>${chipInner}</span>`;
        }

        if (!classified.href) return `<span>${richLabel}</span>`;
        return `<a href="${escapeHtml(classified.href)}" target="_blank" rel="noopener noreferrer" class="md-link md-link-chip ${extraClasses}"${brandAttr}${titleAttr}>${chipInner}</a>`;
      },
      table(token: Tokens.Table) {
        const plainHeaders = token.header.map((cell) => cell.text);
        const plainRows = token.rows.map((row) => row.map((cell) => cell.text));
        const layout = computeDesktopTableLayout(plainHeaders, plainRows);
        const cols = layout.columns
          .map((col) => `<col style="min-width:${col.minWidth}px;width:${col.minWidth}px" />`)
          .join('');
        const header = token.header
          .map((cell, i) => {
            const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
            const cls = layout.columns[i]?.nowrapHeader ? ' class="is-nowrap-head"' : '';
            return `<th${cls}${align}>${this.parser.parseInline(cell.tokens)}</th>`;
          })
          .join('');
        const rows = token.rows
          .map(
            (row) =>
              `<tr>${row
                .map((cell, i) => {
                  const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
                  return `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`;
                })
                .join('')}</tr>`,
          )
          .join('');
        return `<div class="md-table-wrap"><table class="md-table" style="min-width:${layout.minTableWidth}px"><colgroup>${cols}</colgroup><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
      },
    },
  });
  return parser;
}

const markdownParserBlocked = createMarkdownParser(false, { enableLinkFavicons: false });
const markdownParserAllowed = createMarkdownParser(true, { enableLinkFavicons: false });
const markdownParserBlockedWithFavicons = createMarkdownParser(false, { enableLinkFavicons: true });
const markdownParserAllowedWithFavicons = createMarkdownParser(true, { enableLinkFavicons: true });

const PROSE_CACHE_LIMIT = 256;
const INLINE_CELL_CACHE_LIMIT = 512;
const proseHtmlCache = new Map<string, string>();
const inlineCellHtmlCache = new Map<string, string>();
let proseCacheHits = 0;
let proseCacheMisses = 0;

function evictFailedFaviconOriginFromCache(cache: Map<string, string>, originAttrNeedle: string): void {
  for (const [key, html] of cache) {
    if (html.includes(originAttrNeedle)) {
      cache.delete(key);
    }
  }
}

onFaviconOriginFailed((origin) => {
  const needle = `data-favicon-origin="${escapeHtml(origin)}"`;
  evictFailedFaviconOriginFromCache(proseHtmlCache, needle);
  evictFailedFaviconOriginFromCache(inlineCellHtmlCache, needle);
});

export function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

export function lruSet<V>(cache: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, value);
}

/** Exposes Markdown prose LRU cache statistics for tests and profiling. */
export function getMarkdownCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: proseCacheHits, misses: proseCacheMisses, size: proseHtmlCache.size };
}

export function resetMarkdownParserCacheStats(): void {
  proseHtmlCache.clear();
  inlineCellHtmlCache.clear();
  proseCacheHits = 0;
  proseCacheMisses = 0;
}

function sameSegmentContent(a: ContentSegment, b: ContentSegment): boolean {
  if (a.key !== b.key || a.kind !== b.kind) return false;
  if (a.kind === 'markdown' && b.kind === 'markdown') return a.text === b.text;
  if (a.kind === 'table' && b.kind === 'table') return a.raw === b.raw;
  if (a.kind === 'code' && b.kind === 'code') return a.lang === b.lang && a.code === b.code;
  if (a.kind === 'mermaid' && b.kind === 'mermaid') return a.code === b.code;
  if (a.kind === 'chart' && b.kind === 'chart') return a.code === b.code;
  if (a.kind === 'a2ui' && b.kind === 'a2ui') return a.index === b.index && a.code === b.code;
  if (a.kind === 'html_artifact' && b.kind === 'html_artifact') {
    return a.index === b.index && a.lang === b.lang && a.defaultView === b.defaultView && a.code === b.code;
  }
  return false;
}

/**
 * Reuses prior segment object references for unchanged leading blocks so streaming deltas
 * never unmount completed code blocks, tables, Mermaid diagrams, charts, or HTML artifact iframes.
 */
export function reconcileSegments(prev: ContentSegment[] | undefined, next: ContentSegment[]): ContentSegment[] {
  if (!prev || prev.length === 0) return next;
  let allIdentical = prev.length === next.length;
  const merged = next.map((seg, idx) => {
    const existing = prev[idx];
    if (existing && sameSegmentContent(existing, seg)) {
      return existing;
    }
    allIdentical = false;
    return seg;
  });
  return allIdentical ? prev : merged;
}

function pushProseOrTableSegments(segments: ContentSegment[], prose: string): void {
  if (!prose.trim()) return;
  if (!prose.includes('|')) {
    segments.push({ key: `${segments.length}:markdown`, kind: 'markdown', text: prose });
    return;
  }
  const tokens = markdownParserBlocked.lexer(prose);
  if (!tokens.some((tok) => tok.type === 'table')) {
    segments.push({ key: `${segments.length}:markdown`, kind: 'markdown', text: prose });
    return;
  }
  const defBlocks = tokens
    .filter((tok) => tok.type === 'def')
    .map((tok) => tok.raw.trimEnd())
    .filter(Boolean);
  const defsSuffix = defBlocks.length > 0 ? `\n\n${defBlocks.join('\n')}` : '';
  let proseBuffer = '';
  const flushProse = () => {
    if (proseBuffer.trim()) {
      segments.push({
        key: `${segments.length}:markdown`,
        kind: 'markdown',
        text: defsSuffix ? `${proseBuffer.trimEnd()}${defsSuffix}` : proseBuffer,
      });
    }
    proseBuffer = '';
  };
  for (const tok of tokens) {
    if (tok.type === 'def') {
      continue;
    }
    if (tok.type === 'table') {
      flushProse();
      const tbl = tok as Tokens.Table;
      segments.push({
        key: `${segments.length}:table`,
        kind: 'table',
        raw: tbl.raw,
        headers: tbl.header.map((c) => c.text),
        rows: tbl.rows.map((r) => r.map((c) => c.text)),
        align: tbl.align.map((a) => a ?? null),
      });
    } else {
      proseBuffer += tok.raw;
    }
  }
  flushProse();
}

export { isStaticSvgMarkup };

/**
 * Splits a Markdown document into prose chunks, interactive GFM tables, and fenced
 * code/mermaid/a2ui/html-preview blocks so streaming updates preserve interactive controls without flickering.
 * Supports 3+ backticks or tildes and info strings with trailing attributes (e.g. ```svg title="Arch").
 */
export function splitMarkdownSegments(raw: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  let a2uiCount = 0;
  let htmlCount = 0;
  for (const chunk of scanMarkdownFences(raw)) {
    if (chunk.kind === 'prose') {
      pushProseOrTableSegments(segments, chunk.text);
      continue;
    }
    const { lang, code } = chunk;
    if (lang === 'mermaid' || lang === 'mmd') {
      segments.push({ key: `${segments.length}:mermaid`, kind: 'mermaid', code });
    } else if (lang === 'chart' || lang === 'chart-json') {
      segments.push({ key: `${segments.length}:chart`, kind: 'chart', code });
    } else if (lang === 'a2ui') {
      const idx = a2uiCount++;
      segments.push({ key: `${segments.length}:a2ui:${idx}`, kind: 'a2ui', code, index: idx });
    } else if (
      lang === 'html' ||
      lang === 'htm' ||
      lang === 'html-preview' ||
      lang === 'svg' ||
      lang === 'svg-preview'
    ) {
      const artifactLang = lang.startsWith('svg') ? 'svg' : 'html';
      const defaultView =
        lang.endsWith('-preview') || (artifactLang === 'svg' && isStaticSvgMarkup(code)) ? 'preview' : 'code';
      const idx = htmlCount++;
      segments.push({
        key: `${segments.length}:html:${idx}`,
        kind: 'html_artifact',
        lang: artifactLang,
        code,
        defaultView,
        index: idx,
      });
    } else {
      segments.push({ key: `${segments.length}:code`, kind: 'code', lang, code });
    }
  }
  return segments;
}

export function renderProseHtml(
  text: string,
  allowRemoteImages: boolean,
  loadImageLabel: string,
  enablePdfCitations = false,
  interactiveTaskCheckboxes = false,
  enableLinkFavicons = true,
): string {
  const cacheKey = `${allowRemoteImages ? '1' : `0:${loadImageLabel}`}:${enablePdfCitations ? 'p1' : 'p0'}:${interactiveTaskCheckboxes ? 'c1' : 'c0'}:${enableLinkFavicons ? 'f1' : 'f0'}\u0000${text}`;
  const cached = lruGet(proseHtmlCache, cacheKey);
  if (cached !== undefined) {
    proseCacheHits += 1;
    return cached;
  }
  proseCacheMisses += 1;
  const { text: withMentions, tokens: mentionTokens } = renderMentionPlaceholders(text);
  const { text: prepared, tokens: citeTokens } = enablePdfCitations
    ? renderPdfCitationPlaceholders(withMentions)
    : { text: withMentions, tokens: new Map<string, string>() };
  const parser = allowRemoteImages
    ? enableLinkFavicons
      ? markdownParserAllowedWithFavicons
      : markdownParserAllowed
    : enableLinkFavicons
      ? markdownParserBlockedWithFavicons
      : markdownParserBlocked;
  let html = parser.parse(prepared, { async: false }) as string;
  if (interactiveTaskCheckboxes && html.includes('type="checkbox"')) {
    html = html.replace(/<input\b([^>]*?\btype="checkbox"[^>]*?)\s+disabled(?:="")?/gi, '<input$1');
    html = html.replace(/<input\b([^>]*?)\s+disabled(?:="")?([^>]*?\btype="checkbox"[^>]*?)>/gi, '<input$1$2>');
  }
  if (!allowRemoteImages && html.includes(REMOTE_IMAGE_LOAD_LABEL_TOKEN)) {
    html = html.replaceAll(REMOTE_IMAGE_LOAD_LABEL_TOKEN, escapeHtml(loadImageLabel));
  }
  for (const [key, rendered] of mentionTokens) {
    html = html.replaceAll(key, () => rendered);
  }
  for (const [key, rendered] of citeTokens) {
    html = html.replaceAll(key, () => rendered);
  }
  lruSet(proseHtmlCache, cacheKey, html, PROSE_CACHE_LIMIT);
  return html;
}

export function renderInlineCellHtml(
  text: string,
  allowRemoteImages: boolean,
  loadImageLabel: string,
  enablePdfCitations = false,
  enableLinkFavicons = true,
): string {
  if (!text) return '';
  const cacheKey = `${allowRemoteImages ? '1' : `0:${loadImageLabel}`}:${enablePdfCitations ? 'p1' : 'p0'}:${enableLinkFavicons ? 'f1' : 'f0'}\u0000${text}`;
  const cached = lruGet(inlineCellHtmlCache, cacheKey);
  if (cached !== undefined) return cached;
  const { text: withMentions, tokens: mentionTokens } = renderMentionPlaceholders(text);
  const { text: prepared, tokens: citeTokens } = enablePdfCitations
    ? renderPdfCitationPlaceholders(withMentions)
    : { text: withMentions, tokens: new Map<string, string>() };
  const parser = allowRemoteImages
    ? enableLinkFavicons
      ? markdownParserAllowedWithFavicons
      : markdownParserAllowed
    : enableLinkFavicons
      ? markdownParserBlockedWithFavicons
      : markdownParserBlocked;
  let html = parser.parseInline(prepared, { async: false }) as string;
  if (!allowRemoteImages && html.includes(REMOTE_IMAGE_LOAD_LABEL_TOKEN)) {
    html = html.replaceAll(REMOTE_IMAGE_LOAD_LABEL_TOKEN, escapeHtml(loadImageLabel));
  }
  for (const [key, rendered] of mentionTokens) {
    html = html.replaceAll(key, () => rendered);
  }
  for (const [key, rendered] of citeTokens) {
    html = html.replaceAll(key, () => rendered);
  }
  lruSet(inlineCellHtmlCache, cacheKey, html, INLINE_CELL_CACHE_LIMIT);
  return html;
}
