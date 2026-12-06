import { type DesktopStaticKey, translateForDesktop } from '@tidehand/i18n/desktop';
import { type DesktopLanguage, findSettingsPlace } from '../../../../shared/settings-places';
import { matchPinyinHighlights } from './pinyin';
import { SETTINGS_SEARCH_ENTRIES } from './registry';
import type { SettingSearchEntry, SettingsSearchRuntimeContext } from './types';

export interface IndexedSettingDocument {
  entry: SettingSearchEntry;
  displayTitle: string;
  displaySection: string;
  displayPlace: string;
  normalizedTitles: readonly string[];
  cjkTitle: string;
  sectionText: string;
  placeText: string;
  optionsText: string;
  synonymsText: string;
  fullHaystack: string;
}

export interface SettingSearchMatch {
  doc: IndexedSettingDocument;
  score: number;
  titleHighlights?: [number, number][];
}

const HAS_HAN_RE = /\p{Script=Han}/u;
const zhSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
    : null;

const SYNONYM_CLUSTER_KEYS: readonly DesktopStaticKey[] = [
  'desktop.search.synonyms.darkMode',
  'desktop.search.synonyms.accentIcon',
  'desktop.search.synonyms.typography',
  'desktop.search.synonyms.shortcuts',
  'desktop.search.synonyms.language',
  'desktop.search.synonyms.profile',
  'desktop.search.synonyms.background',
  'desktop.search.synonyms.models',
  'desktop.search.synonyms.runtimes',
  'desktop.search.synonyms.channels',
  'desktop.search.synonyms.remote',
  'desktop.search.synonyms.capabilities',
  'desktop.search.synonyms.permissions',
  'desktop.search.synonyms.usage',
  'desktop.search.synonyms.data',
  'desktop.search.synonyms.diagnostics',
  'desktop.search.synonyms.updates',
  'desktop.search.synonyms.voice',
  'desktop.search.synonyms.notifications',
];

let cachedSynonymIndex: Map<string, Set<string>> | null = null;

function getSynonymIndex(): Map<string, Set<string>> {
  if (cachedSynonymIndex) return cachedSynonymIndex;
  const tEn = translateForDesktop('en');
  const tZh = translateForDesktop('zh-CN');
  const map = new Map<string, Set<string>>();

  for (const key of SYNONYM_CLUSTER_KEYS) {
    const raw = `${tEn(key)},${tZh(key)}`;
    const terms = raw
      .split(/[,，]+/)
      .map((term) => normalizeSearchText(term))
      .filter(Boolean);
    const cluster = new Set(terms);
    for (const term of terms) {
      const existing = map.get(term);
      if (existing) {
        for (const item of cluster) existing.add(item);
      } else {
        map.set(term, new Set(cluster));
      }
    }
  }

  cachedSynonymIndex = map;
  return map;
}

