/**
 * Shared desktop release version, update channel, and platform manifest helpers.
 *
 * Kept in CommonJS so both `electron-builder.config.cjs` (CJS) and ESM release
 * verification/merge scripts share a single source of truth for channel naming.
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const CHANNEL_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z0-9._-]*$/;

const PLATFORM_MANIFEST_SPECS = {
  macos: { extension: '.zip', suffix: '-mac.yml', requiresExternalBlockmap: true },
  windows: { extension: '.exe', suffix: '.yml', requiresExternalBlockmap: true },
  linux: { extension: '.AppImage', suffix: '-linux.yml', requiresExternalBlockmap: false },
  'linux-arm64': { extension: '.AppImage', suffix: '-linux-arm64.yml', requiresExternalBlockmap: false },
};

const NON_WINDOWS_MANIFEST_NAMES = new Set([
  'app-update.yml',
  'dev-app-update.yml',
  'electron-builder.yml',
]);

/**
 * Normalizes and validates a SemVer string (strips optional leading `v` and build metadata).
 */
function normalizeReleaseVersion(raw) {
  const trimmed = String(raw ?? '').trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid SemVer release version: "${raw}". Expected X.Y.Z or X.Y.Z-prerelease.N.`);
  }
  const [, major, minor, patch, prerelease] = match;
  return prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
}

/**
 * Parses a SemVer version into release channel metadata matching `electron-builder`
 * and `electron-updater` channel filename rules.
 */
function parseReleaseVersion(raw) {
  const version = normalizeReleaseVersion(raw);
  const match = SEMVER_RE.exec(version);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ?? null;
  const prereleaseId = prerelease ? prerelease.split('.')[0].trim() : null;
  if (prereleaseId && !CHANNEL_NAME_RE.test(prereleaseId)) {
    throw new Error(`Invalid prerelease channel identifier "${prereleaseId}" in version "${version}".`);
  }
  const channel = prereleaseId || 'latest';
  return {
    version,
    major,
    minor,
    patch,
    prerelease,
    prereleaseId,
    channel,
    isPrerelease: Boolean(prerelease),
  };
}

/**
 * Derives the update manifest channel prefix (`latest`, `beta`, `rc`, etc.) from a version.
 */
function resolveReleaseChannelFromVersion(raw) {
  return parseReleaseVersion(raw).channel;
}

/**
 * Builds the GitHub publish configuration for `electron-builder.config.cjs`.
 *
 * Verified against `electron-builder@26.18.0` (`app-builder-lib/out/publish/PublishManager.js`):
 * for `provider: 'github'`, electron-builder does not automatically copy the SemVer prerelease
 * identifier onto `publish.channel`. Explicitly setting `channel` for prereleases guarantees
 * `beta-mac.yml` / `beta.yml` / `beta-linux*.yml` output, aligning GitHub Releases and static
 * HTTPS mirrors without overwriting `latest-*.yml`.
 */
function resolveDesktopPublishConfig(version, repoInfo = {}) {
  const parsed = parseReleaseVersion(version);
  return {
    provider: 'github',
    owner: repoInfo.owner ?? 'FiftySea-Labs',
    repo: repoInfo.repo ?? 'tidehand',
    releaseType: parsed.isPrerelease ? 'prerelease' : 'release',
    ...(parsed.isPrerelease ? { channel: parsed.channel } : {}),
  };
}

/**
 * Computes the expected update manifest filename for a given platform and channel.
 */
function getManifestFilename(platform, channel = 'latest') {
  const spec = PLATFORM_MANIFEST_SPECS[platform];
  if (!spec) {
    throw new Error(
      `Unsupported platform "${platform}". Expected one of: ${Object.keys(PLATFORM_MANIFEST_SPECS).join(', ')}`,
    );
  }
  const cleanChannel = String(channel ?? '').trim();
  if (!CHANNEL_NAME_RE.test(cleanChannel)) {
    throw new Error(`Invalid release channel "${channel}".`);
  }
  return `${cleanChannel}${spec.suffix}`;
}

/**
 * Computes all four desktop platform manifest filenames for a channel.
 */
function getAllPlatformManifestFilenames(channel = 'latest') {
  return {
    macos: getManifestFilename('macos', channel),
    windows: getManifestFilename('windows', channel),
    linux: getManifestFilename('linux', channel),
    'linux-arm64': getManifestFilename('linux-arm64', channel),
  };
}

/**
 * Extracts the channel prefix from a candidate manifest filename for the given platform,
 * or returns `null` if the filename is not a manifest for that platform.
 */
function matchPlatformManifestChannel(platform, filename) {
  if (typeof filename !== 'string' || !filename.endsWith('.yml')) return null;
  if (platform === 'macos') {
    const m = /^([0-9A-Za-z][0-9A-Za-z0-9._-]*)-mac\.yml$/.exec(filename);
    return m ? m[1] : null;
  }
  if (platform === 'linux-arm64') {
    const m = /^([0-9A-Za-z][0-9A-Za-z0-9._-]*)-linux-arm64\.yml$/.exec(filename);
    return m ? m[1] : null;
  }
  if (platform === 'linux') {
    if (filename.endsWith('-linux-arm64.yml') || filename.endsWith('-linux-arm.yml')) return null;
    const m = /^([0-9A-Za-z][0-9A-Za-z0-9._-]*)-linux\.yml$/.exec(filename);
    return m ? m[1] : null;
  }
  if (platform === 'windows') {
    if (
      NON_WINDOWS_MANIFEST_NAMES.has(filename) ||
      filename.endsWith('-mac.yml') ||
      filename.endsWith('-linux.yml') ||
      filename.endsWith('-linux-arm64.yml') ||
      filename.endsWith('-linux-arm.yml')
    ) {
      return null;
    }
    const m = /^([0-9A-Za-z][0-9A-Za-z0-9._-]*)\.yml$/.exec(filename);
    return m ? m[1] : null;
  }
  return null;
}

/**
 * Asserts that `package.json` holds a valid SemVer version and, when a Git tag is
 * supplied (e.g. `v0.2.0-beta.1`), that the tag matches `v<packageVersion>` exactly.
 */
function assertTagMatchesPackageVersion(tag, packageVersion) {
  const parsed = parseReleaseVersion(packageVersion);
  const expectedTag = `v${parsed.version}`;
  const trimmedTag = typeof tag === 'string' ? tag.trim() : '';

  if (trimmedTag) {
    if (!trimmedTag.startsWith('v')) {
      throw new Error(`Release tag "${trimmedTag}" must start with "v" (expected "${expectedTag}").`);
    }
    if (trimmedTag !== expectedTag) {
      throw new Error(
        `Release tag "${trimmedTag}" does not match package.json version "${parsed.version}" (expected "${expectedTag}").`,
      );
    }
  }

  return {
    version: parsed.version,
    tag: expectedTag,
    channel: parsed.channel,
    isPrerelease: parsed.isPrerelease,
    manifests: getAllPlatformManifestFilenames(parsed.channel),
  };
}

module.exports = {
  SEMVER_RE,
  CHANNEL_NAME_RE,
  PLATFORM_MANIFEST_SPECS,
  normalizeReleaseVersion,
  parseReleaseVersion,
  resolveReleaseChannelFromVersion,
  resolveDesktopPublishConfig,
  getManifestFilename,
  getAllPlatformManifestFilenames,
  matchPlatformManifestChannel,
  assertTagMatchesPackageVersion,
};
