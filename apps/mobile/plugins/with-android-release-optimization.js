const fs = require('node:fs');
const path = require('node:path');
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
} = require('expo/config-plugins');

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
      androidConfig.modResults.contents = enableDefaultProguardOptimizations(
        androidConfig.modResults.contents,
      );
    }
    return androidConfig;
  });

  config = withDangerousMod(config, [
    'android',
    (mod) => {
      const xmlDir = path.join(
        mod.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'network_security_config.xml'),
        buildNetworkSecurityConfigXml(),
      );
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
module.exports.buildNetworkSecurityConfigXml = buildNetworkSecurityConfigXml;
