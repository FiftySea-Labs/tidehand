import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXPECTED_IOS_BUNDLE_ID = 'com.fiftysea.tidehand.mobile';
export const EXPECTED_IOS_EXTENSION_BUNDLE_ID = 'com.fiftysea.tidehand.mobile.notification-service';
export const EXPECTED_IOS_SHARE_EXTENSION_BUNDLE_ID = 'com.fiftysea.tidehand.mobile.share-extension';
export const EXPECTED_IOS_APP_GROUP = 'group.com.fiftysea.tidehand.mobile';
export const REQUIRED_IOS_CALENDAR_PLIST_KEYS = [
  'NSCalendarsUsageDescription',
  'NSCalendarsFullAccessUsageDescription',
  'NSRemindersUsageDescription',
  'NSRemindersFullAccessUsageDescription',
];
export const REQUIRED_IOS_FABRIC_COMPONENTS = ['RNCWebView'];
export const REQUIRED_IOS_FABRIC_MODULES = ['RNCWebViewModule'];

function stripObjCComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Extracts registered third-party Fabric component and module names from React Native's
 * generated `RCTThirdPartyComponentsProvider.mm` and `RCTModuleProviders.mm`.
 */
export function inspectIosCodegenProviders(codegenDir) {
  const fullDir = resolve(codegenDir);
  const componentsPath = join(fullDir, 'RCTThirdPartyComponentsProvider.mm');
  const modulesPath = join(fullDir, 'RCTModuleProviders.mm');
  if (!existsSync(componentsPath)) {
    throw new Error(`RCTThirdPartyComponentsProvider.mm not found in codegen dir: ${fullDir}`);
  }
  if (!existsSync(modulesPath)) {
    throw new Error(`RCTModuleProviders.mm not found in codegen dir: ${fullDir}`);
  }
  const componentsSrc = stripObjCComments(readFileSync(componentsPath, 'utf8'));
  const fabricComponents = [
    ...componentsSrc.matchAll(/@"([A-Za-z0-9_]+)"\s*:\s*NSClassFromString\(@"[A-Za-z0-9_]+"\)/g),
  ].map((match) => match[1]);
  const modulesSrc = stripObjCComments(readFileSync(modulesPath, 'utf8'));
  const fabricModules = [...modulesSrc.matchAll(/@"([A-Za-z0-9_]+)"\s*:\s*@"[A-Za-z0-9_]+"/g)].map((match) => match[1]);
  return { fabricComponents, fabricModules };
}

function resolveExtensionEntry(meta, expectedBundleId, fallbackKeyPrefix, nameHint) {
  const plistKey = `${fallbackKeyPrefix}Plist`;
  const entitlementsKey = `${fallbackKeyPrefix}Entitlements`;
  if (Array.isArray(meta.extensions)) {
    const byBundleId = meta.extensions.find((ext) => ext?.plist?.CFBundleIdentifier === expectedBundleId);
    if (byBundleId) return { plist: byBundleId.plist, entitlements: byBundleId.entitlements ?? {} };
    const byName = meta.extensions.find(
      (ext) => typeof ext?.name === 'string' && ext.name.toLowerCase().includes(nameHint),
    );
    if (byName) return { plist: byName.plist, entitlements: byName.entitlements ?? {} };
  }
  if (meta[plistKey]) {
    return { plist: meta[plistKey], entitlements: meta[entitlementsKey] ?? {} };
  }
  return null;
}

