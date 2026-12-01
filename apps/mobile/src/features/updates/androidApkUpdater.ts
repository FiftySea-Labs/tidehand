import { compareRemoteVersion } from '@tidehand/remote-protocol';

/**
 * Pure TypeScript parser and verifier for TideHand direct Android APK release
 * metadata (`latest-android.json`, supporting domestic non-GMS Android devices).
 */
export interface AndroidApkReleaseManifest {
  version: string;
  versionCode: number;
  apkUrl: string;
  sha256: string;
  certSha256?: string;
  notes?: string;
  minSupportedVersion?: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function parseAndroidApkReleaseManifest(raw: unknown): AndroidApkReleaseManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  const versionCode = typeof obj.versionCode === 'number' && Number.isInteger(obj.versionCode) ? obj.versionCode : 0;
  const apkUrlRaw = typeof obj.apkUrl === 'string' ? obj.apkUrl.trim() : '';
  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  const certSha256 =
    typeof obj.certSha256 === 'string' && SHA256_HEX_RE.test(obj.certSha256.trim())
      ? obj.certSha256.trim().toLowerCase()
      : undefined;
  const notes = typeof obj.notes === 'string' && obj.notes.trim() ? obj.notes.trim() : undefined;
  const minSupportedVersion =
    typeof obj.minSupportedVersion === 'string' && obj.minSupportedVersion.trim()
      ? obj.minSupportedVersion.trim()
      : undefined;

  if (!version || versionCode <= 0 || !SHA256_HEX_RE.test(sha256)) return null;
  try {
    const parsedUrl = new URL(apkUrlRaw);
    if (parsedUrl.protocol !== 'https:') return null;
    if (parsedUrl.username || parsedUrl.password) return null;
  } catch {
    return null;
  }

  return {
    version,
    versionCode,
    apkUrl: apkUrlRaw,
    sha256,
    ...(certSha256 ? { certSha256 } : {}),
    ...(notes ? { notes } : {}),
    ...(minSupportedVersion ? { minSupportedVersion } : {}),
  };
}

export function evaluateAndroidApkUpdate(
  manifest: AndroidApkReleaseManifest | null | undefined,
  currentVersion: string,
  currentVersionCode: number,
): { available: boolean; manifest?: AndroidApkReleaseManifest } {
  if (!manifest) return { available: false };
  const newerCode = manifest.versionCode > currentVersionCode;
  const newerSemver = compareRemoteVersion(manifest.version, currentVersion) > 0;
  if (newerCode || newerSemver) {
    return { available: true, manifest };
  }
  return { available: false };
}

/**
 * Computes a strictly confined APK download destination under `cacheDir/tidehand-updates/`
 * matching the Android FileProvider XML path whitelist and native module checks.
 */
export function computeSafeApkCachePath(cacheDir: string, version: string, sha256: string): string {
  const normalizedRoot = cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`;
  const safeVersion =
    version
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 32) || 'latest';
  const safeHash = sha256
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
    .slice(0, 12);
  return `${normalizedRoot}tidehand-updates/tidehand-${safeVersion}-${safeHash}.apk`;
}
