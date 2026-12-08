import { z } from 'zod';
import { HostError, type Data } from '../../shared/host';
import { guardedFetch, readBodyLimited, type DnsLookupFn } from './net-guard';
import { defineBuiltinTool, parseToolArguments } from './tool-registry';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 16_000;
const HARD_MAX_CHARS = 40_000;
const FETCH_TIMEOUT_MS = 20_000;

export const webFetchSchema = z.strictObject({
  url: z.string().trim().min(1).max(2048).describe('Public HTTP or HTTPS URL to read.'),
  startIndex: z
    .number()
    .int()
    .min(0)
    .max(5_000_000)
    .optional()
    .describe('Character offset for paginated reading (default 0).'),
  maxChars: z
    .number()
    .int()
    .min(100)
    .max(HARD_MAX_CHARS)
    .optional()
    .describe('Max characters to return in this page (default 16000, min 100, max 40000).'),
});

export const WEB_FETCH_SPEC = defineBuiltinTool({
  name: 'web_fetch',
  domain: 'web',
  description: 'Fetch and read clean text/Markdown from a public HTTP(S) URL with offset pagination.',
  guidance:
    'Use web_fetch to read a specific public URL (e.g. from web_search or the user). Blocks private/loopback/metadata addresses for security.',
  schema: webFetchSchema,
  annotations: { readOnlyHint: true, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function resolveSafeHref(rawHref: string, baseUrl: string): string | null {
  const cleaned = decodeHtmlEntities(rawHref).trim();
  if (!cleaned || cleaned.startsWith('#')) return null;
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function isReadableContentType(contentType: string, bodySample: string): boolean {
  const mime = contentType.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  if (!mime) {
    return /^\s*(?:<!doctype\s+html|<html|<head|<body|\{|\[)/iu.test(bodySample);
  }
  if (mime.startsWith('text/')) return true;
  if (
    [
      'application/json',
      'application/xml',
      'application/xhtml+xml',
      'application/javascript',
      'application/ecmascript',
      'application/yaml',
      'application/x-yaml',
      'application/toml',
      'application/rss+xml',
      'application/atom+xml',
      'application/ld+json',
    ].includes(mime)
  ) {
    return true;
  }
  return mime.endsWith('+json') || mime.endsWith('+xml');
}

const MAX_HTML_STRIP_PASSES = 8;

function stripPatternFixedPoint(input: string, pattern: RegExp, replacement: string, maxPasses = MAX_HTML_STRIP_PASSES): string {
  let current = input;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = current.replace(pattern, replacement);
    if (next === current) break;
    current = next;
  }
  return current;
}

function stripHtmlTagsFixedPoint(input: string, replacement: string): string {
  return stripPatternFixedPoint(input, /<[^>]+>/gu, replacement);
}

/**
 * Lightweight, linear-time HTML-to-Markdown converter for WebFetch extraction.
 * Strips executable/non-content elements and blocks
 * dangerous URL schemes while preserving headings, lists, code, and links.
 */
export function htmlToMarkdown(rawHtml: string, baseUrl: string): { title: string; markdown: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(rawHtml);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/gu, ' ').trim()) : '';

  let text = stripPatternFixedPoint(rawHtml, /<!--[\s\S]*?-->/gu, '');
  text = stripPatternFixedPoint(
    text,
    /<(script|style|noscript|template|svg|iframe|object|embed|canvas|math)\b[^>]*>[\s\S]*?<\/\1>/giu,
    ' ',
  );
  // Re-strip comments in case nested markup reconstructed a comment token.
  text = stripPatternFixedPoint(text, /<!--[\s\S]*?-->/gu, '');

  // Preserve preformatted code blocks before collapsing whitespace.
  const codeBlocks: string[] = [];
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/giu, (_m, inner: string) => {
    const cleanCode = decodeHtmlEntities(stripHtmlTagsFixedPoint(inner, '')).trim();
    const token = `__TIDEHAND_CODE_BLOCK_${codeBlocks.length}__`;
    codeBlocks.push(`\n\`\`\`\n${cleanCode}\n\`\`\`\n`);
    return token;
  });

  // Headings h1-h6
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu, (_m, level: string, inner: string) => {
    const content = decodeHtmlEntities(stripHtmlTagsFixedPoint(inner, ''))
      .replace(/\s+/gu, ' ')
      .trim();
    return content ? `\n\n${'#'.repeat(Number(level))} ${content}\n\n` : '\n';
  });

  // Links <a href="...">label</a>
  text = text.replace(
    /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/giu,
    (_m, q1: string, q2: string, q3: string, inner: string) => {
      const rawHref = q1 ?? q2 ?? q3 ?? '';
      const label = decodeHtmlEntities(stripHtmlTagsFixedPoint(inner, ''))
        .replace(/\s+/gu, ' ')
        .trim();
      const safeUrl = resolveSafeHref(rawHref, baseUrl);
      if (!label && !safeUrl) return '';
      if (!safeUrl) return label;
      if (!label || label === safeUrl) return safeUrl;
      return `[${label}](${safeUrl})`;
    },
  );

  // Images with alt text
  text = text.replace(/<img\b[^>]*alt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/giu, (_m, q1: string, q2: string) => {
    const alt = decodeHtmlEntities((q1 ?? q2 ?? '').trim());
    return alt ? `[image: ${alt}]` : '';
  });

  // List items & structural line breaks
  text = text
    .replace(/<li\b[^>]*>/giu, '\n- ')
    .replace(/<\/li>/giu, '')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|section|article|header|footer|main|aside|nav|blockquote|tr|table|ul|ol|dl|dt|dd)>/giu, '\n\n')
    .replace(/<td\b[^>]*>|<th\b[^>]*>/giu, ' | ');
  text = stripHtmlTagsFixedPoint(text, ' ');

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  for (let i = 0; i < codeBlocks.length; i++) {
    text = text.replace(`__TIDEHAND_CODE_BLOCK_${i}__`, codeBlocks[i]!);
  }

  return { title, markdown: text.trim() };
}

