const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withAppBuildGradle, withDangerousMod } = require('expo/config-plugins');

const FULL_APK_SIGNING_MARKER = '// TideHand: enable v1 + v2 + v3 APK signing schemes for release builds';

/**
 * Enables R8 optimizing ProGuard defaults across all Android release builds.
 */
function enableDefaultProguardOptimizations(source) {
  const defaultFile = /getDefaultProguardFile\(\s*(['"])proguard-android(?:-optimize)?\.txt\1\s*\)/g;
  if (!defaultFile.test(source)) {
    return source;
  }
  return source.replace(
    defaultFile,
    (_match, quote) => `getDefaultProguardFile(${quote}proguard-android-optimize.txt${quote})`,
  );
}

/**
 * Configures the Android `release` signingConfig to emit APK Signature Schemes
 * v1 (JAR), v2, and v3 for maximum compatibility with OEM package installers.
 *
 * Uses `signingConfigs.configureEach` in a trailing `android` block so EAS
 * local credential injection (`[PREPARE_CREDENTIALS]`) can safely inject
 * `signingConfigs.release` into the standard template without collisions.
 */
function enableFullApkSigningSchemes(source) {
  if (source.includes(FULL_APK_SIGNING_MARKER)) {
    return source;
  }
  const block = [
    '',
    FULL_APK_SIGNING_MARKER,
    'android {',
    '    signingConfigs.configureEach { signingConfig ->',
    "        if (signingConfig.name == 'release') {",
    '            signingConfig.enableV1Signing = true',
    '            signingConfig.enableV2Signing = true',
    '            signingConfig.enableV3Signing = true',
    '        }',
    '    }',
    '}',
    '',
  ].join('\n');
  return `${source.trimEnd()}\n${block}`;
}

/**
 * Generates an Android Network Security Config that:
 * - Allows cleartext direct LAN WebSocket handshakes (`ws://192.168.x.x`, `ws://10.x.x.x`,
 *   `ws://172.16-31.x.x`) because Android `<domain-config>` does not support CIDR ranges;
 *   all LAN payloads are encrypted end-to-end by TideHand's Ed25519 + X25519 + AES-256-GCM
 *   session layer (M02 / M05) while public relay URLs are enforced HTTPS/WSS in `validateRelayBaseUrl`.
 * - Strictly forbids cleartext traffic to all `tidehand.app` cloud/relay/OTA/push domains.
 */
function buildNetworkSecurityConfigXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true" />
  <domain-config cleartextTrafficPermitted="false">
    <domain includeSubdomains="true">tidehand.app</domain>
  </domain-config>
</network-security-config>
`;
}

function withAndroidReleaseOptimization(config) {
  config = withAppBuildGradle(config, (androidConfig) => {
    if (androidConfig.modResults.language === 'groovy') {
      androidConfig.modResults.contents = enableDefaultProguardOptimizations(androidConfig.modResults.contents);
      androidConfig.modResults.contents = enableFullApkSigningSchemes(androidConfig.modResults.contents);
    }
    return androidConfig;
  });

  config = withDangerousMod(config, [
    'android',
    (mod) => {
      const xmlDir = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, 'network_security_config.xml'), buildNetworkSecurityConfigXml());
      return mod;
    },
  ]);

  config = withAndroidManifest(config, (mod) => {
    const app = mod.modResults.manifest?.application?.[0];
    if (app?.$) {
      app.$['android:networkSecurityConfig'] = '@xml/network_security_config';
    }
    return mod;
  });

  return config;
}

module.exports = withAndroidReleaseOptimization;
module.exports.enableDefaultProguardOptimizations = enableDefaultProguardOptimizations;
module.exports.enableFullApkSigningSchemes = enableFullApkSigningSchemes;
module.exports.buildNetworkSecurityConfigXml = buildNetworkSecurityConfigXml;
