/**
 * Purely offline EEA / UK / Switzerland privacy region detector.
 *
 * Used strictly to set conservative privacy defaults (Layer B+C anonymous
 * diagnostics default OFF in restricted regions, ON elsewhere) without making
 * any network or geolocation requests.
 */

const RESTRICTED_COUNTRIES = new Set([
  // EU / EEA member states
  'AT',
  'BE',
  'BG',
  'HR',
  'CY',
  'CZ',
  'DK',
  'EE',
  'FI',
  'FR',
  'DE',
  'GR',
  'HU',
  'IE',
  'IT',
  'LV',
  'LT',
  'LU',
  'MT',
  'NL',
  'PL',
  'PT',
  'RO',
  'SK',
  'SI',
  'ES',
  'SE',
  'IS',
  'LI',
  'NO',
  // UK, Switzerland, and European microstates / territories
  'GB',
  'CH',
  'AX',
  'GF',
  'GP',
  'MQ',
  'RE',
  'YT',
  'MF',
  'BL',
  'PM',
  'GI',
  'JE',
  'GG',
  'IM',
  'FO',
  'GL',
  'SJ',
  'MC',
  'SM',
  'VA',
  'AD',
]);

const RESTRICTED_NON_EUROPE_TIMEZONES = new Set([
  'Africa/Ceuta',
  'Arctic/Longyearbyen',
  'Atlantic/Azores',
  'Atlantic/Canary',
  'Atlantic/Faeroe',
  'Atlantic/Faroe',
  'Atlantic/Jan_Mayen',
  'Atlantic/Madeira',
  'Atlantic/Reykjavik',
  'America/Cayenne',
  'America/Guadeloupe',
  'America/Marigot',
  'America/Martinique',
  'America/Miquelon',
  'America/Nuuk',
  'America/Godthab',
  'America/Danmarkshavn',
  'America/Scoresbysund',
  'America/St_Barthelemy',
  'America/Thule',
  'Asia/Famagusta',
  'Asia/Nicosia',
  'Indian/Mayotte',
  'Indian/Reunion',
]);

const RESTRICTED_LEGACY_TIMEZONES = new Set([
  'CET',
  'EET',
  'Eire',
  'GB',
  'GB-Eire',
  'Iceland',
  'MET',
  'Poland',
  'Portugal',
  'WET',
]);

export interface RegionDetectionInput {
  timeZone?: string | null;
  locale?: string | null;
  countryCode?: string | null;
}

function extractRegionFromLocale(locale: string | undefined | null): string | undefined {
  if (!locale) return undefined;
  const normalized = locale.replace(/_/g, '-');
  const parts = normalized.split('-');
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (part && /^[A-Za-z]{2}$/.test(part)) {
      return part.toUpperCase();
    }
  }
  return undefined;
}

function isRestrictedTimeZone(timeZone: string | undefined | null): boolean {
  if (!timeZone) return false;
  const trimmed = timeZone.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('Europe/')) return true;
  if (RESTRICTED_NON_EUROPE_TIMEZONES.has(trimmed)) return true;
  if (RESTRICTED_LEGACY_TIMEZONES.has(trimmed)) return true;
  return false;
}

/**
 * Returns true if the device appears to be in EEA, UK, or Switzerland based
 * solely on local timezone or locale region subtag.
 */
export function isRestrictedPrivacyRegion(input?: RegionDetectionInput): boolean {
  if (input?.countryCode && RESTRICTED_COUNTRIES.has(input.countryCode.trim().toUpperCase())) {
    return true;
  }
  const timeZone =
    input?.timeZone !== undefined
      ? input.timeZone
      : (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone;
          } catch {
            return undefined;
          }
        })();
  if (isRestrictedTimeZone(timeZone)) return true;

  const locale =
    input?.locale !== undefined
      ? input.locale
      : (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().locale;
          } catch {
            return undefined;
          }
        })();
  const region = extractRegionFromLocale(locale);
  return Boolean(region && RESTRICTED_COUNTRIES.has(region));
}
