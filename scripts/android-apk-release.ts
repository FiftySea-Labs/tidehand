import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const EXPECTED_ANDROID_PACKAGE = 'com.fiftysea.tidehand.mobile';
export const REQUIRED_DIRECT_APK_PERMISSION = 'android.permission.REQUEST_INSTALL_PACKAGES';

export interface ApkIdentity {
  packageName: string;
  versionCode: string;
  versionName: string;
}

/** Parses `aapt2 dump badging` output into package identity fields. */
export function parseAapt2Badging(stdout: string): ApkIdentity {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('package:')) ?? '';
  const extract = (name: string) => new RegExp(` ${name}='([^']*)'`, 'u').exec(line)?.[1];
  const packageName = extract('name');
  const versionCode = extract('versionCode');
  const versionName = extract('versionName');
  if (!packageName || !versionCode || !versionName) {
    throw new Error('aapt2 output missing package name, versionCode, or versionName.');
  }
  return { packageName, versionCode, versionName };
}

/** Extracts declared `uses-permission` names from `aapt2 dump badging` output. */
export function parseAapt2UsesPermissions(stdout: string): string[] {
  const permissions: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^uses-permission:\s+name='([^']+)'/u.exec(line.trim());
    if (match?.[1]) {
      permissions.push(match[1]);
    }
  }
  return [...new Set(permissions)];
}

/** Ensures direct-install APKs declare `REQUEST_INSTALL_PACKAGES` for in-app updates. */
export function assertDirectApkInstallPermission(permissions: readonly string[]): void {
  if (!permissions.includes(REQUIRED_DIRECT_APK_PERMISSION)) {
    throw new Error(
      `Direct-install APK is missing ${REQUIRED_DIRECT_APK_PERMISSION} (ensure TIDEHAND_ENABLE_SELF_UPDATE_APK=1 when building preview/production-apk).`,
    );
  }
}

export interface ApkSigningSchemes {
  v1: boolean;
  v2: boolean;
  v3: boolean;
}

/** Builds `apksigner verify` args covering API 21+ so v1 (JAR), v2, and v3 are all verified even when `minSdk >= 24`. */
export function buildApksignerVerifyArgs(apkPath: string): string[] {
  return ['verify', '--verbose', '--print-certs', '--min-sdk-version', '21', apkPath];
}

/** Parses v1/v2/v3 verification flags from `apksigner verify --verbose`. */
export function parseApksignerSchemes(stdout: string): ApkSigningSchemes {
  const flag = (label: string) => {
    const match = new RegExp(`Verified using ${label} scheme \\([^)]+\\):\\s*(true|false)`, 'i').exec(stdout);
    return match?.[1]?.toLowerCase() === 'true';
  };
  return {
    v1: flag('v1'),
    v2: flag('v2'),
    v3: flag('v3'),
  };
}

/** Validates that a release APK carries all required signature schemes (v1 + v2 + v3). */
export function assertRequiredApksignerSchemes(schemes: ApkSigningSchemes): void {
  const missing = (['v1', 'v2', 'v3'] as const).filter((k) => !schemes[k]);
  if (missing.length > 0) {
    throw new Error(
      `APK is missing required signing scheme(s): ${missing.join(', ')} (expected v1 + v2 + v3 for OEM installer compatibility).`,
    );
  }
}

/** Extracts unique SHA-256 signing certificate fingerprints from `apksigner verify --print-certs`. */
export function parseApksignerCertDigests(stdout: string): string[] {
  const digests = stdout
    .split(/\r?\n/)
    .filter((line) => line.includes('certificate SHA-256 digest:') && !line.startsWith('Source Stamp'))
    .flatMap((line) => /([0-9a-f]{64})\s*$/iu.exec(line)?.[1]?.toLowerCase() ?? []);
  if (digests.length === 0) {
    throw new Error('apksigner output contained no signing certificate SHA-256 digest.');
  }
  return [...new Set(digests)];
}

export async function fileSha256Hex(filePath: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', fail)
      .on('end', () => done(hash.digest('hex')));
  });
}

function locateAndroidBuildTool(toolName: string): string {
  const sdkHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const dir = sdkHome ? join(sdkHome, 'build-tools') : undefined;
  if (!dir || !existsSync(dir)) {
    throw new Error('ANDROID_HOME is not set or lacks build-tools.');
  }
  const latest = readdirSync(dir)
    .filter((ver) => existsSync(join(dir, ver, toolName)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .at(-1);
  if (!latest) throw new Error(`Build tool ${toolName} not found under ${dir}.`);
  return join(dir, latest, toolName);
}

/** Verifies a release Android APK's package name, certificate fingerprint, and SHA-256 checksum. */
export async function verifyAndroidReleaseApk(options: {
  apkPath: string;
  expectedPackage?: string;
  expectedCertSha256?: string;
  expectedVersionCode?: string;
  requireInstallPermission?: boolean;
}) {
  const apkPath = resolve(options.apkPath);
  if (!existsSync(apkPath)) throw new Error(`APK not found: ${apkPath}`);
  const expectedPkg = options.expectedPackage ?? EXPECTED_ANDROID_PACKAGE;

  const { stdout: badging } = await run(locateAndroidBuildTool('aapt2'), ['dump', 'badging', apkPath], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const identity = parseAapt2Badging(badging);
  if (identity.packageName !== expectedPkg) {
    throw new Error(`APK package mismatch: expected ${expectedPkg}, got ${identity.packageName}.`);
  }
  if (options.expectedVersionCode && identity.versionCode !== options.expectedVersionCode) {
    throw new Error(`APK versionCode mismatch: expected ${options.expectedVersionCode}, got ${identity.versionCode}.`);
  }
  const permissions = parseAapt2UsesPermissions(badging);
  if (options.requireInstallPermission !== false) {
    assertDirectApkInstallPermission(permissions);
  }

  const { stdout: certsOut } = await run(locateAndroidBuildTool('apksigner'), buildApksignerVerifyArgs(apkPath));
  const signingSchemes = parseApksignerSchemes(certsOut);
  assertRequiredApksignerSchemes(signingSchemes);
  const certDigests = parseApksignerCertDigests(certsOut);
  if (options.expectedCertSha256 && !certDigests.includes(options.expectedCertSha256.toLowerCase())) {
    throw new Error(`APK signing certificate SHA-256 mismatch. Found: ${certDigests.join(', ')}`);
  }

  const apkSha256 = await fileSha256Hex(apkPath);
  return {
    identity,
    hasInstallPermission: permissions.includes(REQUIRED_DIRECT_APK_PERMISSION),
    signingSchemes,
    certDigests,
    apkSha256,
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('android-apk-release.ts')) {
  void (async () => {
    const args = process.argv.slice(2);
    const apkIdx = args.indexOf('--apk');
    if (apkIdx === -1 || !args[apkIdx + 1]) {
      throw new Error(
        'Usage: tsx scripts/android-apk-release.ts --apk <file.apk> [--cert-sha256 <hex>] [--version-code <n>]',
      );
    }
    const certIdx = args.indexOf('--cert-sha256');
    const vcIdx = args.indexOf('--version-code');
    const report = await verifyAndroidReleaseApk({
      apkPath: args[apkIdx + 1]!,
      expectedCertSha256: certIdx !== -1 ? args[certIdx + 1] : undefined,
      expectedVersionCode: vcIdx !== -1 ? args[vcIdx + 1] : undefined,
    });
    console.info(JSON.stringify(report, null, 2));
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
