#!/usr/bin/env node

/**
 * Deterministic version-bump helper for TideHand release preparation.
 *
 * Updates version metadata across Desktop (`package.json`), Mobile
 * (`apps/mobile/package.json` and `apps/mobile/app.config.ts`), and
 * Self-Hosted Relay (`packages/remote-relay/package.json`, plus shared
 * protocol/client packages when `--target all` is selected).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { normalizeReleaseVersion, parseReleaseVersion } = require('./release-channel.cjs');

const VALID_TARGETS = new Set(['desktop', 'mobile', 'relay', 'all']);
const VALID_BUMPS = new Set(['patch', 'minor', 'major', 'beta', 'custom']);

/**
 * Computes the next SemVer string from a current version and bump kind.
 */
export function computeNextVersion(currentVersion, bump, customVersion = '') {
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`Unsupported bump type "${bump}". Expected one of: ${[...VALID_BUMPS].join(', ')}.`);
  }
  if (bump === 'custom') {
    if (!String(customVersion ?? '').trim()) {
      throw new Error('Custom bump requires a non-empty --version value.');
    }
    return normalizeReleaseVersion(customVersion);
  }

  const parsed = parseReleaseVersion(currentVersion);
  if (bump === 'major') {
    return `${parsed.major + 1}.0.0`;
  }
  if (bump === 'minor') {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  if (bump === 'patch') {
    if (parsed.isPrerelease) {
      return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    }
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  }

  // `beta` bump: advance existing `-beta.N` to `-beta.(N+1)`, otherwise start next patch `-beta.1`.
  if (parsed.prereleaseId === 'beta') {
    const betaMatch = /^beta\.(\d+)$/.exec(parsed.prerelease ?? '');
    const nextBeta = betaMatch ? Number(betaMatch[1]) + 1 : 1;
    return `${parsed.major}.${parsed.minor}.${parsed.patch}-beta.${nextBeta}`;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}-beta.1`;
}

/**
 * Updates `version` in a JSON package manifest while preserving formatting.
 */
export function updatePackageJsonVersion(rawContent, nextVersion) {
  const versionPattern = /("version"\s*:\s*")([^"]+)(")/;
  if (!versionPattern.test(rawContent)) {
    throw new Error('Could not locate "version" field in package.json.');
  }
  return rawContent.replace(versionPattern, `$1${nextVersion}$3`);
}

/**
 * Updates `expo.version` and optionally increments `ios.buildNumber` and
 * `android.versionCode` inside `apps/mobile/app.config.ts`.
 */
export function updateMobileAppConfig(rawContent, nextVersion, { incrementBuild = true } = {}) {
  let updated = rawContent;
  const expoVersionPattern = /(version:\s*')([^']+)(')/;
  if (!expoVersionPattern.test(updated)) {
    throw new Error('Could not locate Expo version field in apps/mobile/app.config.ts.');
  }
  updated = updated.replace(expoVersionPattern, `$1${nextVersion}$3`);

  let nextIosBuildNumber = null;
  let nextAndroidVersionCode = null;

  const iosBuildPattern = /(buildNumber:\s*')(\d+)(')/;
  const iosMatch = iosBuildPattern.exec(updated);
  if (!iosMatch) {
    throw new Error('Could not locate ios.buildNumber in apps/mobile/app.config.ts.');
  }
  const currentIosBuild = Number(iosMatch[2]);
  nextIosBuildNumber = incrementBuild ? currentIosBuild + 1 : currentIosBuild;
  if (incrementBuild) {
    updated = updated.replace(iosBuildPattern, `$1${nextIosBuildNumber}$3`);
  }

  const androidCodePattern = /(versionCode:\s*)(\d+)/;
  const androidMatch = androidCodePattern.exec(updated);
  if (!androidMatch) {
    throw new Error('Could not locate android.versionCode in apps/mobile/app.config.ts.');
  }
  const currentAndroidCode = Number(androidMatch[2]);
  nextAndroidVersionCode = incrementBuild ? currentAndroidCode + 1 : currentAndroidCode;
  if (incrementBuild) {
    updated = updated.replace(androidCodePattern, `$1${nextAndroidVersionCode}`);
  }

  return {
    content: updated,
    iosBuildNumber: String(nextIosBuildNumber),
    androidVersionCode: nextAndroidVersionCode,
  };
}

function readPackageVersion(filePath) {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!parsed?.version || typeof parsed.version !== 'string') {
    throw new Error(`Missing string "version" in ${filePath}`);
  }
  return parsed.version;
}

/**
 * Runs the release preparation bump across the selected target(s).
 */
export function prepareRelease({
  rootDir = process.cwd(),
  target = 'desktop',
  bump = 'patch',
  customVersion = '',
  incrementMobileBuild = true,
  dryRun = false,
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Unsupported target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}.`);
  }

  const anchorPath =
    target === 'mobile'
      ? resolve(rootDir, 'apps/mobile/package.json')
      : target === 'relay'
        ? resolve(rootDir, 'packages/remote-relay/package.json')
        : resolve(rootDir, 'package.json');

  const previousVersion = readPackageVersion(anchorPath);
  const nextVersion = computeNextVersion(previousVersion, bump, customVersion);
  const updatedFiles = [];
  const tags = [];

  const writeIfLive = (absPath, relPath, nextContent) => {
    if (!dryRun) {
      writeFileSync(absPath, nextContent, 'utf8');
    }
    updatedFiles.push(relPath);
  };

  const bumpJsonFile = (relPath) => {
    const absPath = resolve(rootDir, relPath);
    const current = readFileSync(absPath, 'utf8');
    const next = updatePackageJsonVersion(current, nextVersion);
    writeIfLive(absPath, relPath, next);
  };

  if (target === 'desktop' || target === 'all') {
    bumpJsonFile('package.json');
    tags.push(`v${nextVersion}`);
  }

  let mobileBuild = null;
  if (target === 'mobile' || target === 'all') {
    bumpJsonFile('apps/mobile/package.json');
    const appConfigRel = 'apps/mobile/app.config.ts';
    const appConfigAbs = resolve(rootDir, appConfigRel);
    const currentConfig = readFileSync(appConfigAbs, 'utf8');
    const result = updateMobileAppConfig(currentConfig, nextVersion, {
      incrementBuild: incrementMobileBuild,
    });
    writeIfLive(appConfigAbs, appConfigRel, result.content);
    mobileBuild = {
      iosBuildNumber: result.iosBuildNumber,
      androidVersionCode: result.androidVersionCode,
    };
    tags.push(`mobile-v${nextVersion}`);
  }

  if (target === 'relay' || target === 'all') {
    bumpJsonFile('packages/remote-relay/package.json');
    if (target === 'all') {
      bumpJsonFile('packages/remote-protocol/package.json');
      bumpJsonFile('packages/remote-client/package.json');
    }
    tags.push(`relay-v${nextVersion}`);
  }

  const channelMeta = parseReleaseVersion(nextVersion);

  return {
    target,
    bump,
    previousVersion,
    version: nextVersion,
    channel: channelMeta.channel,
    isPrerelease: channelMeta.isPrerelease,
    tags,
    mobileBuild,
    updatedFiles,
    dryRun,
  };
}

