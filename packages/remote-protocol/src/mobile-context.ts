/**
 * Controlled mobile client context and interactive device capability contracts
 * shared between the mobile app and the desktop host gateway.
 *
 * Privacy invariants:
 * - City-level location snapshots physically strip latitude, longitude, and
 *   accuracyMeters so coarse sharing never transmits precise GPS coordinates.
 * - All string and payload lengths are strictly bounded against bloat.
 */

export const MOBILE_CONTEXT_CAPABILITY = 'mobile-context-v1';
export const MOBILE_DEVICE_HANDOFF_CAPABILITY = 'mobile-device-handoff-v1';

export const DEVICE_LOCATION_REQUEST_TYPE = 'device_location_request';
export const MAX_MOBILE_LOCATION_ACCURACY_METERS = 100_000;
export const MAX_MOBILE_CLIENT_CONTEXT_BYTES = 4_096;

export type MobileLocationPrecision = 'city' | 'precise';

export interface MobileLocationSnapshot {
  precision: MobileLocationPrecision;
  /** Human-readable city / district summary resolved on device (e.g. "Shanghai, Xuhui"). */
  label: string;
  city?: string;
  region?: string;
  countryCode?: string;
  /** Present ONLY when precision === 'precise'. Stripped unconditionally for 'city'. */
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number | null;
  capturedAt: string;
}

export interface MobileClientContext {
  source: 'mobile';
  platform: 'ios' | 'android';
  timezone: string;
  locale: string;
  location?: MobileLocationSnapshot;
}

function cleanBoundedString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function isFiniteInRange(raw: unknown, min: number, max: number): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= min && raw <= max;
}

function isValidIsoTimestamp(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && !Number.isNaN(Date.parse(trimmed));
}

/**
 * Validates and normalizes an untrusted location snapshot.
 * Enforces the city-precision stripping invariant (zero coordinates in city mode).
 */
export function normalizeMobileLocationSnapshot(raw: unknown): MobileLocationSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const precision: MobileLocationPrecision | null =
    rec.precision === 'city' ? 'city' : rec.precision === 'precise' ? 'precise' : null;
  if (!precision) return null;

  const capturedAt = isValidIsoTimestamp(rec.capturedAt) ? rec.capturedAt.trim() : null;
  if (!capturedAt) return null;

  const city = cleanBoundedString(rec.city, 80);
  const region = cleanBoundedString(rec.region, 80);
  const countryCode = cleanBoundedString(rec.countryCode, 16);
  const rawLabel = cleanBoundedString(rec.label, 160);

  if (precision === 'city') {
    const label = rawLabel ?? ([region, city].filter(Boolean).join(' ') || countryCode);
    if (!label) return null;
    return {
      precision: 'city',
      label,
      ...(city ? { city } : {}),
      ...(region ? { region } : {}),
      ...(countryCode ? { countryCode } : {}),
      capturedAt,
    };
  }

  if (!isFiniteInRange(rec.latitude, -90, 90) || !isFiniteInRange(rec.longitude, -180, 180)) {
    return null;
  }
  const accuracyMeters =
    rec.accuracyMeters === null || rec.accuracyMeters === undefined
      ? null
      : isFiniteInRange(rec.accuracyMeters, 0, MAX_MOBILE_LOCATION_ACCURACY_METERS)
        ? Math.round(rec.accuracyMeters)
        : null;
  const fallbackCoordLabel = `${rec.latitude.toFixed(4)}, ${rec.longitude.toFixed(4)}`;
  const label = rawLabel ?? ([region, city].filter(Boolean).join(' ') || fallbackCoordLabel);

  return {
    precision: 'precise',
    label,
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(countryCode ? { countryCode } : {}),
    latitude: rec.latitude,
    longitude: rec.longitude,
    accuracyMeters,
    capturedAt,
  };
}

/**
 * Validates and normalizes an untrusted mobile client context payload attached
 * to `conversations.send`. Returns null when invalid or exceeding byte budget.
 */
export function normalizeMobileClientContext(raw: unknown): MobileClientContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.source !== 'mobile') return null;
  const platform = rec.platform === 'ios' || rec.platform === 'android' ? rec.platform : null;
  if (!platform) return null;

  const timezone = cleanBoundedString(rec.timezone, 64);
  const locale = cleanBoundedString(rec.locale, 32);
  if (!timezone || !locale) return null;

  let location: MobileLocationSnapshot | undefined;
  if (rec.location !== undefined && rec.location !== null) {
    const parsedLocation = normalizeMobileLocationSnapshot(rec.location);
    if (!parsedLocation) return null;
    location = parsedLocation;
  }

  const normalized: MobileClientContext = {
    source: 'mobile',
    platform,
    timezone,
    locale,
    ...(location ? { location } : {}),
  };

  if (JSON.stringify(normalized).length > MAX_MOBILE_CLIENT_CONTEXT_BYTES) {
    return null;
  }
  return normalized;
}

export function encodeLocationAttentionAnswer(snapshot: MobileLocationSnapshot): string {
  const normalized = normalizeMobileLocationSnapshot(snapshot);
  if (!normalized) {
    throw new Error('INVALID_MOBILE_LOCATION_SNAPSHOT');
  }
  return JSON.stringify(normalized);
}

export function decodeLocationAttentionAnswer(raw: string): MobileLocationSnapshot | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || trimmed.length > MAX_MOBILE_CLIENT_CONTEXT_BYTES) return null;
  try {
    return normalizeMobileLocationSnapshot(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function locationPrecisionSatisfies(
  actual: MobileLocationPrecision,
  requested: MobileLocationPrecision,
): boolean {
  if (requested === 'city') return true;
  return actual === 'precise';
}
