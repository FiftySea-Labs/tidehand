import { parseInlineSpans, parseRichBlocks, type InlineMarkdownSpan, type RichContentBlock } from './botChatStore';
import { tokenizeCodeLine, type CodeToken } from './codeHighlight';

const RICH_BLOCKS_CACHE_MAX = 160;
const INLINE_SPANS_CACHE_MAX = 320;
const CODE_TOKENS_CACHE_MAX = 400;

const richBlocksCache = new Map<string, RichContentBlock[]>();
const inlineSpansCache = new Map<string, InlineMarkdownSpan[]>();
const codeLineTokensCache = new Map<string, CodeToken[]>();

let richBlocksCacheHits = 0;
let richBlocksCacheMisses = 0;

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export interface RichParseCacheOptions {
  /**
   * Set to `false` for transient streaming prefixes so intermediate parses never write to
   * or evict settled historical entries from the global LRU caches.
   */
  cache?: boolean;
}

/** Cached Markdown block parser so recycled/re-rendered chat rows skip redundant regex scans. */
export function parseRichBlocksCached(markdown: string, options?: RichParseCacheOptions): RichContentBlock[] {
  if (options?.cache === false) {
    const existing = richBlocksCache.get(markdown);
    if (existing) return existing;
    return parseRichBlocks(markdown);
  }
  const cached = lruGet(richBlocksCache, markdown);
  if (cached) {
    richBlocksCacheHits += 1;
    return cached;
  }
  richBlocksCacheMisses += 1;
  const parsed = parseRichBlocks(markdown);
  lruSet(richBlocksCache, markdown, parsed, RICH_BLOCKS_CACHE_MAX);
  return parsed;
}

/** Cached inline Markdown span parser. */
export function parseInlineSpansCached(text: string, options?: RichParseCacheOptions): InlineMarkdownSpan[] {
  if (options?.cache === false) {
    const existing = inlineSpansCache.get(text);
    if (existing) return existing;
    return parseInlineSpans(text);
  }
  const cached = lruGet(inlineSpansCache, text);
  if (cached) return cached;
  const parsed = parseInlineSpans(text);
  lruSet(inlineSpansCache, text, parsed, INLINE_SPANS_CACHE_MAX);
  return parsed;
}

/** Cached syntax highlighter per `(language, line)` pair. */
export function tokenizeCodeLineCached(line: string, language?: string): CodeToken[] {
  const key = `${language ?? ''}\u0000${line}`;
  const cached = lruGet(codeLineTokensCache, key);
  if (cached) return cached;
  const tokens = tokenizeCodeLine(line, language);
  lruSet(codeLineTokensCache, key, tokens, CODE_TOKENS_CACHE_MAX);
  return tokens;
}

/** Exposes parse cache metrics for unit tests and profiling harnesses. */
export function getRichContentCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: richBlocksCacheHits, misses: richBlocksCacheMisses, size: richBlocksCache.size };
}

export function resetRichContentCacheStats(): void {
  richBlocksCache.clear();
  inlineSpansCache.clear();
  codeLineTokensCache.clear();
  richBlocksCacheHits = 0;
  richBlocksCacheMisses = 0;
}
