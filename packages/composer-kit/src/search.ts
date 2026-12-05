/**
 * Zero-dependency CJK Pinyin initials + multi-tier fuzzy/frecency candidate ranker.
 *
 * Uses `Intl.Collator('zh-Hans-CN')` against the 23 standard Pinyin initial boundary
 * characters, working identically in Node, Electron/V8, and React Native Hermes with
 * zero third-party bundle overhead.
 */

import type { MentionKind } from './wire';

export interface MentionCandidate {
  kind: MentionKind;
  id: string;
  label: string;
  subtitle?: string;
  meta?: string;
  /** Workspace relative path for `file` / `dir`. */
  relPath?: string;
  size?: number;
  updatedAt?: number;
  /** True for active group members when composing inside a Multi-BOT group chat. */
  groupMember?: boolean;
  /** True for the group's default lead BOT. */
  lead?: boolean;
  /** True when this Skill is already permanently bound to the current BOT. */
  bound?: boolean;
  /** Optional status label for Flow / BOT. */
  statusLabel?: string;
  /** Optional MIME type hint for `file` / `attachment` visual icon resolution. */
  mimeType?: string;
  /** Optional coarse attachment kind (`image` | `file`) for staged attachment candidates. */
  attachmentKind?: 'image' | 'file';
}

export type MentionFilterCategory = 'all' | 'members' | 'files' | 'bots' | 'skills' | 'flows_sessions';

export interface RankedMentionCandidate {
  item: MentionCandidate;
  score: number;
  /** Highlight ranges `[start, end)` inside `item.label`. */
  matchRanges: Array<[number, number]>;
}

// Pinyin initial collator boundaries encoded via Unicode escapes (U+554A..U+531D) to keep source ASCII-clean.
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['a', '\u554a'],
  ['b', '\u82ad'],
  ['c', '\u64e6'],
  ['d', '\u642d'],
  ['e', '\u86fe'],
  ['f', '\u53d1'],
  ['g', '\u5676'],
  ['h', '\u54c8'],
  ['j', '\u8ba5'],
  ['k', '\u5580'],
  ['l', '\u5783'],
  ['m', '\u5988'],
  ['n', '\u62ff'],
  ['o', '\u54e6'],
  ['p', '\u556a'],
  ['q', '\u671f'],
  ['r', '\u7136'],
  ['s', '\u6492'],
  ['t', '\u584c'],
  ['w', '\u6316'],
  ['x', '\u6614'],
  ['y', '\u538b'],
  ['z', '\u531d'],
];

const zhCollator =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('zh-Hans-CN', { sensitivity: 'base' })
    : undefined;

const pinyinInitialCache = new Map<string, string>();
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

/** Returns the ASCII Pinyin initial (`a`..`z`) for a single CJK character, or `''`. */
export function cjkCharPinyinInitial(ch: string): string {
  if (!ch || !CJK_CHAR_RE.test(ch) || !zhCollator) return '';
  const cached = pinyinInitialCache.get(ch);
  if (cached !== undefined) return cached;
  let initial = '';
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i--) {
    const [letter, boundaryChar] = PINYIN_BOUNDARIES[i]!;
    if (zhCollator.compare(ch, boundaryChar) >= 0) {
      initial = letter;
      break;
    }
  }
  if (pinyinInitialCache.size > 4096) pinyinInitialCache.clear();
  pinyinInitialCache.set(ch, initial);
  return initial;
}

/**
 * Builds an initials string aligned 1:1 with character indices of `input`
 * (ASCII letters keep lowercase themselves; CJK chars map to their Pinyin initial).
 */
export function buildInitialsSignature(input: string): { letters: string; indices: number[] } {
  let letters = '';
  const indices: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (CJK_CHAR_RE.test(ch)) {
      const py = cjkCharPinyinInitial(ch);
      if (py) {
        letters += py;
        indices.push(i);
      }
    } else if (/[A-Za-z0-9]/.test(ch)) {
      letters += ch.toLowerCase();
      indices.push(i);
    }
  }
  return { letters, indices };
}

