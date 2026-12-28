/**
 * Shared auto-update policy types, semver comparator, custom feed URL validator,
 * and fail-open static policy.json parser used across desktop and mobile surfaces.
 */

export type UpdateSourceMode = 'official' | 'custom' | 'disabled';
export type UpdateChannel = 'stable' | 'beta';
export type UpdateSurface = 'desktop' | 'ios' | 'android';

/** Default read-only Cloudflare R2 static mirror for desktop updates (with GitHub Releases fallback). */
export const DEFAULT_DESKTOP_UPDATE_MIRROR_URL = 'https://ota.tidehand.app/desktop';

export interface ReleaseNotesEntry {
  version: string;
  publishedAt?: string;
  notes: string;
  notesByLocale?: Record<string, string>;
}

export interface UpdatePolicySurface {
  latestVersion: string;
  minimumVersion: string | null;
  releaseUrl?: string;
  storeUrl?: string;
  apkUrl?: string;
  fallbackApkUrl?: string;
  apkSha256?: string;
  notes?: string;
}

export interface UpdatePolicyDocument {
  schemaVersion: 1;
  updatedAt: string;
  surfaces: Partial<Record<UpdateSurface, UpdatePolicySurface>>;
}

export interface ForcedUpdateEvaluation {
  required: boolean;
  minimumVersion?: string;
  latestVersion?: string;
  installUrl?: string;
  notes?: string;
}

/**
 * Semver comparator supporting optional leading `v`, numeric segments, and prerelease tags.
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, '').split('+', 1)[0] ?? '';
    const [mainPart, prePart] = clean.split('-', 2);
    const nums = mainPart.split('.').map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre: prePart ?? '',
    };
  };
  const left = parse(a);
  const right = parse(b);
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (!left.pre && right.pre) return 1;
  if (left.pre && !right.pre) return -1;
  if (left.pre === right.pre) return 0;

  // Compare prerelease identifiers segment-by-segment per SemVer 2.0.0.
  const leftParts = left.pre.split('.');
  const rightParts = right.pre.split('.');
  const len = Math.max(leftParts.length, rightParts.length);
  for (let i = 0; i < len; i++) {
    const lp = leftParts[i];
    const rp = rightParts[i];
    if (lp === undefined) return -1;
    if (rp === undefined) return 1;
    const ln = /^\d+$/.test(lp) ? Number(lp) : null;
    const rn = /^\d+$/.test(rp) ? Number(rp) : null;
    if (ln !== null && rn !== null) {
      if (ln !== rn) return ln - rn;
    } else if (ln !== null) {
      return -1;
    } else if (rn !== null) {
      return 1;
    } else {
      const cmp = lp.localeCompare(rp);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

const SEMVER_PATTERN = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export function isValidSemver(value: unknown): value is string {
  return typeof value === 'string' && SEMVER_PATTERN.test(value.trim());
}

/**
 * Validates and normalizes a custom update feed base URL.
 * Enforces HTTPS without embedded credentials, query strings, or fragments
 * (loopback HTTP may be opted in solely for automated local testing).
 */
export function validateCustomUpdateFeedUrl(
  raw: string,
  options: { allowLoopbackHttp?: boolean } = {},
): { ok: true; url: string } | { ok: false; code: 'INVALID_URL' | 'HTTPS_REQUIRED' | 'CREDENTIALS_FORBIDDEN' } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: 'INVALID_URL' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'CREDENTIALS_FORBIDDEN' };
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(options.allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    return { ok: false, code: 'HTTPS_REQUIRED' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, code: 'INVALID_URL' };
  }
  const normalized = parsed.href.replace(/\/+$/, '');
  return { ok: true, url: normalized };
}

function isSafeInstallUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'itms-apps:' || parsed.protocol === 'market:';
  } catch {
    return false;
  }
}

