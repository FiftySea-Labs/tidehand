import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeBase64Url, validatePushDispatchBody } from '@tidehand/remote-protocol';
import type { Item, Store } from '../src/shared/host';
import { createRemotePushService, REMOTE_PUSH_TABLE } from '../src/main/remote/push';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(tables.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return [...(tables.get(scope)?.values() ?? [])].map((v) => structuredClone(v) as T);
    },
    put<T extends Item>(scope: string, item: T) {
      let map = tables.get(scope);
      if (!map) {
        map = new Map();
        tables.set(scope, map);
      }
      map.set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove(scope: string, id: string) {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
  };
}
import { generateOtaCodeSigningCertificate, signExpoPart, verifyExpoPartSignature } from '../scripts/mobile-ota-lib';
import { buildNotarytoolSubmitArgs } from '../scripts/notarize-mac-dmg.mjs';
import {
  evaluateIosReleaseMetadata,
  inspectIosCodegenProviders,
  resolveIosEmbeddedRuntimeVersion,
} from '../scripts/verify-ios-release.mjs';
import { evaluateMacSignatureReport, parseCodesignDetails } from '../scripts/verify-mac-release.mjs';

test('AC-APPLE-2: verify-mac-release parses codesign metadata and enforces Developer ID + Hardened Runtime + Notarization', () => {
  const sampleSigned = [
    'Executable=/Applications/TideHand.app/Contents/MacOS/TideHand',
    'Identifier=com.fiftysea.tidehand.desktop',
    'Format=app bundle with Mach-O thin (arm64)',
    'CodeDirectory v=20500 size=1024 flags=0x10000(runtime) hashes=20+7 location=embedded',
    'Authority=Developer ID Application: FiftySea Inc. (TEAM123456)',
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    'TeamIdentifier=TEAM123456',
  ].join('\n');

  const parsed = parseCodesignDetails(sampleSigned);
  equal(parsed.identifier, 'com.fiftysea.tidehand.desktop');
  equal(parsed.teamIdentifier, 'TEAM123456');
  equal(parsed.isDeveloperId, true);
  equal(parsed.hasHardenedRuntime, true);
  equal(parsed.isAdHoc, false);

  const okVerdict = evaluateMacSignatureReport(
    {
      isApp: true,
      codesign: parsed,
      codesignVerified: true,
      spctlAccepted: true,
      staplerValid: true,
    },
    { requireSigned: true, requireNotarized: true, expectedTeamId: 'TEAM123456' },
  );
  equal(okVerdict.ok, true);

  const adHocParsed = parseCodesignDetails(
    'Identifier=com.fiftysea.tidehand.desktop\nSignature=adhoc\nTeamIdentifier=not set',
  );
  const failVerdict = evaluateMacSignatureReport(
    {
      isApp: true,
      codesign: adHocParsed,
      codesignVerified: true,
      spctlAccepted: false,
      staplerValid: false,
    },
    { requireSigned: true, requireNotarized: true },
  );
  equal(failVerdict.ok, false);
  ok(failVerdict.errors.some((e: string) => e.includes('Developer ID Application')));
  ok(failVerdict.errors.some((e: string) => e.includes('Hardened Runtime')));
  ok(failVerdict.errors.some((e: string) => e.includes('spctl')));
  ok(failVerdict.errors.some((e: string) => e.includes('stapler')));
});

test('AC-APPLE-2: notarize-mac-dmg builds notarytool args across all 3 Apple credential modes', () => {
  deepEqual(buildNotarytoolSubmitArgs('/tmp/TideHand.dmg', { keychainProfile: 'tidehand-notary' }), [
    'notarytool',
    'submit',
    '/tmp/TideHand.dmg',
    '--wait',
    '--keychain-profile',
    'tidehand-notary',
  ]);
  deepEqual(
    buildNotarytoolSubmitArgs('/tmp/TideHand.dmg', {
      appleApiKey: '/tmp/AuthKey.p8',
      appleApiKeyId: 'KEY123',
      appleApiIssuer: 'ISSUER456',
    }),
    [
      'notarytool',
      'submit',
      '/tmp/TideHand.dmg',
      '--wait',
      '--key',
      '/tmp/AuthKey.p8',
      '--key-id',
      'KEY123',
      '--issuer',
      'ISSUER456',
    ],
  );
});

