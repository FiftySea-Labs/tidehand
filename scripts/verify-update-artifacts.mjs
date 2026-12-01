import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const {
  PLATFORM_MANIFEST_SPECS,
  assertTagMatchesPackageVersion,
  getAllPlatformManifestFilenames,
  getManifestFilename,
  matchPlatformManifestChannel,
  normalizeReleaseVersion,
  resolveReleaseChannelFromVersion,
} = require('./release-channel.cjs');

const MIB = 1024 * 1024;
export const MAX_UPDATE_ARTIFACT_BYTES = 700 * MIB;
export const MAX_DMG_BYTES = 750 * MIB;

export const PLATFORM_SPECS = {
  macos: { extension: '.zip', manifest: 'latest-mac.yml', requiresExternalBlockmap: true },
  windows: { extension: '.exe', manifest: 'latest.yml', requiresExternalBlockmap: true },
  linux: { extension: '.AppImage', manifest: 'latest-linux.yml', requiresExternalBlockmap: false },
  'linux-arm64': { extension: '.AppImage', manifest: 'latest-linux-arm64.yml', requiresExternalBlockmap: false },
};

export {
  PLATFORM_MANIFEST_SPECS,
  assertTagMatchesPackageVersion,
  getAllPlatformManifestFilenames,
  getManifestFilename,
  matchPlatformManifestChannel,
  normalizeReleaseVersion,
  resolveReleaseChannelFromVersion,
};

/**
 * Minimal YAML reader for electron-builder `<channel>-*.yml` update manifests.
 * Extracts `version` and per-file `url`, `sha512`, `size`, and optional `blockMapSize`.
 */
export function parseBuilderManifestYaml(text) {
  const versionMatch = /^version:\s*['"]?([^'"\r\n]+)['"]?/m.exec(text);
  const files = [];
  const lines = text.split(/\r?\n/);
  let inFiles = false;
  let current = null;

  for (const line of lines) {
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^[A-Za-z0-9_-]+:/.test(line)) {
      inFiles = false;
      if (current) {
        files.push(current);
        current = null;
      }
      continue;
    }
    if (!inFiles) continue;
    const itemMatch = /^\s+-\s+url:\s*['"]?([^'"\r\n]+)['"]?/.exec(line);
    if (itemMatch) {
      if (current) files.push(current);
      current = { url: itemMatch[1].trim() };
      continue;
    }
    if (!current) continue;
    const shaMatch = /^\s+sha512:\s*['"]?([^'"\r\n]+)['"]?/.exec(line);
    if (shaMatch) current.sha512 = shaMatch[1].trim();
    const sizeMatch = /^\s+size:\s*(\d+)/.exec(line);
    if (sizeMatch) current.size = Number(sizeMatch[1]);
    const bmMatch = /^\s+blockMapSize:\s*(\d+)/.exec(line);
    if (bmMatch) current.blockMapSize = Number(bmMatch[1]);
  }
  if (current) files.push(current);
  return {
    version: versionMatch ? versionMatch[1].trim() : null,
    files,
  };
}

async function computeSha512Base64(filePath) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('base64');
}

function readPackageVersion(packageJsonPath) {
  const pkg = JSON.parse(readFileSync(resolve(packageJsonPath), 'utf8'));
  if (!pkg || typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error(`Missing version in ${packageJsonPath}`);
  }
  return normalizeReleaseVersion(pkg.version);
}