function parseSurface(raw: unknown): UpdatePolicySurface | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isValidSemver(obj.latestVersion)) return undefined;
  const minimumVersion =
    obj.minimumVersion === null || obj.minimumVersion === undefined
      ? null
      : isValidSemver(obj.minimumVersion)
        ? obj.minimumVersion.trim().replace(/^v/i, '')
        : undefined;
  if (minimumVersion === undefined) return undefined;

  return {
    latestVersion: obj.latestVersion.trim().replace(/^v/i, ''),
    minimumVersion,
    ...(isSafeInstallUrl(obj.releaseUrl) ? { releaseUrl: obj.releaseUrl.trim() } : {}),
    ...(isSafeInstallUrl(obj.storeUrl) ? { storeUrl: obj.storeUrl.trim() } : {}),
    ...(isSafeInstallUrl(obj.apkUrl) ? { apkUrl: obj.apkUrl.trim() } : {}),
    ...(isSafeInstallUrl(obj.fallbackApkUrl) ? { fallbackApkUrl: obj.fallbackApkUrl.trim() } : {}),
    ...(typeof obj.apkSha256 === 'string' && SHA256_HEX_PATTERN.test(obj.apkSha256.trim())
      ? { apkSha256: obj.apkSha256.trim().toLowerCase() }
      : {}),
    ...(typeof obj.notes === 'string' && obj.notes.trim() ? { notes: obj.notes.trim().slice(0, 2_000) } : {}),
  };
}

/** Parses an untrusted static `policy.json` document; returns null on malformed payloads (fail-open). */
export function parseUpdatePolicyDocument(raw: unknown): UpdatePolicyDocument | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || typeof obj.updatedAt !== 'string') return null;
  if (!obj.surfaces || typeof obj.surfaces !== 'object' || Array.isArray(obj.surfaces)) return null;
  const rawSurfaces = obj.surfaces as Record<string, unknown>;
  const surfaces: Partial<Record<UpdateSurface, UpdatePolicySurface>> = {};
  for (const key of ['desktop', 'ios', 'android'] as const) {
    const parsed = parseSurface(rawSurfaces[key]);
    if (parsed) surfaces[key] = parsed;
  }
  return {
    schemaVersion: 1,
    updatedAt: obj.updatedAt,
    surfaces,
  };
}

/**
 * Evaluates whether a client must enter forced-update gating using four anti-lockout invariants:
 * 1. Missing/malformed policy fails open (never locks out).
 * 2. `minimumVersion` must be <= `latestVersion` (prevents blocking on an unreleased threshold).
 * 3. A valid navigable install URL must exist (never presents a dead-end blocking screen).
 * 4. Blocks strictly when `currentVersion < minimumVersion`.
 */
export function evaluatePolicyMinimumVersion(
  currentVersion: string,
  surface: UpdatePolicySurface | undefined,
): ForcedUpdateEvaluation {
  if (!surface || !surface.minimumVersion) return { required: false };
  if (!isValidSemver(currentVersion)) return { required: false };
  // Guard: never lock out users if minimumVersion exceeds latestVersion.
  if (compareSemver(surface.minimumVersion, surface.latestVersion) > 0) {
    return { required: false };
  }
  const installUrl = surface.storeUrl ?? surface.releaseUrl ?? surface.apkUrl;
  if (!installUrl) return { required: false };
  if (compareSemver(currentVersion, surface.minimumVersion) >= 0) {
    return { required: false };
  }
  return {
    required: true,
    minimumVersion: surface.minimumVersion,
    latestVersion: surface.latestVersion,
    installUrl,
    notes: surface.notes,
  };
}

const DISABLED_MIRROR_SENTINELS = new Set(['none', 'disabled', 'off', 'github', 'false']);

/**
 * Resolves the official desktop update mirror URL from an optional environment override.
 * Defaults to `DEFAULT_DESKTOP_UPDATE_MIRROR_URL`; returns `undefined` when explicitly
 * disabled (`none` / `disabled` / `github`) so callers query GitHub Releases directly.
 */
export function resolveDesktopUpdateMirrorUrl(
  rawOverride?: string,
  options: { allowLoopbackHttp?: boolean } = {},
): string | undefined {
  if (rawOverride === undefined) return DEFAULT_DESKTOP_UPDATE_MIRROR_URL;
  const trimmed = rawOverride.trim();
  if (!trimmed) return DEFAULT_DESKTOP_UPDATE_MIRROR_URL;
  if (DISABLED_MIRROR_SENTINELS.has(trimmed.toLowerCase())) return undefined;
  const validated = validateCustomUpdateFeedUrl(trimmed, options);
  return validated.ok ? validated.url : undefined;
}

/**
 * Resolves the base URL hosting root `/policy.json`. When no explicit policy base URL
 * is provided, derives it from the desktop mirror URL by stripping a trailing `/desktop`
 * path segment so `https://ota.tidehand.app/desktop` resolves to `https://ota.tidehand.app`.
 */
