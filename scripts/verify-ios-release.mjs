import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXPECTED_IOS_BUNDLE_ID = 'com.fiftysea.tidehand.mobile';
export const EXPECTED_IOS_EXTENSION_BUNDLE_ID = 'com.fiftysea.tidehand.mobile.notification-service';
export const EXPECTED_IOS_APP_GROUP = 'group.com.fiftysea.tidehand.mobile';

/**
 * Evaluates extracted iOS `.ipa` plist & entitlements metadata against
 * TestFlight / App Store release gates.
 */
export function evaluateIosReleaseMetadata(meta, options = {}) {
  const errors = [];
  const expectedBundleId = options.expectedBundleId ?? EXPECTED_IOS_BUNDLE_ID;
  const expectedExtBundleId = options.expectedExtBundleId ?? `${expectedBundleId}.notification-service`;
  const expectedAppGroup = options.expectedAppGroup ?? `group.${expectedBundleId}`;

  if (meta.mainPlist.CFBundleIdentifier !== expectedBundleId) {
    errors.push(
      `Main bundle ID mismatch: expected "${expectedBundleId}", got "${meta.mainPlist.CFBundleIdentifier ?? 'missing'}".`,
    );
  }
  if (meta.mainPlist.ITSAppUsesNonExemptEncryption !== false) {
    errors.push('Main Info.plist missing ITSAppUsesNonExemptEncryption=false.');
  }
  const sceneRoles =
    meta.mainPlist?.UIApplicationSceneManifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication;
  if (!Array.isArray(sceneRoles) || sceneRoles.length === 0) {
    errors.push('Main Info.plist missing UIApplicationSceneManifest (required for iOS 27+ UIScene lifecycle).');
  }

  const mainGroups = meta.mainEntitlements['com.apple.security.application-groups'];
  if (!Array.isArray(mainGroups) || !mainGroups.includes(expectedAppGroup)) {
    errors.push(`Main app entitlements missing App Group "${expectedAppGroup}".`);
  }

  const mainKeychain = meta.mainEntitlements['keychain-access-groups'];
  if (
    !Array.isArray(mainKeychain) ||
    !mainKeychain.some((g) => typeof g === 'string' && g.endsWith(expectedAppGroup))
  ) {
    errors.push(`Main app entitlements missing keychain-access-groups ending with "${expectedAppGroup}".`);
  }

  const apsEnv = meta.mainEntitlements['aps-environment'];
  if (apsEnv !== 'production' && apsEnv !== 'development') {
    errors.push(`Main app entitlements missing valid aps-environment (got "${apsEnv ?? 'missing'}").`);
  }
  if (options.expectedApsEnvironment && apsEnv !== options.expectedApsEnvironment) {
    errors.push(`Expected aps-environment="${options.expectedApsEnvironment}", got "${apsEnv ?? 'missing'}".`);
  }

  if (!meta.extensionPlist) {
    errors.push('Embedded Notification Service Extension (.appex) not found inside PlugIns/.');
  } else {
    if (meta.extensionPlist.CFBundleIdentifier !== expectedExtBundleId) {
      errors.push(
        `Extension bundle ID mismatch: expected "${expectedExtBundleId}", got "${meta.extensionPlist.CFBundleIdentifier ?? 'missing'}".`,
      );
    }
    if (meta.extensionPlist.CFBundleShortVersionString !== meta.mainPlist.CFBundleShortVersionString) {
      errors.push('Extension CFBundleShortVersionString does not match main app.');
    }
    if (meta.extensionPlist.CFBundleVersion !== meta.mainPlist.CFBundleVersion) {
      errors.push('Extension CFBundleVersion does not match main app.');
    }
    const extGroups = meta.extensionEntitlements?.['com.apple.security.application-groups'];
    if (!Array.isArray(extGroups) || !extGroups.includes(expectedAppGroup)) {
      errors.push(`Extension entitlements missing App Group "${expectedAppGroup}".`);
    }
    const extKeychain = meta.extensionEntitlements?.['keychain-access-groups'];
    if (
      !Array.isArray(extKeychain) ||
      !extKeychain.some((g) => typeof g === 'string' && g.endsWith(expectedAppGroup))
    ) {
      errors.push(`Extension entitlements missing keychain-access-groups ending with "${expectedAppGroup}".`);
    }
  }

  if (options.requireOta) {
    const expoPlist = meta.expoPlist ?? {};
    if (typeof expoPlist.EXUpdatesURL !== 'string' || !expoPlist.EXUpdatesURL.startsWith('https://')) {
      errors.push('Expo.plist missing valid HTTPS EXUpdatesURL.');
    }
    if (options.expectedOtaUrl && expoPlist.EXUpdatesURL !== options.expectedOtaUrl) {
      errors.push(
        `EXUpdatesURL mismatch: expected "${options.expectedOtaUrl}", got "${expoPlist.EXUpdatesURL ?? 'missing'}".`,
      );
    }
    if (
      typeof expoPlist.EXUpdatesCodeSigningCertificate !== 'string' ||
      !expoPlist.EXUpdatesCodeSigningCertificate.includes('BEGIN CERTIFICATE')
    ) {
      errors.push('Expo.plist missing embedded X.509 EXUpdatesCodeSigningCertificate.');
    }
    if (options.expectedRuntimeVersion && expoPlist.EXUpdatesRuntimeVersion !== options.expectedRuntimeVersion) {
      errors.push(
        `EXUpdatesRuntimeVersion mismatch: expected "${options.expectedRuntimeVersion}", got "${expoPlist.EXUpdatesRuntimeVersion ?? 'missing'}".`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

async function readPlistJson(plistPath) {
  const { stdout } = await execFileAsync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

async function readCodesignEntitlementsJson(bundlePath) {
  const { stdout } = await execFileAsync('/usr/bin/codesign', ['-d', '--entitlements', ':-', '--xml', bundlePath], {
    encoding: 'utf8',
  });
  const xmlStart = stdout.indexOf('<?xml');
  if (xmlStart === -1) return {};
  const temp = mkdtempSync(join(tmpdir(), 'th-ent-'));
  try {
    const { writeFileSync } = await import('node:fs');
    const xmlPath = join(temp, 'ent.plist');
    writeFileSync(xmlPath, stdout.slice(xmlStart), 'utf8');
    return await readPlistJson(xmlPath);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function inspectIosIpa(ipaPath) {
  const fullPath = resolve(ipaPath);
  if (!existsSync(fullPath)) throw new Error(`IPA not found: ${fullPath}`);

  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-ipa-verify-'));
  try {
    await execFileAsync('/usr/bin/unzip', ['-q', fullPath, '-d', workDir]);
    const payloadDir = join(workDir, 'Payload');
    const appDirName = readdirSync(payloadDir).find((name) => name.endsWith('.app'));
    if (!appDirName) throw new Error('IPA Payload/ contains no .app bundle.');
    const appDir = join(payloadDir, appDirName);

    const mainPlist = await readPlistJson(join(appDir, 'Info.plist'));
    const mainEntitlements = await readCodesignEntitlementsJson(appDir);
    const expoPlistPath = join(appDir, 'Expo.plist');
    const expoPlist = existsSync(expoPlistPath) ? await readPlistJson(expoPlistPath) : null;

    const pluginsDir = join(appDir, 'PlugIns');
    let extensionPlist = null;
    let extensionEntitlements = null;
    if (existsSync(pluginsDir)) {
      const appexName = readdirSync(pluginsDir).find((name) => name.endsWith('.appex'));
      if (appexName) {
        const appexDir = join(pluginsDir, appexName);
        extensionPlist = await readPlistJson(join(appexDir, 'Info.plist'));
        extensionEntitlements = await readCodesignEntitlementsJson(appexDir);
      }
    }

    return {
      mainPlist,
      mainEntitlements,
      expoPlist,
      extensionPlist,
      extensionEntitlements,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const ipaIdx = args.indexOf('--ipa');
  if (ipaIdx === -1 || !args[ipaIdx + 1]) {
    throw new Error(
      'Usage: node scripts/verify-ios-release.mjs --ipa <file.ipa> [--require-ota] [--expected-ota-url <url>] [--expected-aps production|development] [--expected-runtime <fp>]',
    );
  }
  const readOpt = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };
  const meta = await inspectIosIpa(args[ipaIdx + 1]);
  const verdict = evaluateIosReleaseMetadata(meta, {
    requireOta: args.includes('--require-ota'),
    expectedOtaUrl: readOpt('--expected-ota-url'),
    expectedApsEnvironment: readOpt('--expected-aps'),
    expectedRuntimeVersion: readOpt('--expected-runtime'),
    expectedBundleId: readOpt('--expected-bundle-id'),
  });
  if (!verdict.ok) {
    throw new Error(`iOS IPA release verification failed:\n- ${verdict.errors.join('\n- ')}`);
  }
  console.info(
    `[tidehand:verify-ios] OK ${meta.mainPlist.CFBundleIdentifier} v${meta.mainPlist.CFBundleShortVersionString} (${meta.mainPlist.CFBundleVersion}), ` +
      `aps=${meta.mainEntitlements['aps-environment']}, ext=${meta.extensionPlist?.CFBundleIdentifier ?? 'none'}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
