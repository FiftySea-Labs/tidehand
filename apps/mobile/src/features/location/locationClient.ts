/**
 * Mobile device context builder and foreground-only location reader.
 *
 * Privacy & reliability invariants:
 * - Requests foreground permission strictly Just-in-Time (never on launch).
 * - Uses 2-minute / 1000m cached fix first, falling back to Balanced accuracy
 *   with a 10-second timeout so battery and responsiveness stay predictable.
 * - City-precision snapshots resolve reverse geocoding on device and strip
 *   latitude/longitude physically before leaving the phone.
 */

import {
  normalizeMobileClientContext,
  normalizeMobileLocationSnapshot,
  type MobileClientContext,
  type MobileLocationPrecision,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import { getLocationCapabilityEnabled } from './locationPreferences';

const LAST_KNOWN_MAX_AGE_MS = 2 * 60_000;
const LAST_KNOWN_ACCURACY_METERS = 1_000;
const POSITION_FIX_TIMEOUT_MS = 10_000;

export interface ReverseGeocodeAddressLike {
  city?: string | null;
  district?: string | null;
  subregion?: string | null;
  region?: string | null;
  country?: string | null;
  isoCountryCode?: string | null;
}

export type DeviceLocationReading =
  | { status: 'found'; snapshot: MobileLocationSnapshot }
  | { status: 'disabled' | 'denied' | 'blocked' | 'unavailable' };

function cleanPart(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Formats a concise human-readable city/district label from reverse geocoding
 * output without duplicating identical region/city names (e.g. Shanghai / Beijing).
 */
export function formatReverseGeocodedPlace(place: ReverseGeocodeAddressLike | null | undefined): {
  label: string;
  city?: string;
  region?: string;
  countryCode?: string;
} | null {
  if (!place) return null;
  const region = cleanPart(place.region);
  const city = cleanPart(place.city) ?? cleanPart(place.subregion);
  const district = cleanPart(place.district);
  const country = cleanPart(place.country);
  const countryCode = cleanPart(place.isoCountryCode)?.toUpperCase();

  const parts: string[] = [];
  for (const candidate of [region, city, district]) {
    if (!candidate) continue;
    if (parts.some((existing) => existing === candidate || existing.includes(candidate))) continue;
    parts.push(candidate);
  }
  const label = parts.join(' ').trim() || country || countryCode || '';
  if (!label) return null;
  return {
    label: label.slice(0, 160),
    ...(city ? { city: city.slice(0, 80) } : {}),
    ...(region ? { region: region.slice(0, 80) } : {}),
    ...(countryCode ? { countryCode: countryCode.slice(0, 16) } : {}),
  };
}

/**
 * Builds a schema-validated mobile client context for `conversations.send`.
 * Pure TypeScript so Node unit tests can exercise it directly.
 */
export function buildMobileClientContext(params: {
  platform: 'ios' | 'android' | string;
  timezone?: string | null;
  locale?: string | null;
  location?: MobileLocationSnapshot | null;
}): MobileClientContext | null {
  const platform: 'ios' | 'android' = params.platform === 'android' ? 'android' : 'ios';
  const resolvedTz =
    cleanPart(params.timezone) ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch {
        return 'UTC';
      }
    })();
  const resolvedLocale =
    cleanPart(params.locale) ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
      } catch {
        return 'en-US';
      }
    })();

  return normalizeMobileClientContext({
    source: 'mobile',
    platform,
    timezone: resolvedTz,
    locale: resolvedLocale,
    ...(params.location ? { location: params.location } : {}),
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Reads the device's current foreground location using `expo-location`.
 * When `precision === 'city'`, resolves city/district via reverse geocoding
 * and strips coordinates before returning.
 */
export async function readCurrentDeviceLocation(options: {
  precision: MobileLocationPrecision;
  mayAskPermission: boolean;
}): Promise<DeviceLocationReading> {
  if (!getLocationCapabilityEnabled()) {
    return { status: 'disabled' };
  }

  let Location: typeof import('expo-location');
  try {
    Location = await import('expo-location');
  } catch {
    return { status: 'unavailable' };
  }

  try {
    const currentPerm = await Location.getForegroundPermissionsAsync();
    if (!currentPerm.granted) {
      if (!currentPerm.canAskAgain) return { status: 'blocked' };
      if (!options.mayAskPermission) return { status: 'denied' };
      const asked = await Location.requestForegroundPermissionsAsync();
      if (!asked.granted) {
        return { status: asked.canAskAgain ? 'denied' : 'blocked' };
      }
    }

    const fix =
      (await Location.getLastKnownPositionAsync({
        maxAge: LAST_KNOWN_MAX_AGE_MS,
        requiredAccuracy: LAST_KNOWN_ACCURACY_METERS,
      }).catch(() => null)) ??
      (await withTimeout(
        Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        }).catch(() => null),
        POSITION_FIX_TIMEOUT_MS,
      ));

    if (!fix) return { status: 'unavailable' };

    const geocoded = await withTimeout(
      Location.reverseGeocodeAsync({
        latitude: fix.coords.latitude,
        longitude: fix.coords.longitude,
      })
        .then((rows) => formatReverseGeocodedPlace(rows?.[0]))
        .catch(() => null),
      5_000,
    );

    const capturedAt = new Date(fix.timestamp || Date.now()).toISOString();

    if (options.precision === 'city') {
      if (!geocoded?.label) {
        // City mode strictly refuses to leak raw GPS coordinates when reverse geocoding fails.
        return { status: 'unavailable' };
      }
      const snapshot = normalizeMobileLocationSnapshot({
        precision: 'city',
        label: geocoded.label,
        city: geocoded.city,
        region: geocoded.region,
        countryCode: geocoded.countryCode,
        capturedAt,
      });
      return snapshot ? { status: 'found', snapshot } : { status: 'unavailable' };
    }

    const snapshot = normalizeMobileLocationSnapshot({
      precision: 'precise',
      label: geocoded?.label ?? `${fix.coords.latitude.toFixed(4)}, ${fix.coords.longitude.toFixed(4)}`,
      city: geocoded?.city,
      region: geocoded?.region,
      countryCode: geocoded?.countryCode,
      latitude: fix.coords.latitude,
      longitude: fix.coords.longitude,
      accuracyMeters: fix.coords.accuracy ?? null,
      capturedAt,
    });
    return snapshot ? { status: 'found', snapshot } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}
