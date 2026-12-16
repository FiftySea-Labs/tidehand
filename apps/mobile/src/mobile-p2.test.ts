import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import appConfig from '../app.config';
import {
  ACTION_ALLOW_ONCE,
  ACTION_DENY,
  parseNotificationResponseAction,
} from './features/notifications/notificationRuntime';
import {
  clearHostPushSealSecret,
  ensureHostPushSealSecret,
  registerHostSealedPush,
} from './features/notifications/pushRegistration';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');
const require = createRequire(import.meta.url);

test('M07 P2: eas.json and app.config.ts configure dual-platform iOS/Android builds, Apple capabilities, and deep links', () => {
  const eas = JSON.parse(readFileSync(join(mobileRoot, 'eas.json'), 'utf8'));
  assert.equal(eas.cli.appVersionSource, 'local');
  assert.equal(eas.build.development.developmentClient, true);
  assert.equal(eas.build.preview.android.buildType, 'apk');
  assert.equal(eas.build.preview.env.TIDEHAND_ENABLE_SELF_UPDATE_APK, '1');
  assert.equal(eas.build.preview.env.TIDEHAND_MOBILE_OTA_URL, 'https://ota-staging.tidehand.app/manifest');
  assert.equal(eas.build['production-apk'].distribution, 'internal');
  assert.equal(eas.build['production-apk'].channel, 'production');
  assert.equal(eas.build['production-apk'].android.buildType, 'apk');
  assert.equal(eas.build['production-apk'].env.EXPO_PUBLIC_APP_ENV, 'production');
  assert.equal(eas.build['production-apk'].env.TIDEHAND_ENABLE_SELF_UPDATE_APK, '1');
  assert.equal(eas.build['production-apk'].env.TIDEHAND_MOBILE_OTA_URL, 'https://ota.tidehand.app/manifest');
  assert.equal(eas.build['production-apk'].env.TIDEHAND_MOBILE_POLICY_BASE_URL, 'https://ota.tidehand.app');
  assert.notEqual(eas.build['production-apk'].autoIncrement, true);
  assert.equal(eas.build.production.android.buildType, 'app-bundle');
  assert.equal(eas.build.production.env.TIDEHAND_ENABLE_SELF_UPDATE_APK, undefined);
  assert.equal(eas.build.production.env.TIDEHAND_MOBILE_OTA_URL, 'https://ota.tidehand.app/manifest');
  // Dynamic app.config.ts with appVersionSource="local" cannot use EAS autoIncrement;
  // build numbers are bumped deterministically via scripts/prepare-release.mjs.
  assert.notEqual(eas.build.production.autoIncrement, true);
  assert.match(String(eas.submit?.production?.ios?.ascAppId ?? ''), /^\d+$/);

  const { expo } = appConfig;
  assert.equal(expo.ios.bundleIdentifier, 'com.fiftysea.tidehand.mobile');
  assert.equal(expo.ios.infoPlist.ITSAppUsesNonExemptEncryption, false);
  assert.ok(
    expo.ios.entitlements['com.apple.security.application-groups'].includes('group.com.fiftysea.tidehand.mobile'),
  );
  assert.ok(
    expo.ios.entitlements['keychain-access-groups'].includes(
      '$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile',
    ),
  );
  assert.ok(
    expo.ios.entitlements['aps-environment'] === 'development' ||
      expo.ios.entitlements['aps-environment'] === 'production',
  );
  assert.ok(expo.ios.infoPlist.UIBackgroundModes.includes('remote-notification'));
  assert.equal(
    expo.ios.infoPlist.TideHandKeychainAccessGroup,
    '$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile',
  );
  assert.ok(
    expo.plugins.some(
      (plugin) => plugin === 'expo-notifications' || (Array.isArray(plugin) && plugin[0] === 'expo-notifications'),
    ),
  );
  assert.ok(expo.plugins.includes('./plugins/with-brand-assets'));
  assert.equal(expo.icon, './assets/icons/app-icon.png');
  assert.equal(expo.splash.backgroundColor, '#F5F3F0');

  assert.equal(expo.android.package, 'com.fiftysea.tidehand.mobile');
  assert.equal(expo.android.edgeToEdgeEnabled, true);
  assert.ok(expo.android.permissions.includes('android.permission.POST_NOTIFICATIONS'));
  assert.ok(expo.android.permissions.includes('android.permission.USE_BIOMETRIC'));
  const deepLinkHosts = expo.android.intentFilters[0]!.data.map((d) => d.host);
  assert.ok(deepLinkHosts.includes('pair'));
  assert.ok(deepLinkHosts.includes('host'));
  assert.ok(deepLinkHosts.includes('flows'));
  assert.ok(deepLinkHosts.includes('tasks'));

  const pkg = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8'));
  assert.ok(typeof pkg.dependencies['expo-notifications'] === 'string');
  assert.equal(pkg.dependencies['tidehand-push-seal'], 'file:./modules/tidehand-push-seal');
});