function resolveExpectedChannelAndVersion(platform, entries, options = {}) {
  let expectedVersion = options.expectedVersion ? normalizeReleaseVersion(options.expectedVersion) : null;
  if (!expectedVersion && options.packageJsonPath) {
    expectedVersion = readPackageVersion(options.packageJsonPath);
  }

  if (options.expectedTag) {
    const trimmedTag = String(options.expectedTag).trim();
    if (expectedVersion) {
      assertTagMatchesPackageVersion(trimmedTag, expectedVersion);
    } else {
      if (!trimmedTag.startsWith('v')) {
        throw new Error(`Release tag "${trimmedTag}" must start with "v".`);
      }
      expectedVersion = normalizeReleaseVersion(trimmedTag);
    }
  }

  const versionDerivedChannel = expectedVersion ? resolveReleaseChannelFromVersion(expectedVersion) : null;
  let expectedChannel = options.channel ? String(options.channel).trim() : null;

  if (expectedChannel && versionDerivedChannel && expectedChannel !== versionDerivedChannel) {
    throw new Error(
      `Release channel mismatch: explicit channel "${expectedChannel}" conflicts with version "${expectedVersion}" (expected channel "${versionDerivedChannel}").`,
    );
  }

  if (!expectedChannel) {
    if (versionDerivedChannel) {
      expectedChannel = versionDerivedChannel;
    } else {
      const discovered = entries
        .map((name) => ({ name, channel: matchPlatformManifestChannel(platform, name) }))
        .filter((item) => item.channel !== null);
      if (discovered.length === 0) {
        expectedChannel = 'latest';
      } else if (discovered.length === 1) {
        expectedChannel = discovered[0].channel;
      } else {
        throw new Error(
          `Ambiguous ${platform} update manifests in dist directory: ${discovered.map((d) => d.name).join(', ')}. Specify --channel or --expected-version.`,
        );
      }
    }
  }

  return { expectedChannel, expectedVersion };
}

/**
 * Verifies desktop update artifacts in `distDir` against the expected channel manifest
 * (`latest-*.yml`, `beta-*.yml`, or other prerelease channels), enforcing version/tag parity,
 * cross-channel leakage prevention, size ceilings, SHA-512 integrity, and blockmap presence (Gate F).
 */