function mergeRanges(indices: number[]): Array<[number, number]> {
  if (indices.length === 0) return [];
  const ranges: Array<[number, number]> = [];
  let start = indices[0]!;
  let prev = start;
  for (let i = 1; i < indices.length; i++) {
    const cur = indices[i]!;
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

function matchSubsequence(haystack: string, needle: string): number[] | undefined {
  const hits: number[] = [];
  let hi = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const target = needle[ni]!;
    const found = haystack.indexOf(target, hi);
    if (found < 0) return undefined;
    hits.push(found);
    hi = found + 1;
  }
  return hits;
}

function categoryMatches(item: MentionCandidate, category: MentionFilterCategory): boolean {
  if (category === 'all') return true;
  if (category === 'members') return item.kind === 'all' || (item.kind === 'bot' && item.groupMember === true);
  if (category === 'files') return item.kind === 'file' || item.kind === 'dir' || item.kind === 'attachment';
  if (category === 'bots') return item.kind === 'bot' || item.kind === 'all';
  if (category === 'skills') return item.kind === 'skill';
  if (category === 'flows_sessions') return item.kind === 'flow' || item.kind === 'session';
  return true;
}

export function candidateRecencyKey(item: Pick<MentionCandidate, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function rankMentionCandidates(
  candidates: readonly MentionCandidate[],
  rawQuery: string,
  options?: {
    category?: MentionFilterCategory;
    isGroupChat?: boolean;
    recencyMap?: Readonly<Record<string, number>>;
    now?: number;
    limit?: number;
    directoryPrefix?: string;
  },
): RankedMentionCandidate[] {
  const category = options?.category ?? 'all';
  const q = rawQuery.trim().normalize('NFKC').toLowerCase();
  const now = options?.now ?? Date.now();
  const recencyMap = options?.recencyMap;
  const limit = options?.limit ?? 12;
  const dirPrefix = options?.directoryPrefix?.replace(/\/+$/, '');

  const ranked: RankedMentionCandidate[] = [];

  for (const item of candidates) {
    if (!categoryMatches(item, category)) continue;

    // Optional directory drill-down filter for `@dir/` navigation.
    if (dirPrefix) {
      if (item.kind !== 'file' && item.kind !== 'dir') continue;
      const p = (item.relPath ?? item.id).replace(/^\/+/, '');
      if (!p.startsWith(`${dirPrefix}/`)) continue;
    }

    const recencyTs = recencyMap?.[candidateRecencyKey(item)];
    const recencyBoost =
      typeof recencyTs === 'number' && recencyTs > 0
        ? Math.max(0, 160 - Math.floor(Math.max(0, now - recencyTs) / (1000 * 60 * 60 * 6)))
        : 0;

    if (!q) {
      // Empty query ordering: curated calm defaults by conversation context.
      let base = 100;
      if (options?.isGroupChat) {
        if (item.kind === 'all') base = 900;
        else if (item.kind === 'bot' && item.groupMember) base = item.lead ? 820 : 760;
        else if (item.kind === 'attachment') base = 460;
        else if (item.kind === 'file' || item.kind === 'dir') base = 420;
        else if (item.kind === 'skill') base = 360;
        else if (item.kind === 'flow') base = 320;
        else base = 260;
      } else {
        if (item.kind === 'attachment') base = 580;
        else if (item.kind === 'file') base = 540;
        else if (item.kind === 'dir') base = 520;
        else if (item.kind === 'bot') base = 480;
        else if (item.kind === 'skill') base = item.bound ? 460 : 420;
        else if (item.kind === 'flow') base = 380;
        else if (item.kind === 'session') base = 340;
      }
      ranked.push({ item, score: base + recencyBoost, matchRanges: [] });
      continue;
    }

    const labelNorm = item.label.normalize('NFKC').toLowerCase();
    const subNorm = (item.subtitle ?? '').normalize('NFKC').toLowerCase();
    const pathNorm = (item.relPath ?? '').normalize('NFKC').toLowerCase();

    let matchScore = -1;
    let matchRanges: Array<[number, number]> = [];

    if (
      item.kind === 'all' &&
      ('all'.startsWith(q) ||
        'everyone'.startsWith(q) ||
        '\u6240\u6709\u4eba'.startsWith(q) ||
        '\u5168\u4f53'.startsWith(q))
    ) {
      matchScore = 1050;
      matchRanges = [[0, item.label.length]];
    } else if (labelNorm === q) {
      matchScore = 1000;
      matchRanges = [[0, item.label.length]];
    } else if (labelNorm.startsWith(q)) {
      matchScore = 840 - Math.min(40, labelNorm.length);
      matchRanges = [[0, q.length]];
    } else {
      const idx = labelNorm.indexOf(q);
      if (idx >= 0) {
        const atWord = idx === 0 || /[\s\-_/.]/.test(labelNorm[idx - 1] ?? '');
        matchScore = (atWord ? 680 : 540) - Math.min(40, idx);
        matchRanges = [[idx, idx + q.length]];
      }
    }

    // Try CJK Pinyin initials match (e.g., ASCII initials against CJK display names).
    if (matchScore < 0 && /^[a-z0-9]+$/.test(q)) {
      const sig = buildInitialsSignature(item.label);
      const pyIdx = sig.letters.indexOf(q);
      if (pyIdx >= 0) {
        const hitIndices = sig.indices.slice(pyIdx, pyIdx + q.length);
        matchScore = pyIdx === 0 ? 620 : 460;
        matchRanges = mergeRanges(hitIndices);
      } else {
        const pySub = matchSubsequence(sig.letters, q);
        if (pySub) {
          matchScore = 360;
          matchRanges = mergeRanges(pySub.map((i) => sig.indices[i]!));
        }
      }
    }

    // Try label subsequence fuzzy match.
    if (matchScore < 0) {
      const seq = matchSubsequence(labelNorm, q);
      if (seq) {
        matchScore = 320 - Math.min(40, labelNorm.length);
        matchRanges = mergeRanges(seq);
      }
    }

    // Try relative path / subtitle substring match.
    if (matchScore < 0 && pathNorm && pathNorm.includes(q)) {
      matchScore = 290 - Math.min(60, pathNorm.length / 2);
    } else if (matchScore < 0 && subNorm && subNorm.includes(q)) {
      matchScore = 240;
    } else if (matchScore < 0 && pathNorm) {
      const seqPath = matchSubsequence(pathNorm, q);
      if (seqPath) matchScore = 180;
    }

    if (matchScore < 0) continue;

    // Gentle context relevance bonus.
    let contextBonus = 0;
    if (options?.isGroupChat && item.groupMember) contextBonus += 45;
    if (item.bound) contextBonus += 15;

    ranked.push({
      item,
      score: matchScore + recencyBoost + contextBonus,
      matchRanges,
    });
  }

  ranked.sort(
    (a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label) || a.item.id.localeCompare(b.item.id),
  );
  return ranked.slice(0, Math.max(0, limit));
}
