import { createSignal } from 'solid-js';

type PinyinMatchFn = (
  text: string,
  pinyin: string,
  options?: { precision?: 'first' | 'start' | 'every' | 'any'; insensitive?: boolean; continuous?: boolean },
) => number[] | null;

let loadedMatch: PinyinMatchFn | null = null;
let loadPromise: Promise<PinyinMatchFn | null> | null = null;
const [pinyinReady, setPinyinReady] = createSignal(false);

/**
 * Lazily imports `pinyin-pro` on first search interaction so application cold
 * start pays zero bundle or parse cost.
 */
export function preloadPinyinMatcher(): Promise<boolean> {
  if (loadedMatch) return Promise.resolve(true);
  if (!loadPromise) {
    loadPromise = import('pinyin-pro')
      .then((mod) => {
        if (typeof mod.match === 'function') {
          loadedMatch = mod.match as PinyinMatchFn;
          setPinyinReady(true);
          return loadedMatch;
        }
        return null;
      })
      .catch(() => null);
  }
  return loadPromise.then((fn) => Boolean(fn));
}

export function isPinyinMatcherReady(): boolean {
  return pinyinReady();
}

export function setPinyinMatcherForTest(fn: PinyinMatchFn | null): void {
  loadedMatch = fn;
  setPinyinReady(Boolean(fn));
}

const ASCII_QUERY_RE = /^[a-z0-9]{2,32}$/i;
const HAS_HAN_RE = /\p{Script=Han}/u;

/**
 * Converts a sorted array of matched character indices into merged `[start, end)`
 * highlight ranges suitable for rendering `<mark>` spans.
 */
export function indicesToHighlightRanges(indices: readonly number[]): [number, number][] {
  if (indices.length === 0) return [];
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev + 1]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev + 1]);
  return ranges;
}

/**
 * Attempts Pinyin full/initial matching of an ASCII query against CJK text.
 * Returns merged highlight ranges on the original text, or `null` when unmatched
 * or while the dynamic chunk has not yet finished loading.
 */
export function matchPinyinHighlights(text: string, asciiQuery: string): [number, number][] | null {
  if (!loadedMatch) return null;
  const compact = asciiQuery.replace(/\s+/g, '');
  if (!ASCII_QUERY_RE.test(compact) || !HAS_HAN_RE.test(text)) return null;
  try {
    const indices = loadedMatch(text, compact, { precision: 'start', insensitive: true });
    if (Array.isArray(indices) && indices.length > 0) {
      return indicesToHighlightRanges(indices);
    }
    const initials = loadedMatch(text, compact, { precision: 'first', insensitive: true });
    if (Array.isArray(initials) && initials.length > 0) {
      return indicesToHighlightRanges(initials);
    }
  } catch {
    return null;
  }
  return null;
}