export async function verifyUpdateArtifacts(platform, distDir = resolve('dist'), options = {}) {
  const spec = PLATFORM_MANIFEST_SPECS[platform];
  if (!spec) {
    throw new Error(
      `Unsupported platform "${platform}". Expected one of: ${Object.keys(PLATFORM_MANIFEST_SPECS).join(', ')}`,
    );
  }

  const entries = await readdir(distDir);
  const { expectedChannel, expectedVersion } = resolveExpectedChannelAndVersion(platform, entries, options);
  const expectedManifest = getManifestFilename(platform, expectedChannel);

  // Reject any stray update manifest for another channel in the same dist directory.
  const unexpectedManifests = entries.filter((name) => {
    const ch = matchPlatformManifestChannel(platform, name);
    return ch !== null && name !== expectedManifest;
  });
  if (unexpectedManifests.length > 0) {
    throw new Error(
      `Unexpected cross-channel manifest(s) in ${distDir}: ${unexpectedManifests.join(', ')} (expected only ${expectedManifest}).`,
    );
  }

  const manifestPath = join(distDir, expectedManifest);
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing update manifest: ${expectedManifest}`);
  }
  const manifest = parseBuilderManifestYaml(await readFile(manifestPath, 'utf8'));
  if (!manifest.version || manifest.files.length === 0) {
    throw new Error(`Manifest ${expectedManifest} has no valid version or file entries.`);
  }

  const normalizedManifestVersion = normalizeReleaseVersion(manifest.version);
  const manifestChannel = resolveReleaseChannelFromVersion(normalizedManifestVersion);
  if (manifestChannel !== expectedChannel) {
    throw new Error(
      `Manifest ${expectedManifest} declares version "${manifest.version}" (channel "${manifestChannel}"), which does not match expected channel "${expectedChannel}".`,
    );
  }
  if (expectedVersion && normalizedManifestVersion !== expectedVersion) {
    throw new Error(
      `Manifest ${expectedManifest} version "${normalizedManifestVersion}" does not match expected version "${expectedVersion}".`,
    );
  }

  const matchingArtifacts = entries.filter(
    (name) => name.endsWith(spec.extension) && !name.endsWith('.blockmap'),
  );
  if (matchingArtifacts.length === 0) {
    throw new Error(`No ${spec.extension} update artifact found in ${distDir}.`);
  }

  for (const name of matchingArtifacts) {
    const artifactPath = join(distDir, name);
    const size = (await stat(artifactPath)).size;
    if (size > MAX_UPDATE_ARTIFACT_BYTES) {
      throw new Error(
        `${name} (${size} bytes) exceeds max update artifact limit (${MAX_UPDATE_ARTIFACT_BYTES} bytes).`,
      );
    }
    const entry = manifest.files.find((f) => basename(decodeURIComponent(f.url)) === name);
    if (!entry) {
      throw new Error(`Manifest ${expectedManifest} does not list ${name}.`);
    }
    if (entry.size !== size) {
      throw new Error(`Manifest size mismatch for ${name}: expected ${entry.size}, got ${size}.`);
    }
    const actualSha512 = await computeSha512Base64(artifactPath);
    if (entry.sha512 !== actualSha512) {
      throw new Error(`Manifest SHA-512 mismatch for ${name}.`);
    }
    if (spec.requiresExternalBlockmap) {
      if (!existsSync(`${artifactPath}.blockmap`)) {
        throw new Error(`Missing blockmap for ${name}: expected ${name}.blockmap`);
      }
    } else if (!entry.blockMapSize || entry.blockMapSize <= 0) {
      throw new Error(`Linux AppImage manifest entry for ${name} missing embedded blockMapSize.`);
    }
  }

  if (platform === 'macos') {
    const dmgs = entries.filter((name) => name.endsWith('.dmg'));
    for (const dmg of dmgs) {
      const dmgSize = (await stat(join(distDir, dmg))).size;
      if (dmgSize > MAX_DMG_BYTES) {
        throw new Error(`${dmg} (${dmgSize} bytes) exceeds max DMG size limit (${MAX_DMG_BYTES} bytes).`);
      }
    }
  }

  return {
    platform,
    channel: expectedChannel,
    manifest: expectedManifest,
    version: normalizedManifestVersion,
    artifacts: matchingArtifacts,
  };
}

/**
 * Verifies the final aggregated `publish-dir` right before GitHub Release upload:
 * ensures all four platform manifests for the expected channel exist, match the expected
 * version, and that no stray manifest from any other channel leaked into the release.
 */
export async function verifyPublishDirectory(publishDir, options = {}) {
  const dir = resolve(publishDir);
  const entries = await readdir(dir);
  let expectedVersion = options.expectedVersion ? normalizeReleaseVersion(options.expectedVersion) : null;
  if (!expectedVersion && options.packageJsonPath) {
    expectedVersion = readPackageVersion(options.packageJsonPath);
  }
  if (options.expectedTag) {
    if (expectedVersion) {
      assertTagMatchesPackageVersion(options.expectedTag, expectedVersion);
    } else {
      expectedVersion = normalizeReleaseVersion(options.expectedTag);
    }
  }
  const expectedChannel =
    options.channel?.trim() || (expectedVersion ? resolveReleaseChannelFromVersion(expectedVersion) : 'latest');
  if (expectedVersion && resolveReleaseChannelFromVersion(expectedVersion) !== expectedChannel) {
    throw new Error(
      `Channel "${expectedChannel}" does not match expected version "${expectedVersion}".`,
    );
  }

  const expectedManifests = getAllPlatformManifestFilenames(expectedChannel);
  const expectedSet = new Set(Object.values(expectedManifests));

  const ymlFiles = entries.filter((name) => name.endsWith('.yml'));
  const unexpectedYmls = ymlFiles.filter((name) => !expectedSet.has(name));
  if (unexpectedYmls.length > 0) {
    throw new Error(
      `Unexpected cross-channel or stray YAML manifest(s) in ${dir}: ${unexpectedYmls.join(', ')}.`,
    );
  }

  for (const [platform, manifestName] of Object.entries(expectedManifests)) {
    const fullPath = join(dir, manifestName);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing ${platform} manifest in publish directory: ${manifestName}`);
    }
    const parsed = parseBuilderManifestYaml(await readFile(fullPath, 'utf8'));
    if (!parsed.version || parsed.files.length === 0) {
      throw new Error(`Publish manifest ${manifestName} is empty or missing version.`);
    }
    const manifestVersion = normalizeReleaseVersion(parsed.version);
    if (resolveReleaseChannelFromVersion(manifestVersion) !== expectedChannel) {
      throw new Error(
        `Publish manifest ${manifestName} version "${manifestVersion}" does not match channel "${expectedChannel}".`,
      );
    }
    if (expectedVersion && manifestVersion !== expectedVersion) {
      throw new Error(
        `Publish manifest ${manifestName} version "${manifestVersion}" does not match expected version "${expectedVersion}".`,
      );
    }
    for (const file of parsed.files) {
      const artifactName = basename(decodeURIComponent(file.url));
      if (!existsSync(join(dir, artifactName))) {
        throw new Error(`Publish manifest ${manifestName} references missing artifact ${artifactName}.`);
      }
    }
  }

  return {
    channel: expectedChannel,
    version: expectedVersion,
    manifests: expectedManifests,
  };
}

function readFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function collectPositionals(args, valueFlags) {
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (valueFlags.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('--')) continue;
    positionals.push(arg);
  }
  return positionals;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const valueFlags = new Set([
    '--channel',
    '--expected-version',
    '--expected-tag',
    '--package-json',
    '--check-tag',
    '--github-output',
    '--verify-publish-dir',
  ]);

  if (args.includes('--check-tag')) {
    const tag = readFlag(args, '--check-tag') ?? '';
    const pkgPath = readFlag(args, '--package-json') ?? 'package.json';
    const pkgVersion = readPackageVersion(pkgPath);
    const meta = assertTagMatchesPackageVersion(tag, pkgVersion);
    const ghOutput = readFlag(args, '--github-output');
    if (ghOutput) {
      const lines = [
        `version=${meta.version}`,
        `tag=${meta.tag}`,
        `channel=${meta.channel}`,
        `is_prerelease=${meta.isPrerelease ? 'true' : 'false'}`,
        `mac_manifest=${meta.manifests.macos}`,
        `win_manifest=${meta.manifests.windows}`,
        `linux_x64_manifest=${meta.manifests.linux}`,
        `linux_arm64_manifest=${meta.manifests['linux-arm64']}`,
      ];
      appendFileSync(ghOutput, `${lines.join('\n')}\n`, 'utf8');
    }
    console.info(
      `[tidehand:verify-updates] Tag/version OK: v${meta.version} (channel=${meta.channel}, prerelease=${meta.isPrerelease})`,
    );
    process.exit(0);
  }

  const publishDir = readFlag(args, '--verify-publish-dir');
  if (publishDir) {
    const summary = await verifyPublishDirectory(publishDir, {
      channel: readFlag(args, '--channel'),
      expectedVersion: readFlag(args, '--expected-version'),
      expectedTag: readFlag(args, '--expected-tag'),
      packageJsonPath: readFlag(args, '--package-json'),
    });
    console.info(
      `[tidehand:verify-updates] Publish dir OK (channel=${summary.channel}, version=${summary.version ?? 'n/a'}): ${Object.values(summary.manifests).join(', ')}`,
    );
    process.exit(0);
  }

  const [platform, distArg] = collectPositionals(args, valueFlags);
  const distDir = distArg ? resolve(distArg) : resolve('dist');
  const summary = await verifyUpdateArtifacts(platform, distDir, {
    channel: readFlag(args, '--channel'),
    expectedVersion: readFlag(args, '--expected-version'),
    expectedTag: readFlag(args, '--expected-tag'),
    packageJsonPath: readFlag(args, '--package-json'),
  });
  console.info(
    `[tidehand:verify-updates] OK ${summary.platform} (${summary.manifest}) v${summary.version}: ${summary.artifacts.join(', ')}`,
  );
}
