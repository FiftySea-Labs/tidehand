/**
 * Supported locales, preference types, and fallback resolution for TideHand.
 */

export const SUPPORTED_LOCALES = ['en', 'zh-CN'] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/**
 * Reserved for future system-following preference without breaking callers.
 * UI currently exposes `en` and `zh-CN` with `en` as the default.
 */
export type LanguagePreference = SupportedLocale | 'system';

export const DEFAULT_LOCALE: SupportedLocale = 'en';

export const FALLBACK_CHAIN: Readonly<Record<SupportedLocale, readonly SupportedLocale[]>> = {
  en: ['en'],
  'zh-CN': ['zh-CN', 'en'],
};

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === 'en' || value === 'zh-CN';
}

export function normalizeLocale(raw: unknown): SupportedLocale {
  if (typeof raw !== 'string') return DEFAULT_LOCALE;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'zh' || trimmed.startsWith('zh-')) return 'zh-CN';
  if (trimmed === 'en' || trimmed.startsWith('en-')) return 'en';
  return DEFAULT_LOCALE;
}

export function resolveLocale(preference: LanguagePreference | unknown, systemLocale?: string): SupportedLocale {
  if (isSupportedLocale(preference)) return preference;
  if (preference === 'system' && systemLocale) {
    return normalizeLocale(systemLocale);
  }
  return DEFAULT_LOCALE;
}

/**
 * Returns the locale-conventional weekday order (0 = Sunday .. 6 = Saturday).
 */
export function weekdayOrder(locale: SupportedLocale): readonly number[] {
  return locale === 'en' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
}

/**
 * Picks the display name from an external catalog item that carries an optional
 * English alternate alongside its primary name.
 */
export function resolveCatalogDisplayName(
  locale: SupportedLocale,
  primaryName: string,
  englishAlternate?: string,
): string {
  return locale === 'en' ? (englishAlternate ?? primaryName) : primaryName;
}

/**
 * Returns true when the locale targets Mainland China region defaults (e.g. provider ordering).
 */
export function isCnRegionLocale(locale: SupportedLocale): boolean {
  return locale === 'zh-CN';
}

/**
 * Human-readable language directive for LLM system prompts.
 */
export function localePromptLabel(locale: SupportedLocale): string {
  return locale === 'zh-CN' ? 'Simplified Chinese (简体中文)' : 'English';
}