test('M07/M14 P2: Expo config plugins apply Android R8/LAN security and idempotent iOS NotificationService Keychain Sharing', () => {
  const androidPlugin = require(join(mobileRoot, 'plugins', 'with-android-release-optimization.js'));
  const upgraded = androidPlugin.enableDefaultProguardOptimizations(
    'proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"',
  );
  assert.ok(upgraded.includes('proguard-android-optimize.txt'));

  const withSigningOnce = androidPlugin.enableFullApkSigningSchemes(
    'android {\n  signingConfigs {\n    debug {}\n  }\n}\n',
  );
  assert.ok(withSigningOnce.includes('signingConfigs.configureEach'));
  assert.ok(withSigningOnce.includes("signingConfig.name == 'release'"));
  assert.ok(withSigningOnce.includes('signingConfig.enableV1Signing = true'));
  assert.ok(withSigningOnce.includes('signingConfig.enableV2Signing = true'));
  assert.ok(withSigningOnce.includes('signingConfig.enableV3Signing = true'));
  assert.equal(androidPlugin.enableFullApkSigningSchemes(withSigningOnce), withSigningOnce);

  const netXml = androidPlugin.buildNetworkSecurityConfigXml();
  assert.ok(netXml.includes('<base-config cleartextTrafficPermitted="true" />'));
  assert.ok(netXml.includes('<domain-config cleartextTrafficPermitted="false">'));
  assert.ok(netXml.includes('>tidehand.app<'));

  const iosPlugin = require(join(mobileRoot, 'plugins', 'with-notification-service.js'));
  const plist = iosPlugin.buildExtensionInfoPlist({
    targetName: 'TideHandNotificationService',
    groupIdentifier: 'group.com.fiftysea.tidehand.mobile',
  });
  assert.ok(plist.includes('com.apple.usernotifications.service'));
  assert.ok(plist.includes('group.com.fiftysea.tidehand.mobile'));
  assert.ok(plist.includes('$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile'));

  const extEntitlements = iosPlugin.buildExtensionEntitlements('group.com.fiftysea.tidehand.mobile');
  assert.ok(extEntitlements.includes('<key>keychain-access-groups</key>'));
  assert.ok(extEntitlements.includes('$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile'));

  const props = {
    targetName: 'TideHandNotificationService',
    bundleIdentifier: 'com.fiftysea.tidehand.mobile.notification-service',
    groupIdentifier: 'group.com.fiftysea.tidehand.mobile',
  };
  const once = iosPlugin.withEasExtensionSigning({ extra: {} }, props);
  const twice = iosPlugin.withEasExtensionSigning(once, props);
  assert.equal(twice.extra.eas.build.experimental.ios.appExtensions.length, 1);
  assert.equal(
    twice.extra.eas.build.experimental.ios.appExtensions[0].bundleIdentifier,
    'com.fiftysea.tidehand.mobile.notification-service',
  );
  assert.deepEqual(twice.extra.eas.build.experimental.ios.appExtensions[0].entitlements['keychain-access-groups'], [
    '$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile',
  ]);
});