test('AC-APPLE-4: desktop push service stores apnsEnvironment and auto-prunes unregistered tokens', async () => {
  const store = createMemoryStore();
  const secretMap = new Map<string, string>();
  const secrets = {
    get: async (k: string) => secretMap.get(k) ?? null,
    set: async (k: string, v: string) => {
      if (!v) secretMap.delete(k);
      else secretMap.set(k, v);
    },
  };

  const dispatched: Array<{ deviceId: string; apnsEnvironment?: string }> = [];
  const push = createRemotePushService({
    store,
    secrets,
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    deliverToGateway: async (payload) => {
      dispatched.push({ deviceId: payload.deviceId, apnsEnvironment: payload.apnsEnvironment });
      return { unregistered: true };
    },
  });

  await push.register('dev-ios-1', {
    platform: 'ios',
    pushToken: 'ab'.repeat(32),
    pushSealSecret: encodeBase64Url(randomBytes(32)),
    apnsEnvironment: 'development',
  });

  ok(store.get(REMOTE_PUSH_TABLE, 'dev-ios-1'));
  const sent = await push.onRunSettled({
    runId: 'run-1',
    entityName: 'Research Bot',
    status: 'succeeded',
    summary: 'Done',
  });
  equal(sent, 0);
  deepEqual(dispatched, [{ deviceId: 'dev-ios-1', apnsEnvironment: 'development' }]);
  // Dead token automatically removed from store and secret vault.
  equal(store.get(REMOTE_PUSH_TABLE, 'dev-ios-1'), undefined);
  equal(secretMap.has('remote-push-seal-dev-ios-1'), false);

  const validCodec = validatePushDispatchBody({
    deviceId: 'dev-ios-1',
    platform: 'ios',
    pushToken: 'ab'.repeat(32),
    collapseId: 'c-1',
    apnsEnvironment: 'development',
    sealedPayload: { v: 1, salt: 's', iv: 'i', ct: 'c' },
  });
  equal(validCodec.ok, true);
  if (validCodec.ok) equal(validCodec.value.apnsEnvironment, 'development');

  const badCodec = validatePushDispatchBody({
    deviceId: 'dev-ios-1',
    platform: 'ios',
    pushToken: 'ab'.repeat(32),
    collapseId: 'c-1',
    apnsEnvironment: 'invalid-env',
    sealedPayload: { v: 1, salt: 's', iv: 'i', ct: 'c' },
  });
  equal(badCodec.ok, false);
  push.close();
});

