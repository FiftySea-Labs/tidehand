/**
 * Mobile build version, native build number, and Git commit resolution & formatting helpers.
 *
 * Resolution rules:
 * - Native build number reads iOS `ios.buildNumber` or Android `android.versionCode`.
 * - For OTA launches (`!isEmbeddedLaunch`), the signed OTA manifest's `metadata.commit`
 *   takes precedence over the Metro-inlined `EXPO_PUBLIC_GIT_COMMIT`.
 * - Missing or unrecognized commit strings fall back cleanly to `'unknown'`.
 */

export const UNKNOWN_MOBILE_COMMIT = 'unknown';

export interface MobileBuildInfo {
  appVersion: string;
  buildNumber: string | null;
  gitCommit: string;
  source: 'embedded' | 'ota';
}

export interface ResolveMobileBuildInfoInput {
  appVersion?: string | null;
  platform: 'ios' | 'android';
  iosBuildNumber?: string | number | null;
  androidVersionCode?: string | number | null;
  envCommit?: string | null;
  manifestCommit?: string | null;
  isEmbeddedLaunch?: boolean;
}

export function normalizeMobileCommit(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'n/a') return undefined;
  if (/^[0-9a-f]{7,40}$/.test(lower)) {
    return lower.slice(0, 7);
  }
  const safe = trimmed.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 16);
  return safe || undefined;
}

function normalizeBuildNumber(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  return text.length > 0 ? text : null;
}

export function resolveMobileBuildInfo(input: ResolveMobileBuildInfoInput): MobileBuildInfo {
  const appVersion =
    typeof input.appVersion === 'string' && input.appVersion.trim().length > 0
      ? input.appVersion.trim()
      : '0.1.0';
  const buildNumber =
    input.platform === 'android'
      ? normalizeBuildNumber(input.androidVersionCode)
      : normalizeBuildNumber(input.iosBuildNumber);
  const isOta = input.isEmbeddedLaunch === false;
  const fromManifest = isOta ? normalizeMobileCommit(input.manifestCommit) : undefined;
  const fromEnv = normalizeMobileCommit(input.envCommit);
  const gitCommit = fromManifest ?? fromEnv ?? UNKNOWN_MOBILE_COMMIT;

  return {
    appVersion,
    buildNumber,
    gitCommit,
    source: isOta ? 'ota' : 'embedded',
  };
}

function formatVersionPrefix(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return 'v0.0.0';
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/**
 * Formats a concise client build string, e.g. `v0.1.0 (11) · 5a08aab`.
 */
export function formatMobileClientBuild(info: {
  appVersion: string;
  buildNumber?: string | null;
  gitCommit?: string | null;
}): string {
  const version = formatVersionPrefix(info.appVersion);
  const build = normalizeBuildNumber(info.buildNumber);
  const commit = normalizeMobileCommit(info.gitCommit) ?? UNKNOWN_MOBILE_COMMIT;
  return build ? `${version} (${build}) · ${commit}` : `${version} · ${commit}`;
}

/**
 * Formats a connected remote host build string, e.g. `v0.1.0 (5a08aab)` or `v0.1.0`.
 */
export function formatRemoteHostBuild(host?: {
  hostVersion?: string | null;
  hostCommit?: string | null;
} | null): string | null {
  if (!host?.hostVersion || !host.hostVersion.trim()) return null;
  const version = formatVersionPrefix(host.hostVersion);
  const commit = normalizeMobileCommit(host.hostCommit);
  return commit ? `${version} (${commit})` : version;
}