export function resolveUpdatePolicyBaseUrl(
  rawPolicyOverride?: string,
  mirrorUrl?: string,
  options: { allowLoopbackHttp?: boolean } = {},
): string | undefined {
  const trimmedPolicy = rawPolicyOverride?.trim();
  if (trimmedPolicy) {
    const validated = validateCustomUpdateFeedUrl(trimmedPolicy, options);
    return validated.ok ? validated.url : undefined;
  }
  if (!mirrorUrl) return undefined;
  const validatedMirror = validateCustomUpdateFeedUrl(mirrorUrl, options);
  if (!validatedMirror.ok) return undefined;
  const parsed = new URL(validatedMirror.url);
  if (parsed.pathname === '/desktop') {
    return parsed.origin;
  }
  if (parsed.pathname.endsWith('/desktop')) {
    return `${parsed.origin}${parsed.pathname.slice(0, -'/desktop'.length)}`;
  }
  return validatedMirror.url;
}

/**
 * Parses an untrusted static `releases-notes.json` document into validated entries.
 * Fails open to an empty array on malformed payloads.
 */
export function parseReleasesNotesDocument(raw: unknown): ReleaseNotesEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { releases?: unknown }).releases)
      ? (raw as { releases: unknown[] }).releases
      : null;
  if (!list) return [];

  const entries: ReleaseNotesEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (!isValidSemver(obj.version)) continue;
    const version = obj.version.trim().replace(/^v/i, '');
    const rawNotes = typeof obj.notes === 'string' ? obj.notes.trim().slice(0, 8_000) : '';
    let notesByLocale: Record<string, string> | undefined;
    if (obj.notesByLocale && typeof obj.notesByLocale === 'object' && !Array.isArray(obj.notesByLocale)) {
      const parsedLocales: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.notesByLocale as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) {
          parsedLocales[k.trim()] = v.trim().slice(0, 8_000);
        }
      }
      if (Object.keys(parsedLocales).length > 0) notesByLocale = parsedLocales;
    }
    const fallbackNotes = rawNotes || notesByLocale?.en || Object.values(notesByLocale ?? {})[0] || '';
    if (!fallbackNotes) continue;
    entries.push({
      version,
      ...(typeof obj.publishedAt === 'string' && obj.publishedAt.trim() ? { publishedAt: obj.publishedAt.trim() } : {}),
      notes: fallbackNotes,
      ...(notesByLocale ? { notesByLocale } : {}),
    });
  }
  return entries;
}

function selectLocalizedNotes(entry: ReleaseNotesEntry, locale?: string): string {
  const byLocale = entry.notesByLocale;
  if (!byLocale) return entry.notes;
  const normalized = locale?.trim();
  if (normalized && byLocale[normalized]) return byLocale[normalized];
  const short = normalized?.split('-', 1)[0]?.toLowerCase();
  if (short) {
    if (byLocale[short]) return byLocale[short];
    for (const [key, val] of Object.entries(byLocale)) {
      if (key.toLowerCase().startsWith(`${short}-`)) return val;
    }
  }
  return byLocale.en ?? entry.notes;
}

/**
 * Aggregates release notes across `(currentVersion, targetVersion]` newest-first so
 * users jumping multiple releases see every intermediate version's highlights.
 */
export function aggregateReleaseNotesSince(
  entries: readonly ReleaseNotesEntry[],
  currentVersion: string,
  targetVersion: string,
  locale?: string,
  maxChars = 12_000,
): string | undefined {
  if (!isValidSemver(currentVersion) || !isValidSemver(targetVersion)) return undefined;
  const matching = entries
    .filter(
      (entry) => compareSemver(entry.version, currentVersion) > 0 && compareSemver(entry.version, targetVersion) <= 0,
    )
    .sort((a, b) => compareSemver(b.version, a.version));
  if (matching.length === 0) return undefined;
  if (matching.length === 1) {
    return selectLocalizedNotes(matching[0]!, locale).slice(0, maxChars);
  }
  const sections = matching.map((entry) => {
    const body = selectLocalizedNotes(entry, locale).trim();
    return `## v${entry.version}\n\n${body}`;
  });
  return sections.join('\n\n').slice(0, maxChars);
}