test('M14 P2: pushRegistration mirrors pushSealSecret, sends apnsEnvironment, and cleans up atomically', async () => {
  const localMap = new Map<string, string>();
  const nativeMap = new Map<string, string>();
  const secrets = {
    getItemAsync: async (k: string) => localMap.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => {
      localMap.set(k, v);
    },
    deleteItemAsync: async (k: string) => {
      localMap.delete(k);
    },
  };
  const nativeSealSync = {
    setHostSecret: async (hostId: string, secretB64u: string) => {
      nativeMap.set(hostId, secretB64u);
    },
    deleteHostSecret: async (hostId: string) => {
      nativeMap.delete(hostId);
    },
  };

  const { secretB64u } = await ensureHostPushSealSecret(secrets, 'host-ios-1', nativeSealSync);
  assert.equal(nativeMap.get('host-ios-1'), secretB64u);

  const invoked: Array<{ method: string; params: Record<string, unknown> }> = [];
  const res = await registerHostSealedPush({
    hostId: 'host-ios-1',
    platform: 'ios',
    rpc: {
      invoke: async (method: string, params: Record<string, unknown>) => {
        invoked.push({ method, params });
        return { registered: true };
      },
    } as never,
    secrets,
    resolveNativeToken: async () => ({ ok: true, token: 'a1b2'.repeat(16), apnsEnvironment: 'development' }),
    nativeSealSync,
  });
  assert.equal(res.registered, true);
  assert.equal(invoked[0]?.method, 'remote.pushRegister');
  assert.equal(invoked[0]?.params.apnsEnvironment, 'development');

  await clearHostPushSealSecret(secrets, 'host-ios-1', nativeSealSync);
  assert.equal(nativeMap.has('host-ios-1'), false);
  assert.equal(localMap.size, 0);
});

test('M14 AC-M14-4: notificationRuntime routes deep links, allows L2 quick actions, and forces unlock for L1 high-risk approvals', () => {
  const tap = parseNotificationResponseAction({
    notification: {
      request: {
        identifier: 'n-1',
        content: {
          data: {
            hostId: 'host-1',
            deepLink: 'tidehand://host/host-1/attention/att-1',
          },
        },
      },
    },
  });
  assert.deepEqual(tap, {
    kind: 'open_deeplink',
    hostId: 'host-1',
    deepLink: 'tidehand://host/host-1/attention/att-1',
  });

  const l2Allow = parseNotificationResponseAction({
    actionIdentifier: ACTION_ALLOW_ONCE,
    notification: {
      request: {
        identifier: 'n-2',
        content: {
          data: {
            hostId: 'host-1',
            attentionId: 'att-2',
            requiresUnlock: false,
            deepLink: 'tidehand://host/host-1/attention/att-2',
          },
        },
      },
    },
  });
  assert.equal(l2Allow?.kind, 'quick_approval');
  if (l2Allow?.kind === 'quick_approval') {
    assert.equal(l2Allow.decision, 'allow');
    assert.equal(l2Allow.attentionId, 'att-2');
  }

  // High-risk L1 approval MUST downgrade `allow_once` to opening the app unlocked.
  const l1Allow = parseNotificationResponseAction({
    actionIdentifier: ACTION_ALLOW_ONCE,
    notification: {
      request: {
        identifier: 'n-3',
        content: {
          data: {
            hostId: 'host-1',
            attentionId: 'att-3',
            requiresUnlock: true,
            deepLink: 'tidehand://host/host-1/attention/att-3',
          },
        },
      },
    },
  });
  assert.deepEqual(l1Allow, {
    kind: 'open_deeplink',
    hostId: 'host-1',
    deepLink: 'tidehand://host/host-1/attention/att-3',
  });

  // Denying a high-risk approval remains safe.
  const l1Deny = parseNotificationResponseAction({
    actionIdentifier: ACTION_DENY,
    notification: {
      request: {
        identifier: 'n-4',
        content: {
          data: {
            hostId: 'host-1',
            attentionId: 'att-4',
            requiresUnlock: true,
          },
        },
      },
    },
  });
  assert.equal(l1Deny?.kind, 'quick_approval');
  if (l1Deny?.kind === 'quick_approval') {
    assert.equal(l1Deny.decision, 'deny');
  }
});
