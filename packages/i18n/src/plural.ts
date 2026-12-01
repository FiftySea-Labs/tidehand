/**
 * CLDR cardinal plural category resolver with pure-JS fallbacks for runtimes
 * where `Intl.PluralRules` may be absent or incomplete (such as older Hermes builds).
 */

export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

type PluralRule = (count: number) => PluralCategory;

const BUILTIN_RULES: Readonly<Record<string, PluralRule>> = {
  en: (count) => (count === 1 ? 'one' : 'other'),
  zh: () => 'other',
  ja: () => 'other',
  ko: () => 'other',
};

const pluralRulesCache = new Map<string, Intl.PluralRules | null>();

function getIntlPluralRules(locale: string): Intl.PluralRules | null {
  if (pluralRulesCache.has(locale)) {
    return pluralRulesCache.get(locale) ?? null;
  }
  if (typeof Intl === 'undefined' || typeof Intl.PluralRules !== 'function') {
    pluralRulesCache.set(locale, null);
    return null;
  }
  try {
    const rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
    return rules;
  } catch {
    pluralRulesCache.set(locale, null);
    return null;
  }
}

export function pluralCategory(locale: string, count: number): PluralCategory {
  const intl = getIntlPluralRules(locale);
  if (intl) {
    const selected = intl.select(count);
    if (
      selected === 'zero' ||
      selected === 'one' ||
      selected === 'two' ||
      selected === 'few' ||
      selected === 'many' ||
      selected === 'other'
    ) {
      return selected;
    }
  }
  const base = locale.split('-')[0]?.toLowerCase() ?? 'en';
  const fallback = BUILTIN_RULES[base] ?? BUILTIN_RULES.en;
  return fallback(count);
}