export function normalizeSearchText(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[·•/|\\,，、_-]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tokenizeSearchQuery(normalized: string): string[] {
  if (!normalized) return [];
  if (HAS_HAN_RE.test(normalized) && zhSegmenter) {
    const words = Array.from(zhSegmenter.segment(normalized))
      .filter((seg) => seg.isWordLike)
      .map((seg) => seg.segment.trim())
      .filter(Boolean);
    if (words.length > 0) return words;
  }
  return normalized.split(' ').filter(Boolean);
}

/**
 * Finds all case-insensitive substring highlight ranges `[start, end)` on `text`
 * for the given query string.
 */
export function findSubstringHighlights(text: string, rawQuery: string): [number, number][] | undefined {
  const needle = rawQuery.trim().toLocaleLowerCase();
  if (!needle) return undefined;
  const lowered = text.toLocaleLowerCase();
  if (lowered.length !== text.length) return undefined;
  const ranges: [number, number][] = [];
  let cursor = 0;
  let idx = lowered.indexOf(needle, cursor);
  while (idx >= 0) {
    ranges.push([idx, idx + needle.length]);
    cursor = idx + needle.length;
    idx = lowered.indexOf(needle, cursor);
  }
  return ranges.length > 0 ? ranges : undefined;
}

/**
 * Matches a general text label (such as a BOT, Flow, or Group Chat name)
 * against a normalized query with substring, token-AND, and lazy Pinyin support.
 */
export function scoreTextMatch(
  displayText: string,
  extraHaystack: string,
  rawQuery: string,
): { score: number; highlights?: [number, number][] } | null {
  const normalizedQuery = normalizeSearchText(rawQuery);
  if (!normalizedQuery) return null;
  const tokens = tokenizeSearchQuery(normalizedQuery);
  const titleNorm = normalizeSearchText(displayText);
  const fullNorm = normalizeSearchText(`${displayText} ${extraHaystack}`);

  if (titleNorm === normalizedQuery) {
    return { score: 1000, highlights: [[0, displayText.length]] };
  }
  if (titleNorm.startsWith(normalizedQuery)) {
    return { score: 720, highlights: findSubstringHighlights(displayText, rawQuery) };
  }
  if (titleNorm.includes(normalizedQuery)) {
    return { score: 560, highlights: findSubstringHighlights(displayText, rawQuery) };
  }

  const pinyinRanges = matchPinyinHighlights(displayText, normalizedQuery);
  if (pinyinRanges) {
    return { score: 540, highlights: pinyinRanges };
  }

  if (tokens.length > 0 && tokens.every((tok) => titleNorm.includes(tok))) {
    return { score: 460, highlights: findSubstringHighlights(displayText, tokens[0] ?? '') };
  }
  if (fullNorm.includes(normalizedQuery)) {
    return { score: 260 };
  }
  if (tokens.length > 0 && tokens.every((tok) => fullNorm.includes(tok))) {
    return { score: 200 };
  }
  return null;
}

/**
 * Builds bilingual pre-indexed documents for all visible settings entries.
 */
export function buildSettingSearchDocuments(
  locale: DesktopLanguage,
  ctx: SettingsSearchRuntimeContext,
): IndexedSettingDocument[] {
  const tCur = translateForDesktop(locale);
  const tEn = translateForDesktop('en');
  const tZh = translateForDesktop('zh-CN');

  return SETTINGS_SEARCH_ENTRIES.filter((entry) => !entry.isVisible || entry.isVisible(ctx)).map((entry) => {
    const place = findSettingsPlace(entry.placeId);
    const displayTitle = tCur(entry.titleKey);
    const displaySection = tCur(entry.sectionKey);
    const displayPlace = tCur(place.titleKey);

    const primaryTitle = normalizeSearchText(tEn(entry.titleKey));
    const secondaryTitle = normalizeSearchText(tZh(entry.titleKey));
    const normalizedTitles = [primaryTitle, secondaryTitle];
    const cjkTitle = secondaryTitle;
    const sectionText = normalizeSearchText(`${tEn(entry.sectionKey)} ${tZh(entry.sectionKey)}`);
    const placeText = normalizeSearchText(
      `${place.id} ${tEn(place.titleKey)} ${tZh(place.titleKey)} ${tEn(place.keywordsKey)} ${tZh(place.keywordsKey)}`,
    );
    const descText = entry.descriptionKey
      ? normalizeSearchText(`${tEn(entry.descriptionKey)} ${tZh(entry.descriptionKey)}`)
      : '';
    const optionsText = normalizeSearchText(
      (entry.options ?? [])
        .filter((opt) => !opt.isVisible || opt.isVisible(ctx))
        .flatMap((opt) => [
          tEn(opt.labelKey),
          tZh(opt.labelKey),
          opt.descriptionKey ? tEn(opt.descriptionKey) : '',
          opt.descriptionKey ? tZh(opt.descriptionKey) : '',
        ])
        .join(' '),
    );
    const synonymsText = normalizeSearchText(
      [...(entry.synonymKeys ?? []).flatMap((key) => [tEn(key), tZh(key)]), ...(entry.legacyAliases ?? [])].join(' '),
    );

    const fullHaystack = normalizeSearchText(
      `${entry.id} ${primaryTitle} ${secondaryTitle} ${sectionText} ${placeText} ${descText} ${optionsText} ${synonymsText}`,
    );

    return {
      entry,
      displayTitle,
      displaySection,
      displayPlace,
      normalizedTitles,
      cjkTitle,
      sectionText,
      placeText,
      optionsText,
      synonymsText,
      fullHaystack,
    };
  });
}

function tokenMatchesWithSynonyms(
  haystack: string,
  token: string,
  synIndex: Map<string, Set<string>>,
): {
  direct: boolean;
  synonym: boolean;
} {
  if (haystack.includes(token)) return { direct: true, synonym: false };
  const cluster = synIndex.get(token);
  if (cluster) {
    for (const candidate of cluster) {
      if (haystack.includes(candidate)) return { direct: false, synonym: true };
    }
  }
  return { direct: false, synonym: false };
}

/**
 * Scores and ranks settings documents with bilingual matching, CJK word
 * segmentation, curated synonym expansion, and lazy Pinyin matching.
 */
export function searchSettingDocuments(
  docs: readonly IndexedSettingDocument[],
  rawQuery: string,
  options?: { limit?: number; contextBoost?: number; recentIds?: ReadonlySet<string> },
): SettingSearchMatch[] {
  const normalizedQuery = normalizeSearchText(rawQuery);
  if (!normalizedQuery) return [];
  const tokens = tokenizeSearchQuery(normalizedQuery);
  const synIndex = getSynonymIndex();
  const contextBoost = options?.contextBoost ?? 0;
  const recentIds = options?.recentIds;

  const hits: { match: SettingSearchMatch; order: number }[] = [];

  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]!;
    let score = 0;
    let titleHighlights: [number, number][] | undefined;

    if (doc.normalizedTitles.some((title) => title === normalizedQuery)) {
      score += 1000;
      titleHighlights = [[0, doc.displayTitle.length]];
    } else if (doc.normalizedTitles.some((title) => title.startsWith(normalizedQuery))) {
      score += 720;
      titleHighlights = findSubstringHighlights(doc.displayTitle, rawQuery);
    } else if (doc.normalizedTitles.some((title) => title.includes(normalizedQuery))) {
      score += 560;
      titleHighlights = findSubstringHighlights(doc.displayTitle, rawQuery);
    } else {
      const pinyinRanges =
        matchPinyinHighlights(doc.displayTitle, normalizedQuery) ??
        matchPinyinHighlights(doc.cjkTitle, normalizedQuery);
      if (pinyinRanges) {
        score += 550;
        if (HAS_HAN_RE.test(doc.displayTitle)) {
          titleHighlights = matchPinyinHighlights(doc.displayTitle, normalizedQuery) ?? undefined;
        }
      }
    }

    if (score === 0) {
      const titleBoth = doc.normalizedTitles.join(' ');
      if (tokens.length > 0 && tokens.every((tok) => titleBoth.includes(tok))) {
        score += 460;
        titleHighlights = findSubstringHighlights(doc.displayTitle, tokens[0] ?? '');
      }
    }

    if (doc.optionsText.includes(normalizedQuery)) {
      score += 340;
    }
    if (doc.sectionText.includes(normalizedQuery) || doc.placeText.includes(normalizedQuery)) {
      score += 260;
    }

    if (score === 0) {
      let allMatched = tokens.length > 0;
      let usedSynonymOnly = false;
      for (const tok of tokens) {
        const res = tokenMatchesWithSynonyms(doc.fullHaystack, tok, synIndex);
        if (!res.direct && !res.synonym) {
          // Also check Pinyin against Chinese title/section/place for multi-token or single ASCII queries
          const pyHit =
            matchPinyinHighlights(doc.cjkTitle, tok) ??
            matchPinyinHighlights(doc.placeText, tok) ??
            matchPinyinHighlights(doc.sectionText, tok);
          if (!pyHit) {
            allMatched = false;
            break;
          }
          usedSynonymOnly = true;
        } else if (res.synonym && !res.direct) {
          usedSynonymOnly = true;
        }
      }
      if (!allMatched) continue;
      score += usedSynonymOnly ? 160 : 220;
    }

    if (recentIds?.has(doc.entry.id) || recentIds?.has(`setting:${doc.entry.id}`)) {
      score += 60;
    }
    score += contextBoost;

    hits.push({
      match: { doc, score, titleHighlights },
      order: i,
    });
  }

  hits.sort((a, b) => b.match.score - a.match.score || a.order - b.order);
  const limit = options?.limit ?? 18;
  return hits.slice(0, limit).map((item) => item.match);
}
