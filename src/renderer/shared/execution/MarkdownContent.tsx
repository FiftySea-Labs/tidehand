import { classifyInlineLink, COLLAPSED_CODE_LINES, type InlineLinkKind, LONG_CODE_LINES } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { Marked, type Token, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { highlightHTML } from '@speed-highlight/core';
import type { ShjLanguage } from '@speed-highlight/core';
import { go, normalizeDesktopNavigationTarget } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { useResolvedTheme } from '../../theme/context';
import { IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { parseInlineChartSpec } from '../../../shared/inline-chart';
import { parseA2uiText, type A2uiUserAction } from './a2ui';
import { A2uiCard } from './A2uiCard';
import { HtmlArtifactFrame } from './HtmlArtifactFrame';
import { InlineChartBlock } from './InlineChartBlock';
import { extractRemoteImageHost, isExternalRemoteImageUrl } from './RemoteImageGate';

const LONG_MESSAGE_COLLAPSE_CHARS = 20_000;
const LONG_MESSAGE_PREVIEW_CHARS = 3_000;

const SUPPORTED_HIGHLIGHT_LANGS = new Set<string>([
  'bash',
  'c',
  'css',
  'diff',
  'docker',
  'go',
  'html',
  'http',
  'ini',
  'java',
  'js',
  'json',
  'md',
  'py',
  'regex',
  'rs',
  'sql',
  'toml',
  'ts',
  'xml',
  'yaml',
]);

const LANG_ALIASES: Record<string, string> = {
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  typescript: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  python: 'py',
  py3: 'py',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  fish: 'bash',
  powershell: 'bash',
  ps1: 'bash',
  rust: 'rs',
  markdown: 'md',
  mdx: 'md',
  yml: 'yaml',
  dockerfile: 'docker',
  patch: 'diff',
  cpp: 'c',
  'c++': 'c',
  cc: 'c',
  cxx: 'c',
  h: 'c',
  hpp: 'c',
  objc: 'c',
  csharp: 'java',
  cs: 'java',
  kotlin: 'java',
  kt: 'java',
  swift: 'ts',
  scala: 'java',
  jsonc: 'json',
  json5: 'json',
  scss: 'css',
  sass: 'css',
  less: 'css',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  svg: 'xml',
  env: 'ini',
  dotenv: 'ini',
  conf: 'ini',
  properties: 'ini',
  sqlite: 'sql',
  postgres: 'sql',
  postgresql: 'sql',
  mysql: 'sql',
};

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeHref(raw: string | null | undefined): string | undefined {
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
 * Extracts block ($$...$$) and inline ($...$) math segments outside fenced code blocks
 * and renders them via KaTeX before passing Markdown prose to `marked`.
 */
function renderMathPlaceholders(source: string): { text: string; tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  let seq = 0;
  const hold = (latex: string, displayMode: boolean) => {
    const key = `TIDEHANDMATH${seq++}END`;
    try {
      tokens.set(key, katex.renderToString(latex.trim(), { displayMode, throwOnError: false, strict: 'ignore' }));
    } catch {
      tokens.set(key, `<code>${escapeHtml(latex)}</code>`);
    }
    return displayMode ? `\n\n${key}\n\n` : key;
  };

  // Preserve inline code spans verbatim so `$var` inside code is untouched.
  const codeSpans: string[] = [];
  let text = source.replace(/`+[^`\n]+`+/g, (match) => {
    const idx = codeSpans.push(match) - 1;
    return `TIDEHANDCODE${idx}END`;
  });

  // Block math: $$...$$
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr: string) => hold(expr, true));
  // Inline math: $...$ (must not start/end with space, avoids currency like "$5 and $10").
  text = text.replace(/(?<!\\)\$([^\s$](?:[^$\n]*?[^\s$])?)\$/g, (_, expr: string) => hold(expr, false));

  text = text.replace(/TIDEHANDCODE(\d+)END/g, (_, idx: string) => codeSpans[Number(idx)] ?? '');
  return { text, tokens };
}

const REMOTE_IMAGE_LOAD_LABEL_TOKEN = '__TIDEHAND_REMOTE_IMG_LOAD_LABEL__';

function inlineLinkIconSvg(kind: InlineLinkKind): string {
  const attrs =
    'class="md-link-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (kind) {
    case 'github_pr':
      return `<svg ${attrs}><circle cx="4.5" cy="4" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="12" r="1.5"/><path d="M4.5 5.5v5M8.5 4h1.5A1.5 1.5 0 0 1 11.5 5.5v5M9.5 2.5L8 4l1.5 1.5"/></svg>`;
    case 'github_issue':
      return `<svg ${attrs}><circle cx="8" cy="8" r="5.75"/><circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none"/></svg>`;
    case 'code_file':
      return `<svg ${attrs}><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M6.5 9.8L5.1 8.4 6.5 7M9.5 7l1.4 1.4-1.4 1.4"/></svg>`;
    case 'doc_file':
      return `<svg ${attrs}><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M5.5 7.5h5M5.5 10.5h3.5"/></svg>`;
    case 'pdf_file':
      return `<svg ${attrs}><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"/><path d="M9.25 2.25V5.5h3.25M5.5 10.5h5"/></svg>`;
    case 'folder':
      return `<svg ${attrs}><path d="M2.25 4.5A1.5 1.5 0 0 1 3.75 3h2.4l1.35 1.5h4.75a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-7z"/></svg>`;
    case 'flow_entity':
      return `<svg ${attrs}><circle cx="4.5" cy="4.25" r="1.5"/><circle cx="11.5" cy="11.75" r="1.5"/><path d="M6 4.25h2.25a2 2 0 0 1 2 2V9.5"/><path d="M9.5 8.5L10.25 10l1.25-.75"/></svg>`;
    case 'mail':
      return `<svg ${attrs}><rect x="2.25" y="3.5" width="11.5" height="9" rx="1.5"/><path d="M2.75 4.5L8 8.4l5.25-3.9"/></svg>`;
    default:
      return `<svg ${attrs}><circle cx="8" cy="8" r="5.75"/><path d="M2.5 8h11M8 2.25A8.8 8.8 0 0 1 10.25 8 8.8 8.8 0 0 1 8 13.75 8.8 8.8 0 0 1 5.75 8 8.8 8.8 0 0 1 8 2.25z"/></svg>`;
  }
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

export function createMarkdownParser(allowRemoteImages: boolean): Marked {
  const parser = new Marked({ gfm: true, breaks: true });
  parser.use(markedCjkFriendly());
  parser.use({
    renderer: {
      // Escape raw HTML so model output can never execute arbitrary scripts or break layout.
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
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
        if (!safe) return `<span>${escapeHtml(altText)}</span>`;
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        return `<img src="${escapeHtml(safe)}" alt="${escapeHtml(altText)}" loading="lazy"${title} />`;
      },
      link(token: Tokens.Link) {
        const richLabel = this.parser.parseInline(token.tokens);
        // Preserve image/badge links (e.g., `[![CI](badge.svg)](https://...)`) without collapsing them to plain text.
        if (tokensContainImage(token.tokens)) {
          const safe = safeHref(token.href);
          if (!safe) return `<span>${richLabel}</span>`;
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${richLabel}</a>`;
        }
        const plainLabel = extractPlainLinkLabel(token.tokens, token.text ?? '');
        const classified = classifyInlineLink(token.href, plainLabel);
        if (!classified) return `<span>${richLabel}</span>`;

        const iconSvg = inlineLinkIconSvg(classified.kind);
        const tooltip = token.title || classified.copyPath || classified.href || classified.internalRoute || '';
        const titleAttr = tooltip ? ` title="${escapeHtml(tooltip)}"` : '';
        const suffixClass = classified.suffix?.startsWith(':') ? 'md-link-suffix is-line' : 'md-link-suffix';
        const suffixHtml = classified.suffix
          ? `<span class="${suffixClass}">${escapeHtml(classified.suffix)}</span>`
          : '';

        if (classified.style === 'prose') {
          const proseBody = classified.isBareUrl ? escapeHtml(classified.displayText) : richLabel;
          const hrefAttr = classified.href ? ` href="${escapeHtml(classified.href)}"` : '';
          return `<a${hrefAttr} target="_blank" rel="noopener noreferrer" class="md-link md-link-prose is-${classified.kind}"${titleAttr}>${iconSvg}<span class="md-link-prose-label">${proseBody}</span></a>`;
        }

        const chipInner = `${iconSvg}<span class="md-link-chip-label">${escapeHtml(classified.displayText)}</span>${suffixHtml}`;

        if (classified.action === 'internal_route' && classified.internalRoute) {
          return `<a href="#/${escapeHtml(classified.internalRoute)}" data-internal-route="${escapeHtml(classified.internalRoute)}" class="md-link md-link-chip is-${classified.kind}"${titleAttr}>${chipInner}</a>`;
        }

        if (classified.action === 'copy_path' && classified.copyPath) {
          return `<span role="link" tabindex="0" data-copy-path="${escapeHtml(classified.copyPath)}" class="md-link md-link-chip md-link-local is-${classified.kind}"${titleAttr}>${chipInner}</span>`;
        }

        if (!classified.href) return `<span>${richLabel}</span>`;
        return `<a href="${escapeHtml(classified.href)}" target="_blank" rel="noopener noreferrer" class="md-link md-link-chip is-${classified.kind}"${titleAttr}>${chipInner}</a>`;
      },
      table(token: Tokens.Table) {
        const header = token.header
          .map((cell, i) => {
            const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
            return `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`;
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
        return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
      },
    },
  });
  return parser;
}

const markdownParserBlocked = createMarkdownParser(false);
const markdownParserAllowed = createMarkdownParser(true);

type ContentSegment =
  | { key: string; kind: 'markdown'; text: string }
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

const PROSE_CACHE_LIMIT = 256;
const HIGHLIGHT_CACHE_LIMIT = 512;
const proseHtmlCache = new Map<string, string>();
const codeHighlightCache = new Map<string, string>();
let proseCacheHits = 0;
let proseCacheMisses = 0;

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, maxSize: number): void {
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

export function resetMarkdownCacheStats(): void {
  proseHtmlCache.clear();
  codeHighlightCache.clear();
  proseCacheHits = 0;
  proseCacheMisses = 0;
}

function sameSegmentContent(a: ContentSegment, b: ContentSegment): boolean {
  if (a.key !== b.key || a.kind !== b.kind) return false;
  if (a.kind === 'markdown' && b.kind === 'markdown') return a.text === b.text;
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
 * never unmount completed code blocks, Mermaid diagrams, charts, or HTML artifact iframes.
 */
function reconcileSegments(prev: ContentSegment[] | undefined, next: ContentSegment[]): ContentSegment[] {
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

/**
 * Splits a Markdown document into prose chunks and fenced code/mermaid/a2ui/html-preview blocks
 * so streaming updates preserve interactive controls without flickering.
 */
function splitSegments(raw: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let a2uiCount = 0;
  let htmlCount = 0;
  for (const match of raw.matchAll(fenceRegex)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      const prose = raw.slice(lastIndex, start);
      if (prose.trim()) {
        segments.push({ key: `${segments.length}:markdown`, kind: 'markdown', text: prose });
      }
    }
    const lang = (match[1] ?? '').trim().toLowerCase();
    const code = (match[2] ?? '').replace(/\n$/, '');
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
      const defaultView = lang.endsWith('-preview') ? 'preview' : 'code';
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
    lastIndex = start + match[0].length;
  }
  if (lastIndex < raw.length) {
    const tail = raw.slice(lastIndex);
    if (tail.trim()) {
      segments.push({ key: `${segments.length}:markdown`, kind: 'markdown', text: tail });
    }
  }
  return segments;
}

function renderProseHtml(text: string, allowRemoteImages: boolean, loadImageLabel: string): string {
  const cacheKey = `${allowRemoteImages ? '1' : `0:${loadImageLabel}`}\u0000${text}`;
  const cached = lruGet(proseHtmlCache, cacheKey);
  if (cached !== undefined) {
    proseCacheHits += 1;
    return cached;
  }
  proseCacheMisses += 1;
  const { text: withPlaceholders, tokens } = renderMathPlaceholders(text);
  const parser = allowRemoteImages ? markdownParserAllowed : markdownParserBlocked;
  let html = parser.parse(withPlaceholders, { async: false }) as string;
  if (!allowRemoteImages && html.includes(REMOTE_IMAGE_LOAD_LABEL_TOKEN)) {
    html = html.replaceAll(REMOTE_IMAGE_LOAD_LABEL_TOKEN, escapeHtml(loadImageLabel));
  }
  for (const [key, rendered] of tokens) {
    // Use a replacer callback so `$&`, `$$`, `` $` ``, and `$'` inside rendered KaTeX are inserted verbatim.
    html = html.replaceAll(key, () => rendered);
  }
  lruSet(proseHtmlCache, cacheKey, html, PROSE_CACHE_LIMIT);
  return html;
}

function CodeBlockView(props: { lang: string; code: string; streaming?: boolean }) {
  const { t } = usePreferences();
  const [copied, setCopied] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const [highlighted, setHighlighted] = createSignal<string>();

  const codeLines = createMemo(() => (props.code ? props.code.split('\n') : []));
  const lineCount = () => codeLines().length;
  const isCollapsible = () => !props.streaming && lineCount() > LONG_CODE_LINES;
  const isCollapsed = () => isCollapsible() && !expanded();
  const visibleCode = createMemo(() =>
    isCollapsed() ? codeLines().slice(0, COLLAPSED_CODE_LINES).join('\n') : props.code,
  );

  createEffect(
    () => ({ code: visibleCode(), lang: props.lang }),
    ({ code, lang }) => {
      const mapped = LANG_ALIASES[lang] ?? lang;
      if (!mapped || !SUPPORTED_HIGHLIGHT_LANGS.has(mapped) || code.length > 60_000) {
        setHighlighted(undefined);
        return;
      }
      const cacheKey = `${mapped}\u0000${code}`;
      const cached = lruGet(codeHighlightCache, cacheKey);
      if (cached !== undefined) {
        setHighlighted(cached);
        return;
      }
      let cancelled = false;
      void highlightHTML(code, mapped as ShjLanguage)
        .then((html: string) => {
          lruSet(codeHighlightCache, cacheKey, html, HIGHLIGHT_CACHE_LIMIT);
          if (!cancelled) setHighlighted(html);
        })
        .catch(() => {
          if (!cancelled) setHighlighted(undefined);
        });
      onCleanup(() => {
        cancelled = true;
      });
    },
  );

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write may fail if document loses focus.
    }
  }

  return (
    <div class={['md-code-block', { 'is-collapsed': isCollapsed() }]}>
      <div class="md-code-head">
        <span class="md-code-lang">
          {props.lang || 'text'}
          <Show when={lineCount() > 1}>
            <span class="md-code-lines">
              {' '}
              · {lineCount()} {t('desktop.execution.lines')}
            </span>
          </Show>
        </span>
        <button type="button" class="md-code-copy" onClick={() => void copyCode()}>
          <Icon name={copied() ? 'check' : 'copy'} />
          <span>{copied() ? t('common.action.copied') : t('common.action.copy')}</span>
        </button>
      </div>
      <pre class="md-code-pre">
        <Show when={highlighted()} fallback={<code>{visibleCode()}</code>}>
          {(html) => <code class="shj-code" innerHTML={html()} />}
        </Show>
      </pre>
      <Show when={isCollapsible()}>
        <button type="button" class="md-code-fold-btn" onClick={() => setExpanded((v) => !v)}>
          <span>
            {expanded()
              ? t('common.longMsg.collapseCode')
              : t('common.longMsg.showMoreCode', { lines: lineCount() - COLLAPSED_CODE_LINES })}
          </span>
          <Icon name={expanded() ? 'up' : 'down'} />
        </button>
      </Show>
    </div>
  );
}

let mermaidSeq = 0;
const mermaidCache = new Map<string, string>();
const MERMAID_CACHE_LIMIT = 80;

function MermaidBlockView(props: { code: string; streaming?: boolean }) {
  const { t } = usePreferences();
  const { scheme, tokens, themeSignature } = useResolvedTheme();
  const [mode, setMode] = createSignal<'preview' | 'code'>('preview');
  const [svg, setSvg] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [zoomOpen, setZoomOpen] = createSignal(false);
  const [copied, setCopied] = createSignal(false);

  createEffect(
    () => ({ code: props.code.trim(), sig: themeSignature(), streaming: props.streaming }),
    ({ code, sig, streaming }) => {
      if (!code || streaming) return;
      const cacheKey = `${sig}\n${code}`;
      const cached = mermaidCache.get(cacheKey);
      if (cached) {
        setSvg(cached);
        setError(undefined);
        return;
      }
      let cancelled = false;
      const currentTokens = tokens();
      const isDark = scheme() === 'dark';
      void import('mermaid')
        .then(async ({ default: mermaid }) => {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'base',
            themeVariables: {
              darkMode: isDark,
              background: currentTokens['--surface'],
              mainBkg: currentTokens['--quiet'],
              primaryColor: currentTokens['--quiet'],
              primaryTextColor: currentTokens['--text'],
              primaryBorderColor: currentTokens['--field-line'],
              secondaryColor: currentTokens['--sidebar'],
              secondaryTextColor: currentTokens['--text'],
              tertiaryColor: currentTokens['--inspector'],
              lineColor: currentTokens['--muted'],
              textColor: currentTokens['--text'],
              nodeBorder: currentTokens['--field-line'],
              clusterBkg: currentTokens['--sidebar'],
              clusterBorder: currentTokens['--field-line'],
              edgeLabelBackground: currentTokens['--surface'],
              fontFamily: currentTokens['--font-sans'],
            },
            fontFamily: currentTokens['--font-sans'],
          });
          const id = `tidehand-mmd-${++mermaidSeq}`;
          const result = await mermaid.render(id, code);
          if (mermaidCache.size >= MERMAID_CACHE_LIMIT) {
            const oldest = mermaidCache.keys().next();
            if (!oldest.done) mermaidCache.delete(oldest.value);
          }
          mermaidCache.set(cacheKey, result.svg);
          if (!cancelled) {
            setSvg(result.svg);
            setError(undefined);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setSvg(undefined);
            setError(err instanceof Error ? err.message : 'Diagram render failed');
          }
        });
      onCleanup(() => {
        cancelled = true;
      });
    },
  );

  async function copySource() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div class="md-mermaid-block">
      <div class="md-code-head">
        <span class="md-code-lang">mermaid</span>
        <div class="md-mermaid-actions">
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'preview' ? 'true' : 'false'}
            onClick={() => setMode('preview')}
          >
            <span>{t('common.action.preview')}</span>
          </button>
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'code' ? 'true' : 'false'}
            onClick={() => setMode('code')}
          >
            <span>{t('desktop.execution.code')}</span>
          </button>
          <Show when={svg() && mode() === 'preview'}>
            <IconButton icon="eye" label={t('desktop.execution.zoomDiagram')} onClick={() => setZoomOpen(true)} />
          </Show>
          <button type="button" class="md-code-copy" onClick={() => void copySource()}>
            <Icon name={copied() ? 'check' : 'copy'} />
            <span>{copied() ? t('common.action.copied') : t('common.action.copy')}</span>
          </button>
        </div>
      </div>
      <Show
        when={mode() === 'preview' && !props.streaming}
        fallback={
          <pre class="md-code-pre">
            <code>{props.code}</code>
          </pre>
        }
      >
        <Show
          when={svg()}
          fallback={
            <div class="md-mermaid-fallback">
              <Show when={error()} fallback={<span class="muted">{t('desktop.execution.renderingDiagram')}</span>}>
                {(msg) => <span class="muted">{msg()}</span>}
              </Show>
              <pre class="md-code-pre">
                <code>{props.code}</code>
              </pre>
            </div>
          }
        >
          {(diagram) => (
            <div
              class="md-mermaid-canvas"
              role="button"
              tabindex={0}
              aria-label={t('desktop.execution.zoomDiagram')}
              onClick={() => setZoomOpen(true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setZoomOpen(true);
                }
              }}
              innerHTML={diagram()}
            />
          )}
        </Show>
      </Show>
      <Show when={zoomOpen() && svg()}>
        <Modal title="Mermaid" class="modal-wide" onClose={() => setZoomOpen(false)}>
          <div class="md-mermaid-zoom" innerHTML={svg()!} />
        </Modal>
      </Show>
    </div>
  );
}