export interface WebFetchDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}

export async function executeWebFetch(rawArgs: unknown, signal: AbortSignal, deps: WebFetchDeps = {}): Promise<Data> {
  const args = parseToolArguments(WEB_FETCH_SPEC.name, webFetchSchema, rawArgs, WEB_FETCH_SPEC.inputSchema);
  const startIndex = args.startIndex ?? 0;
  const maxChars = args.maxChars ?? DEFAULT_MAX_CHARS;

  const { response, finalUrl } = await guardedFetch(args.url, {
    method: 'GET',
    headers: {
      Accept: 'text/markdown, text/html, application/xhtml+xml, application/json, text/plain;q=0.9, */*;q=0.1',
      'User-Agent': 'TideHand/1.0 (+https://github.com/FiftySea-Labs/tidehand)',
    },
    signal,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxRedirects: 5,
    fetchImpl: deps.fetchImpl,
    lookupImpl: deps.lookupImpl,
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    const needsBrowser =
      response.status === 401 || response.status === 403 || response.status === 429 || response.status === 503;
    throw new HostError('WEB_FETCH_HTTP_ERROR', {
      status: response.status,
      url: finalUrl,
      ...(needsBrowser
        ? {
            browserFallbackRecommended: true,
            hint: `Static HTTP fetch received HTTP ${response.status}. If built-in browser tools are available, retry with browser_open({ url: "${finalUrl}" }).`,
          }
        : {}),
    });
  }

  const contentType = response.headers.get('content-type') ?? '';
  const { buffer, truncated: bodyTruncated } = await readBodyLimited(response.body, MAX_BODY_BYTES);
  const rawText = buffer.toString('utf8');

  if (!isReadableContentType(contentType, rawText.slice(0, 512))) {
    throw new HostError('WEB_FETCH_UNSUPPORTED_CONTENT', {
      contentType: contentType || 'unknown',
      url: finalUrl,
    });
  }

  const lowerMime = contentType.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  const looksHtml =
    lowerMime === 'text/html' ||
    lowerMime === 'application/xhtml+xml' ||
    (!lowerMime && /^\s*(?:<!doctype\s+html|<html)/iu.test(rawText.slice(0, 512)));

  let title = '';
  let extracted = rawText;
  if (looksHtml) {
    const converted = htmlToMarkdown(rawText, finalUrl);
    title = converted.title;
    extracted = converted.markdown;
  } else if (lowerMime === 'application/json' || lowerMime.endsWith('+json')) {
    try {
      extracted = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      extracted = rawText;
    }
  }

  const totalChars = extracted.length;
  const safeStart = Math.min(startIndex, totalChars);
  const endIndex = Math.min(safeStart + maxChars, totalChars);
  const content = extracted.slice(safeStart, endIndex);
  const hasMore = endIndex < totalChars;

  // Detect sparse JS-rendered SPA shells or anti-bot interstitials so the model
  // smoothly upgrades to `browser_open` in TideHand's built-in browser.
  const looksLikeJsShell =
    looksHtml &&
    ((rawText.length >= 1_200 && totalChars < 250 && /<script\b/iu.test(rawText)) ||
      /enable javascript|javascript is required|javascript is not available|just a moment\.\.\.|checking your browser|id=["'](?:root|app|__next|__nuxt)["']\s*>\s*<\/div>/iu.test(
        rawText,
      ));

  return {
    url: args.url,
    finalUrl,
    ...(title ? { title } : {}),
    contentType: lowerMime || 'text/plain',
    content,
    startIndex: safeStart,
    endIndex,
    totalChars,
    hasMore,
    truncated: bodyTruncated || hasMore,
    ...(hasMore ? { nextStartIndex: endIndex } : {}),
    ...(looksLikeJsShell
      ? {
          browserFallbackRecommended: true,
          browserFallbackHint:
            'This page appears to be a JS-rendered SPA, login wall, or challenge shell with minimal static text. Use browser_open and browser_snapshot/browser_read in TideHand’s built-in browser.',
        }
      : {}),
  };
}
