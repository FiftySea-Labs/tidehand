#!/usr/bin/env node
/**
 * Local release mirror uploader for TideHand Android direct-install APKs (Cloudflare R2).
 *
 * Verifies a signed production APK using `verifyAndroidReleaseApk`, then publishes it
 * into the shared private R2 bucket (`tidehand-mobile-updates`) backing `https://ota.tidehand.app`
 * in atomic pointer order:
 *   1. `android/<apkName>` and `android/<apkName>.sha256` (1-year immutable)
 *   2. Root `policy.json` (preserving existing `ios`, `minimumVersion`, and `notes` fields,
 *      pointing `surfaces.android.apkUrl` at `https://ota.tidehand.app/android/<apkName>`
 *      and `surfaces.android.fallbackApkUrl` at GitHub Releases)
 *
 * Usage:
 *   node --import tsx scripts/publish-android-mirror.mjs --apk path/to/tidehand-mobile-0.1.25-android-production-apk.apk [--dry-run]
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { verifyAndroidReleaseApk } from './android-apk-release.ts';

const DEFAULT_BUCKET = 'tidehand-mobile-updates';
const DEFAULT_BASE_URL = 'https://ota.tidehand.app';
const DEFAULT_GITHUB_REPO = 'FiftySea-Labs/tidehand';
const SAFE_APK_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.apk$/;
const DEBUG_OR_UNSIGNED_RE = /(?:^|[-_.])(?:debug|unsigned)(?:[-_.]|\.apk$)/i;

function parseArgs(argv) {
  const args = {
    apkPath: '',
    bucket: DEFAULT_BUCKET,
    baseUrl: DEFAULT_BASE_URL,
    githubRepo: DEFAULT_GITHUB_REPO,
    version: '',
    certSha256: '',
    minimumVersion: undefined,
    notesFile: '',
    skipPolicyUpdate: false,
    allowResetPolicy: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apk') args.apkPath = argv[++i] ?? '';
    else if (flag === '--bucket') args.bucket = argv[++i] ?? args.bucket;
    else if (flag === '--base-url') args.baseUrl = (argv[++i] ?? args.baseUrl).replace(/\/+$/, '');
    else if (flag === '--github-repo') args.githubRepo = argv[++i] ?? args.githubRepo;
    else if (flag === '--version') args.version = (argv[++i] ?? '').replace(/^v/i, '');
    else if (flag === '--cert-sha256') args.certSha256 = argv[++i] ?? '';
    else if (flag === '--minimum-version') args.minimumVersion = argv[++i] ?? '';
    else if (flag === '--notes-file') args.notesFile = argv[++i] ?? '';
    else if (flag === '--skip-policy-update') args.skipPolicyUpdate = true;
    else if (flag === '--allow-reset-policy') args.allowResetPolicy = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--help' || flag === '-h') {
      console.info(
        'Usage: node --import tsx scripts/publish-android-mirror.mjs --apk <file.apk> [--bucket tidehand-mobile-updates] [--base-url https://ota.tidehand.app] [--cert-sha256 <hex>] [--minimum-version X.Y.Z|null] [--notes-file FILE] [--allow-reset-policy] [--skip-policy-update] [--dry-run]',
      );
      process.exit(0);
    }
  }
  return args;
}

function uploadObject(bucket, key, filePath, contentType, cacheControl, dryRun) {
  const cmdArgs = [
    'wrangler',
    'r2',
    'object',
    'put',
    `${bucket}/${key}`,
    '--file',
    filePath,
    '--content-type',
    contentType,
    '--cache-control',
    cacheControl,
    '--remote',
  ];
  if (dryRun) {
    console.info(`[dry-run] npx ${cmdArgs.join(' ')}`);
    return;
  }
  const result = spawnSync('npx', cmdArgs, { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`Failed uploading ${key} to R2 bucket ${bucket} (exit ${result.status ?? 'unknown'})`);
  }
}

function readExistingPolicyFromR2(bucket, allowResetPolicy) {
  const result = spawnSync('npx', ['wrangler', 'r2', 'object', 'get', `${bucket}/policy.json`, '--pipe', '--remote'], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '');
    if (/does not exist|nosuchkey|not found|404/i.test(stderr)) {
      return null;
    }
    if (allowResetPolicy) return null;
    throw new Error(
      `Failed to read authoritative policy.json directly from R2 bucket ${bucket}: ${stderr.trim() || `exit ${result.status ?? 'unknown'}`}. Pass --allow-reset-policy to overwrite intentionally.`,
    );
  }
  let doc;
  try {
    doc = JSON.parse(result.stdout);
  } catch (error) {
    if (allowResetPolicy) return null;
    throw new Error(
      `Existing R2 policy.json in ${bucket} is malformed JSON: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-policy to rebuild.`,
    );
  }
  if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !doc.surfaces || typeof doc.surfaces !== 'object') {
    if (allowResetPolicy) return null;
    throw new Error(`Existing R2 policy.json in ${bucket} has an unexpected schema.`);
  }
  return doc;
}

async function fetchExistingPolicy(bucket, baseUrl, allowResetPolicy, dryRun) {
  // Always read authoritative R2 state directly on real publishes to avoid the Worker's
  // 5-minute edge cache overwriting recent policy edits; dry-run may read via HTTP.
  if (!dryRun) {
    return readExistingPolicyFromR2(bucket, allowResetPolicy);
  }
  const endpoint = `${baseUrl}/policy.json`;
  let res;
  try {
    res = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    if (allowResetPolicy) return null;
    throw new Error(
      `Failed to fetch existing policy.json from ${endpoint}: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-policy to overwrite intentionally.`,
    );
  }
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    if (allowResetPolicy) return null;
    throw new Error(
      `Refusing to overwrite policy.json because ${endpoint} returned HTTP ${res.status}. Pass --allow-reset-policy to reset intentionally.`,
    );
  }
  let doc;
  try {
    doc = await res.json();
  } catch (error) {
    if (allowResetPolicy) return null;
    throw new Error(
      `Existing policy.json at ${endpoint} is malformed JSON: ${error instanceof Error ? error.message : String(error)}. Pass --allow-reset-policy to rebuild.`,
    );
  }
  if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !doc.surfaces || typeof doc.surfaces !== 'object') {
    if (allowResetPolicy) return null;
    throw new Error(`Existing policy.json at ${endpoint} has an unexpected schema.`);
  }
  return doc;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.apkPath) {
    throw new Error('Missing required --apk <file.apk> argument.');
  }
  const resolvedApk = resolve(args.apkPath);
  const apkName = basename(resolvedApk);
  if (!SAFE_APK_FILE_RE.test(apkName) || DEBUG_OR_UNSIGNED_RE.test(apkName)) {
    throw new Error(
      `Refusing to publish APK "${apkName}": filename must be a safe production .apk name (not debug or unsigned).`,
    );
  }
  if (args.notesFile && !existsSync(args.notesFile)) {
    throw new Error(`Release notes file not found: ${args.notesFile}`);
  }

  const verified = await verifyAndroidReleaseApk({
    apkPath: resolvedApk,
    expectedCertSha256: args.certSha256 || undefined,
    requireInstallPermission: true,
  });
  const version = args.version || verified.identity.versionName;
  const tag = `mobile-v${version}`;
  const mirrorApkUrl = `${args.baseUrl}/android/${encodeURIComponent(apkName)}`;
  const fallbackApkUrl = `https://github.com/${args.githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(apkName)}`;
  const releaseUrl = `https://github.com/${args.githubRepo}/releases/tag/${encodeURIComponent(tag)}`;

  console.info(
    `[android-mirror] Verified ${apkName} (v${version}, code ${verified.identity.versionCode}, sha256 ${verified.apkSha256.slice(0, 12)}...).`,
  );

  const scratchDir = join(tmpdir(), `tidehand-android-mirror-${Date.now()}`);
  mkdirSync(scratchDir, { recursive: true });
  try {
    const shaPath = join(scratchDir, `${apkName}.sha256`);
    writeFileSync(shaPath, `${verified.apkSha256}  ${apkName}\n`, 'utf8');

    // 1. Upload immutable APK & companion checksum before flipping policy.json pointer.
    uploadObject(
      args.bucket,
      `android/${apkName}`,
      resolvedApk,
      'application/vnd.android.package-archive',
      'public, max-age=31536000, immutable',
      args.dryRun,
    );
    uploadObject(
      args.bucket,
      `android/${apkName}.sha256`,
      shaPath,
      'text/plain; charset=utf-8',
      'public, max-age=31536000, immutable',
      args.dryRun,
    );

    if (args.skipPolicyUpdate) {
      console.info('[android-mirror] Skipped policy.json update (--skip-policy-update).');
      return;
    }

    // 2. Merge into root policy.json while preserving iOS/other surfaces and existing minimumVersion.
    const existing = await fetchExistingPolicy(args.bucket, args.baseUrl, args.allowResetPolicy, args.dryRun);
    const existingSurfaces = existing?.surfaces ? { ...existing.surfaces } : {};
    const existingAndroid =
      existingSurfaces.android && typeof existingSurfaces.android === 'object' ? { ...existingSurfaces.android } : {};

    const nextMinimumVersion =
      args.minimumVersion === undefined
        ? (existingAndroid.minimumVersion ?? null)
        : args.minimumVersion === 'null' || args.minimumVersion === ''
          ? null
          : args.minimumVersion.replace(/^v/i, '');
    const notesText = args.notesFile ? readFileSync(args.notesFile, 'utf8').trim() : undefined;
    // Never carry stale release notes across version bumps when --notes-file is omitted.
    if (!notesText && existingAndroid.latestVersion && existingAndroid.latestVersion !== version) {
      delete existingAndroid.notes;
    }

    existingSurfaces.android = {
      ...existingAndroid,
      latestVersion: version,
      minimumVersion: nextMinimumVersion,
      apkUrl: mirrorApkUrl,
      fallbackApkUrl,
      apkSha256: verified.apkSha256,
      releaseUrl,
      ...(notesText ? { notes: notesText } : {}),
    };

    const nextPolicy = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      surfaces: existingSurfaces,
    };
    const policyPath = join(scratchDir, 'policy.json');
    writeFileSync(policyPath, `${JSON.stringify(nextPolicy, null, 2)}\n`, 'utf8');
    uploadObject(
      args.bucket,
      'policy.json',
      policyPath,
      'application/json; charset=utf-8',
      'public, max-age=300',
      args.dryRun,
    );
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }

  console.info(
    `[android-mirror] Completed ${args.dryRun ? 'dry-run ' : ''}publish to ${args.bucket}/android/${apkName}.` +
      (args.skipPolicyUpdate
        ? ''
        : ` Note: policy.json now pins surfaces.android.latestVersion=${version} (overrides dynamic GitHub discovery; run this script on future Android releases).`),
  );
}

await main();