function parseCliArgs(argv) {
  const options = {
    rootDir: process.cwd(),
    target: 'desktop',
    bump: 'patch',
    customVersion: '',
    incrementMobileBuild: true,
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') {
      options.target = argv[++i] ?? '';
    } else if (arg === '--bump') {
      options.bump = argv[++i] ?? '';
    } else if (arg === '--version') {
      options.customVersion = argv[++i] ?? '';
    } else if (arg === '--root') {
      options.rootDir = resolve(argv[++i] ?? '.');
    } else if (arg === '--increment-mobile-build') {
      options.incrementMobileBuild = (argv[++i] ?? 'true') !== 'false';
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/prepare-release.mjs [options]',
          '',
          'Options:',
          '  --target <desktop|mobile|relay|all>   Release target (default: desktop)',
          '  --bump <patch|minor|major|beta|custom> Version bump rule (default: patch)',
          '  --version <X.Y.Z[-pre.N]>             Explicit version when --bump custom',
          '  --increment-mobile-build <true|false> Increment iOS buildNumber & Android versionCode (default: true)',
          '  --dry-run                             Compute plan without modifying files',
          '  --json                                Print machine-readable JSON output',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const summary = prepareRelease(cliOptions);
    if (cliOptions.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`Prepared ${summary.target} release: ${summary.previousVersion} -> ${summary.version}`);
      console.log(`Tags: ${summary.tags.join(', ')}`);
      if (summary.mobileBuild) {
        console.log(
          `Mobile build numbers: iOS=${summary.mobileBuild.iosBuildNumber}, Android=${summary.mobileBuild.androidVersionCode}`,
        );
      }
      console.log(`Files (${summary.dryRun ? 'dry-run' : 'updated'}): ${summary.updatedFiles.join(', ')}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