export function resolveIosEmbeddedRuntimeVersion(meta) {
  const raw = meta?.expoPlist?.EXUpdatesRuntimeVersion;
  if (raw === 'file:fingerprint') {
    const embedded = typeof meta?.embeddedFingerprint === 'string' ? meta.embeddedFingerprint.trim() : '';
    return embedded || null;
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * Evaluates extracted iOS `.ipa` plist & entitlements metadata against
 * TestFlight / App Store release gates.
 */
export function evaluateIosReleaseMetadata(meta, options = {}) {
  const errors = [];
  const expectedBundleId = options.expectedBundleId ?? EXPECTED_IOS_BUNDLE_ID;
  const expectedExtBundleId = options.expectedExtBundleId ?? `${expectedBundleId}.notification-service`;
  const expectedShareExtBundleId = options.expectedShareExtBundleId ?? `${expectedBundleId}.share-extension`;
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
  if (options.requireCalendarPListKeys !== false) {
    for (const key of REQUIRED_IOS_CALENDAR_PLIST_KEYS) {
      const value = meta.mainPlist?.[key];
      if (typeof value !== 'string' || !value.trim()) {
        errors.push(
          `Main Info.plist missing ${key} (required by expo-calendar OnCreate to prevent iOS launch EXFatal).`,
        );
      }
    }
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

  const notifExt = resolveExtensionEntry(meta, expectedExtBundleId, 'extension', 'notification');
  if (!notifExt) {
    errors.push('Embedded Notification Service Extension (.appex) not found inside PlugIns/.');
  } else {
    if (notifExt.plist.CFBundleIdentifier !== expectedExtBundleId) {
      errors.push(
        `Extension bundle ID mismatch: expected "${expectedExtBundleId}", got "${notifExt.plist.CFBundleIdentifier ?? 'missing'}".`,
      );
    }
    if (notifExt.plist.CFBundleShortVersionString !== meta.mainPlist.CFBundleShortVersionString) {
      errors.push('Extension CFBundleShortVersionString does not match main app.');
    }
    if (notifExt.plist.CFBundleVersion !== meta.mainPlist.CFBundleVersion) {
      errors.push('Extension CFBundleVersion does not match main app.');
    }
    const extGroups = notifExt.entitlements?.['com.apple.security.application-groups'];
    if (!Array.isArray(extGroups) || !extGroups.includes(expectedAppGroup)) {
      errors.push(`Extension entitlements missing App Group "${expectedAppGroup}".`);
    }
    const extKeychain = notifExt.entitlements?.['keychain-access-groups'];
    if (
      !Array.isArray(extKeychain) ||
      !extKeychain.some((g) => typeof g === 'string' && g.endsWith(expectedAppGroup))
    ) {
      errors.push(`Extension entitlements missing keychain-access-groups ending with "${expectedAppGroup}".`);
    }
  }

  const checkShareExt =
    options.requireShareExtension === true ||
    (options.requireShareExtension !== false &&
      (Array.isArray(meta.extensions) || meta.shareExtensionPlist !== undefined));
  if (checkShareExt) {
    const shareExt = resolveExtensionEntry(meta, expectedShareExtBundleId, 'shareExtension', 'share');
    if (!shareExt) {
      errors.push('Embedded Share Extension (.appex) not found inside PlugIns/.');
    } else {
      if (shareExt.plist.CFBundleIdentifier !== expectedShareExtBundleId) {
        errors.push(
          `Share Extension bundle ID mismatch: expected "${expectedShareExtBundleId}", got "${shareExt.plist.CFBundleIdentifier ?? 'missing'}".`,
        );
      }
      if (shareExt.plist.CFBundleShortVersionString !== meta.mainPlist.CFBundleShortVersionString) {
        errors.push('Share Extension CFBundleShortVersionString does not match main app.');
      }
      if (shareExt.plist.CFBundleVersion !== meta.mainPlist.CFBundleVersion) {
        errors.push('Share Extension CFBundleVersion does not match main app.');
      }
      const shareGroups = shareExt.entitlements?.['com.apple.security.application-groups'];
      if (!Array.isArray(shareGroups) || !shareGroups.includes(expectedAppGroup)) {
        errors.push(`Share Extension entitlements missing App Group "${expectedAppGroup}".`);
      }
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
    const resolvedRuntimeVersion = resolveIosEmbeddedRuntimeVersion(meta);
    if (expoPlist.EXUpdatesRuntimeVersion === 'file:fingerprint' && !resolvedRuntimeVersion) {
      errors.push(
        'Expo.plist specifies EXUpdatesRuntimeVersion="file:fingerprint" but EXUpdates.bundle/fingerprint is missing or empty.',
      );
    }
    if (options.expectedRuntimeVersion && resolvedRuntimeVersion !== options.expectedRuntimeVersion) {
      errors.push(
        `EXUpdatesRuntimeVersion mismatch: expected "${options.expectedRuntimeVersion}", got "${resolvedRuntimeVersion ?? 'missing'}".`,
      );
    }
  }

  const requiredFabricComponents = options.requiredFabricComponents ?? REQUIRED_IOS_FABRIC_COMPONENTS;
  const requiredFabricModules = options.requiredFabricModules ?? REQUIRED_IOS_FABRIC_MODULES;
  if (Array.isArray(meta.fabricComponents) || options.requireFabricProviders === true) {
    const registeredComponents = new Set(Array.isArray(meta.fabricComponents) ? meta.fabricComponents : []);
    for (const name of requiredFabricComponents) {
      if (!registeredComponents.has(name)) {
        errors.push(`RCTThirdPartyComponentsProvider missing required iOS Fabric component "${name}".`);
      }
    }
  }
  if (Array.isArray(meta.fabricModules) || options.requireFabricProviders === true) {
    const registeredModules = new Set(Array.isArray(meta.fabricModules) ? meta.fabricModules : []);
    for (const name of requiredFabricModules) {
      if (!registeredModules.has(name)) {
        errors.push(`RCTModuleProviders missing required iOS Fabric TurboModule "${name}".`);
      }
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
    const embeddedFingerprintPath = join(appDir, 'EXUpdates.bundle', 'fingerprint');
    const embeddedFingerprint = existsSync(embeddedFingerprintPath)
      ? readFileSync(embeddedFingerprintPath, 'utf8').trim() || null
      : null;

    const pluginsDir = join(appDir, 'PlugIns');
    const extensions = [];
    if (existsSync(pluginsDir)) {
      const appexNames = readdirSync(pluginsDir)
        .filter((name) => name.endsWith('.appex'))
        .sort();
      for (const appexName of appexNames) {
        const appexDir = join(pluginsDir, appexName);
        const plist = await readPlistJson(join(appexDir, 'Info.plist'));
        const entitlements = await readCodesignEntitlementsJson(appexDir);
        extensions.push({ name: appexName, plist, entitlements });
      }
    }

    const notifEntry =
      extensions.find((ext) => ext.plist?.CFBundleIdentifier?.endsWith('.notification-service')) ??
      extensions.find((ext) => ext.name.toLowerCase().includes('notification')) ??
      null;
    const shareEntry =
      extensions.find((ext) => ext.plist?.CFBundleIdentifier?.endsWith('.share-extension')) ??
      extensions.find((ext) => ext.name.toLowerCase().includes('share')) ??
      null;

    return {
      mainPlist,
      mainEntitlements,
      expoPlist,
      embeddedFingerprint,
      extensions,
      extensionPlist: notifEntry?.plist ?? null,
      extensionEntitlements: notifEntry?.entitlements ?? null,
      shareExtensionPlist: shareEntry?.plist ?? null,
      shareExtensionEntitlements: shareEntry?.entitlements ?? null,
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
      'Usage: node scripts/verify-ios-release.mjs --ipa <file.ipa> [--codegen-dir <ios/build/generated/ios>] [--require-ota] [--expected-ota-url <url>] [--expected-aps production|development] [--expected-runtime <fp>]',
    );
  }
  const readOpt = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };
  const hasCodegenFlag = args.includes('--codegen-dir');
  const codegenDir = readOpt('--codegen-dir');
  if (hasCodegenFlag && (!codegenDir || codegenDir.startsWith('--'))) {
    throw new Error('--codegen-dir requires a non-empty directory path.');
  }
  const meta = await inspectIosIpa(args[ipaIdx + 1]);
  if (hasCodegenFlag) {
    Object.assign(meta, inspectIosCodegenProviders(codegenDir));
  }
  const verdict = evaluateIosReleaseMetadata(meta, {
    requireOta: args.includes('--require-ota'),
    requireFabricProviders: hasCodegenFlag,
    expectedOtaUrl: readOpt('--expected-ota-url'),
    expectedApsEnvironment: readOpt('--expected-aps'),
    expectedRuntimeVersion: readOpt('--expected-runtime'),
    expectedBundleId: readOpt('--expected-bundle-id'),
  });
  if (!verdict.ok) {
    throw new Error(`iOS IPA release verification failed:\n- ${verdict.errors.join('\n- ')}`);
  }
  const fabricSummary = hasCodegenFlag
    ? `, fabric=${meta.fabricComponents?.length ?? 0}c/${meta.fabricModules?.length ?? 0}m`
    : '';
  const resolvedRuntimeVersion = resolveIosEmbeddedRuntimeVersion(meta);
  const runtimeSummary = resolvedRuntimeVersion ? `, runtimeVersion=${resolvedRuntimeVersion}` : '';
  console.info(
    `[tidehand:verify-ios] OK ${meta.mainPlist.CFBundleIdentifier} v${meta.mainPlist.CFBundleShortVersionString} (${meta.mainPlist.CFBundleVersion}), ` +
      `aps=${meta.mainEntitlements['aps-environment']}, ext=${meta.extensionPlist?.CFBundleIdentifier ?? 'none'}, shareExt=${meta.shareExtensionPlist?.CFBundleIdentifier ?? 'none'}${fabricSummary}${runtimeSummary}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