test('AC-APPLE-7: verify-ios-release enforces bundle IDs, shared Keychain entitlements, extension parity, and embedded OTA cert', () => {
  const validMeta = {
    mainPlist: {
      CFBundleIdentifier: 'com.fiftysea.tidehand.mobile',
      CFBundleShortVersionString: '0.1.0',
      CFBundleVersion: '2',
      ITSAppUsesNonExemptEncryption: false,
      NSCalendarsUsageDescription: 'TideHand adds events to your calendar only when you tap Add to Calendar.',
      NSCalendarsFullAccessUsageDescription: 'TideHand adds events to your calendar only when you tap Add to Calendar.',
      NSRemindersUsageDescription:
        'TideHand requests reminders access only if you choose to save a reminder from an action card.',
      NSRemindersFullAccessUsageDescription:
        'TideHand requests reminders access only if you choose to save a reminder from an action card.',
      UIApplicationSceneManifest: {
        UIApplicationSupportsMultipleScenes: false,
        UISceneConfigurations: {
          UIWindowSceneSessionRoleApplication: [
            {
              UISceneConfigurationName: 'Default Configuration',
              UISceneDelegateClassName: 'TideHand.SceneDelegate',
            },
          ],
        },
      },
    },
    mainEntitlements: {
      'aps-environment': 'production',
      'com.apple.security.application-groups': ['group.com.fiftysea.tidehand.mobile'],
      'keychain-access-groups': ['TEAM123456.group.com.fiftysea.tidehand.mobile'],
    },
    extensionPlist: {
      CFBundleIdentifier: 'com.fiftysea.tidehand.mobile.notification-service',
      CFBundleShortVersionString: '0.1.0',
      CFBundleVersion: '2',
    },
    extensionEntitlements: {
      'com.apple.security.application-groups': ['group.com.fiftysea.tidehand.mobile'],
      'keychain-access-groups': ['TEAM123456.group.com.fiftysea.tidehand.mobile'],
    },
    expoPlist: {
      EXUpdatesURL: 'https://ota.tidehand.app/manifest',
      EXUpdatesCodeSigningCertificate: '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----',
      EXUpdatesRuntimeVersion: 'fp-abc',
    },
  };

  equal(
    evaluateIosReleaseMetadata(validMeta, {
      requireOta: true,
      expectedOtaUrl: 'https://ota.tidehand.app/manifest',
      expectedApsEnvironment: 'production',
      expectedRuntimeVersion: 'fp-abc',
    }).ok,
    true,
  );

  // `file:fingerprint` runtimeVersion resolves via `EXUpdates.bundle/fingerprint` and fails closed when missing.
  const fileFpMeta = {
    ...validMeta,
    expoPlist: {
      ...validMeta.expoPlist,
      EXUpdatesRuntimeVersion: 'file:fingerprint',
    },
    embeddedFingerprint: 'f9c73fae24a9e18653d7e073c500fc185b6444d7',
  };
  equal(resolveIosEmbeddedRuntimeVersion(fileFpMeta), 'f9c73fae24a9e18653d7e073c500fc185b6444d7');
  equal(
    evaluateIosReleaseMetadata(fileFpMeta, {
      requireOta: true,
      expectedOtaUrl: 'https://ota.tidehand.app/manifest',
      expectedRuntimeVersion: 'f9c73fae24a9e18653d7e073c500fc185b6444d7',
    }).ok,
    true,
  );
  const missingEmbeddedFp = evaluateIosReleaseMetadata(
    { ...fileFpMeta, embeddedFingerprint: null },
    { requireOta: true },
  );
  equal(missingEmbeddedFp.ok, false);
  ok(missingEmbeddedFp.errors.some((e: string) => e.includes('EXUpdates.bundle/fingerprint')));
  const wrongEmbeddedFp = evaluateIosReleaseMetadata(fileFpMeta, {
    requireOta: true,
    expectedRuntimeVersion: '0000000000000000000000000000000000000000',
  });
  equal(wrongEmbeddedFp.ok, false);
  ok(wrongEmbeddedFp.errors.some((e: string) => e.includes('EXUpdatesRuntimeVersion mismatch')));

  const missingKeychain = evaluateIosReleaseMetadata(
    {
      ...validMeta,
      extensionEntitlements: {
        'com.apple.security.application-groups': ['group.com.fiftysea.tidehand.mobile'],
      },
    },
    { requireOta: true },
  );
  equal(missingKeychain.ok, false);
  ok(missingKeychain.errors.some((e: string) => e.includes('keychain-access-groups')));

  // Multi-extension IPAs must resolve both Notification Service and Share extensions regardless of directory order.
  const multiExtMeta = {
    mainPlist: validMeta.mainPlist,
    mainEntitlements: validMeta.mainEntitlements,
    expoPlist: validMeta.expoPlist,
    extensions: [
      {
        name: 'TideHandShareExtension.appex',
        plist: {
          CFBundleIdentifier: 'com.fiftysea.tidehand.mobile.share-extension',
          CFBundleShortVersionString: '0.1.0',
          CFBundleVersion: '2',
        },
        entitlements: {
          'com.apple.security.application-groups': ['group.com.fiftysea.tidehand.mobile'],
        },
      },
      {
        name: 'TideHandNotificationService.appex',
        plist: validMeta.extensionPlist,
        entitlements: validMeta.extensionEntitlements,
      },
    ],
  };
  equal(
    evaluateIosReleaseMetadata(multiExtMeta, {
      requireOta: true,
      expectedOtaUrl: 'https://ota.tidehand.app/manifest',
      expectedApsEnvironment: 'production',
      expectedRuntimeVersion: 'fp-abc',
    }).ok,
    true,
  );

  // Missing Share Extension or mismatched Share Extension App Group / version must fail verification.
  const missingShareExt = evaluateIosReleaseMetadata(
    {
      ...multiExtMeta,
      extensions: [multiExtMeta.extensions[1]],
    },
    { requireOta: true },
  );
  equal(missingShareExt.ok, false);
  ok(missingShareExt.errors.some((e: string) => e.includes('Share Extension')));

  const badShareGroup = evaluateIosReleaseMetadata(
    {
      ...multiExtMeta,
      extensions: [
        {
          ...multiExtMeta.extensions[0],
          plist: { ...multiExtMeta.extensions[0].plist, CFBundleVersion: '99' },
          entitlements: { 'com.apple.security.application-groups': ['group.wrong'] },
        },
        multiExtMeta.extensions[1],
      ],
    },
    { requireOta: true },
  );
  equal(badShareGroup.ok, false);
  ok(badShareGroup.errors.some((e: string) => e.includes('Share Extension CFBundleVersion')));
  ok(badShareGroup.errors.some((e: string) => e.includes('Share Extension entitlements missing App Group')));

  // Missing NSRemindersFullAccessUsageDescription triggers expo-calendar OnCreate EXFatal on iOS 17+ cold launch.
  const { NSRemindersFullAccessUsageDescription: _omit, ...plistMissingReminders } = validMeta.mainPlist;
  const missingReminders = evaluateIosReleaseMetadata(
    {
      ...multiExtMeta,
      mainPlist: plistMissingReminders,
    },
    { requireOta: true },
  );
  equal(missingReminders.ok, false);
  ok(missingReminders.errors.some((e: string) => e.includes('NSRemindersFullAccessUsageDescription')));

  // Missing RNCWebView / RNCWebViewModule in generated iOS Fabric providers must fail release verification.
  const missingWebView = evaluateIosReleaseMetadata(
    {
      ...multiExtMeta,
      fabricComponents: ['RNSScreen'],
      fabricModules: [],
    },
    { requireOta: true, requireFabricProviders: true },
  );
  equal(missingWebView.ok, false);
  ok(missingWebView.errors.some((e: string) => e.includes('RNCWebView')));
  ok(missingWebView.errors.some((e: string) => e.includes('RNCWebViewModule')));

  const validFabric = evaluateIosReleaseMetadata(
    {
      ...multiExtMeta,
      fabricComponents: ['RNSScreen', 'RNCWebView'],
      fabricModules: ['RNCWebViewModule'],
    },
    { requireOta: true, requireFabricProviders: true },
  );
  equal(validFabric.ok, true);

  // `requireFabricProviders: true` without provider arrays must fail closed.
  const omittedFabric = evaluateIosReleaseMetadata(multiExtMeta, { requireOta: true, requireFabricProviders: true });
  equal(omittedFabric.ok, false);
  ok(omittedFabric.errors.some((e: string) => e.includes('RNCWebView')));
  ok(omittedFabric.errors.some((e: string) => e.includes('RNCWebViewModule')));

  const codegenDir = mkdtempSync(join(tmpdir(), 'tidehand-ios-codegen-verify-'));
  try {
    throws(() => inspectIosCodegenProviders(codegenDir), /RCTThirdPartyComponentsProvider\.mm not found/);

    writeFileSync(
      join(codegenDir, 'RCTThirdPartyComponentsProvider.mm'),
      [
        'thirdPartyComponents = @{',
        '  // @"CommentedOut": NSClassFromString(@"CommentedOut"),',
        '  /* @"BlockCommented": NSClassFromString(@"BlockCommented"), */',
        '  @"EmptyClass": NSClassFromString(@""),',
        '  @"RNSScreen": NSClassFromString(@"RNSScreenView"),',
        '  @"RNCWebView": NSClassFromString(@"RNCWebView"),',
        '};',
      ].join('\n'),
      'utf8',
    );
    throws(() => inspectIosCodegenProviders(codegenDir), /RCTModuleProviders\.mm not found/);

    writeFileSync(
      join(codegenDir, 'RCTModuleProviders.mm'),
      'moduleMapping = @{ /* @"CommentedMod": @"CommentedMod", */ @"RNCWebViewModule": @"RNCWebViewModule" };\n',
      'utf8',
    );
    deepEqual(inspectIosCodegenProviders(codegenDir), {
      fabricComponents: ['RNSScreen', 'RNCWebView'],
      fabricModules: ['RNCWebViewModule'],
    });

    // CLI `--codegen-dir ""` must fail closed instead of silently skipping Fabric verification.
    let cliFailed = false;
    try {
      execFileSync(
        process.execPath,
        [join(process.cwd(), 'scripts', 'verify-ios-release.mjs'), '--ipa', 'nonexistent.ipa', '--codegen-dir', ''],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
      cliFailed = stderr.includes('--codegen-dir requires a non-empty directory path');
    }
    equal(cliFailed, true);
  } finally {
    rmSync(codegenDir, { recursive: true, force: true });
  }
});

test('AC-APPLE-7: generateOtaCodeSigningCertificate produces valid X.509 cert and repo bundles public ota-cert.pem only', () => {
  const { privateKeyPem, certificatePem } = generateOtaCodeSigningCertificate({ commonName: 'TideHand Test OTA' });
  ok(certificatePem.includes('-----BEGIN CERTIFICATE-----'));
  const sig = signExpoPart('{"id":"test"}', privateKeyPem);
  equal(verifyExpoPartSignature('{"id":"test"}', sig, certificatePem), true);

  const repoCertPath = join(process.cwd(), 'apps', 'mobile', 'certs', 'ota-cert.pem');
  ok(existsSync(repoCertPath));
  const repoCert = readFileSync(repoCertPath, 'utf8');
  ok(repoCert.includes('-----BEGIN CERTIFICATE-----'));
  equal(repoCert.includes('PRIVATE KEY'), false);
});

test('AC-APPLE-2: electron-builder signs DMGs whenever formal signing is enabled and make:mac:signed scopes TIDEHAND_REQUIRE_SIGNED to electron-builder', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const config = require('../electron-builder.config.cjs');
  equal(config.appId, 'com.fiftysea.tidehand.desktop');
  equal(config.dmg.sign, config.mac.hardenedRuntime);
  deepEqual(config.mac.target, [{ target: 'zip' }, { target: 'dmg' }]);

  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  ok(String(pkg.scripts['make:mac:signed']).includes('TIDEHAND_REQUIRE_SIGNED=1 electron-builder'));
});
