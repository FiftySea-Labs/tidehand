import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const EXPECTED_ANDROID_PACKAGE = 'com.fiftysea.tidehand.mobile';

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

  const { stdout: certsOut } = await run(locateAndroidBuildTool('apksigner'), ['verify', '--print-certs', apkPath]);
  const certDigests = parseApksignerCertDigests(certsOut);
  if (options.expectedCertSha256 && !certDigests.includes(options.expectedCertSha256.toLowerCase())) {
    throw new Error(`APK signing certificate SHA-256 mismatch. Found: ${certDigests.join(', ')}`);
  }

  const apkSha256 = await fileSha256Hex(apkPath);
  return { identity, certDigests, apkSha256 };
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