/**
 * Streaming-safe rich Markdown renderer supporting GFM tables, CJK typography,
 * syntax-highlighted code blocks, KaTeX math, and interactive Mermaid diagrams.
 */
export function MarkdownContent(props: {
  text: string;
  streaming?: boolean;
  disabled?: boolean;
  scopeKey?: string;
  onA2uiAction?: (action: A2uiUserAction, summary: string, blockId: string) => void | Promise<void>;
  onArtifactMessage?: (text: string) => void;
  onArtifactDraft?: (text: string) => void;
  onNotice?: (text: string) => void;
}) {
  const { remoteChatContentEnabled, t } = usePreferences();
  const [expandedLong, setExpandedLong] = createSignal(false);
  const isVeryLong = () => !props.streaming && props.text.length > LONG_MESSAGE_COLLAPSE_CHARS && !expandedLong();
  const visibleText = () => (isVeryLong() ? props.text.slice(0, LONG_MESSAGE_PREVIEW_CHARS) + '\n\n…' : props.text);
  const segments = createMemo<ContentSegment[]>((prev) => reconcileSegments(prev, splitSegments(visibleText())));

  function copyLocalLinkPath(path: string) {
    if (!path) return;
    void navigator.clipboard
      ?.writeText(path)
      .then(() => {
        props.onNotice?.(t('common.action.copied'));
      })
      .catch(() => {});
  }

  function handleProseClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest<HTMLAnchorElement>('a[href]');
    if (anchor) {
      const internalRoute = anchor.dataset.internalRoute;
      if (internalRoute) {
        event.preventDefault();
        const flowRunMatch = /^flows\/[^/]+\/runs\/([^/]+)$/.exec(internalRoute);
        const desktopCandidate = flowRunMatch ? `runs/${flowRunMatch[1]}` : internalRoute;
        const normalized = normalizeDesktopNavigationTarget(desktopCandidate);
        if (normalized) go(normalized);
        return;
      }
      const safeUrl = safeHref(anchor.getAttribute('href'));
      event.preventDefault();
      if (!safeUrl) return;
      // Route ordinary https/http/mailto links through window.open so Electron's
      // setWindowOpenHandler opens them safely via shell.openExternal (leaving
      // IPC `links.open` strictly restricted to pending OAuth/MCP login URLs).
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    const localChip = target?.closest<HTMLElement>('[data-copy-path]');
    if (localChip?.dataset.copyPath) {
      event.preventDefault();
      copyLocalLinkPath(localChip.dataset.copyPath);
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('[data-remote-img-load="1"]');
    if (!btn) return;
    const gate = btn.closest<HTMLElement>('[data-remote-img-src]');
    const src = gate?.dataset.remoteImgSrc;
    if (!gate || !src) return;
    const img = document.createElement('img');
    img.src = src;
    img.alt = gate.dataset.remoteImgAlt ?? '';
    img.loading = 'lazy';
    img.className = 'a2ui-image';
    gate.replaceWith(img);
  }

  function handleProseKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement | null;
    const localChip = target?.closest<HTMLElement>('[data-copy-path]');
    if (localChip?.dataset.copyPath) {
      event.preventDefault();
      copyLocalLinkPath(localChip.dataset.copyPath);
    }
  }

  return (
    <div class={['md-content', { 'is-streaming': props.streaming }]}>
      <For each={segments()} keyed={(seg) => seg.key}>
        {(segAccessor, segIndex) => (
          <Show
            when={segAccessor().kind === 'markdown'}
            fallback={(() => {
              const segment = segAccessor();
              if (segment.kind === 'mermaid') {
                return <MermaidBlockView code={segment.code} streaming={props.streaming} />;
              }
              if (segment.kind === 'chart') {
                const parsed = props.streaming ? null : parseInlineChartSpec(segment.code);
                return parsed ? (
                  <InlineChartBlock spec={parsed} raw={segment.code} />
                ) : (
                  <CodeBlockView lang="json" code={segment.code} />
                );
              }
              if (segment.kind === 'html_artifact') {
                return (
                  <HtmlArtifactFrame
                    title={
                      segment.lang === 'svg' ? t('desktop.execution.svgPreview') : t('desktop.execution.htmlPreview')
                    }
                    html={segment.code}
                    lang={segment.lang}
                    defaultView={segment.defaultView}
                    streaming={props.streaming}
                    onSendMessage={props.onArtifactMessage}
                    onInsertDraft={props.onArtifactDraft}
                    onNotice={props.onNotice}
                  />
                );
              }
              if (segment.kind === 'a2ui') {
                const parsed = parseA2uiText(segment.code);
                return parsed.length > 0 ? (
                  <A2uiCard
                    block={{
                      id: `md-a2ui-${segment.index}`,
                      kind: 'a2ui',
                      surfaceId: `md-surface-${segment.index}`,
                      messages: parsed,
                    }}
                    scopeKey={props.scopeKey}
                    disabled={props.disabled || props.streaming}
                    onAction={props.onA2uiAction}
                  />
                ) : (
                  <CodeBlockView lang="json" code={segment.code} />
                );
              }
              return (
                <CodeBlockView
                  lang={segment.kind === 'code' ? segment.lang : ''}
                  code={segment.kind === 'code' ? segment.code : ''}
                  streaming={props.streaming}
                />
              );
            })()}
          >
            <div
              class={['md-prose', { 'is-streaming-tail': props.streaming && segIndex() === segments().length - 1 }]}
              onClick={handleProseClick}
              onKeyDown={handleProseKeyDown}
              innerHTML={renderProseHtml(
                (() => {
                  const s = segAccessor();
                  return s.kind === 'markdown' ? s.text : '';
                })(),
                remoteChatContentEnabled(),
                t('desktop.execution.loadImage'),
              )}
            />
          </Show>
        )}
      </For>
      <Show when={isVeryLong()}>
        <button type="button" class="text-link md-expand-btn" onClick={() => setExpandedLong(true)}>
          {t('desktop.execution.showFullMessageKChars', { length1000: Math.round(props.text.length / 1000) })}
        </button>
      </Show>
    </div>
  );
}
