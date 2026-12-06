const { join } = require('node:path');
const pkg = require('./package.json');
const { resolveDesktopPublishConfig } = require('./scripts/release-channel.cjs');
const {
  resolveElectronBuilderMacSigning,
  resolveMacNotarizeConfig,
} = require('./scripts/resolve-signing-identity.cjs');

const macSigning = resolveElectronBuilderMacSigning({ silent: true });
const macNotarize = resolveMacNotarizeConfig();
const publishConfig = resolveDesktopPublishConfig(pkg.version, {
  owner: 'FiftySea-Labs',
  repo: 'tidehand',
});

/**
 * Production electron-builder configuration for TideHand desktop.
 *
 * Immutable identity guard: `appId`, `publish`, `artifactName`, and
 * `electronUpdaterCompatibility` must remain stable across releases so auto-updates
 * and OS Keychain (`safeStorage`) credentials survive upgrades intact.
 */
module.exports = {
  appId: 'com.fiftysea.tidehand.desktop',
  productName: 'TideHand',
  protocols: [
    {
      name: 'TideHand',
      schemes: ['tidehand'],
    },
  ],
  asar: true,
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  electronUpdaterCompatibility: '>=2.16',
  directories: {
    output: 'dist',
    buildResources: 'build',
  },
  publish: publishConfig,
  electronFuses: {
    resetAdHocDarwinSignature: true,
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  files: ['out/**/*', 'package.json', 'LICENSE', 'NOTICE', '!**/*.map'],
  extraResources: [
    { from: 'LICENSE', to: 'LICENSE' },
    { from: 'NOTICE', to: 'NOTICE' },
    { from: 'node_modules/tar/LICENSE.md', to: 'LICENSE.md' },
    { from: 'build/icons/tray', to: 'tray' },
    { from: 'build/icons/app-icons', to: 'app-icons' },
    { from: 'public/tidehand.png', to: 'tidehand.png' },
    { from: 'resources/system-skills', to: 'system-skills' },
  ],
  mac: {
    category: 'public.app-category.productivity',
    minimumSystemVersion: '13.0',
    icon: 'build/icons/icon.icns',
    hardenedRuntime: macSigning.hardenedRuntime,
    gatekeeperAssess: false,
    ...(macSigning.identity !== undefined ? { identity: macSigning.identity } : {}),
    notarize: Boolean(macNotarize),
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.inherit.plist',
    extendInfo: {
      ...(macSigning.teamId ? { ElectronTeamID: macSigning.teamId } : {}),
      NSMicrophoneUsageDescription: 'TideHand uses the microphone for local and cloud voice dictation.',
      NSScreenCaptureUsageDescription:
        'TideHand uses screen recording when you explicitly enable macOS computer use tools.',
      NSAppleEventsUsageDescription:
        'TideHand uses macOS automation to interact with local apps you explicitly authorize.',
      NSLocalNetworkUsageDescription:
        'TideHand uses the local network to connect your paired mobile device over encrypted LAN transport.',
      NSBonjourServices: ['_tidehand._tcp'],
    },
    target: [{ target: 'zip' }, { target: 'dmg' }],
  },
  dmg: {
    format: 'ULFO',
    sign: macSigning.hardenedRuntime,
    title: '${productName} ${version}',
    background: 'build/dmg-background.png',
    iconSize: 108,
    window: {
      width: 580,
      height: 360,
    },
    contents: [
      { x: 160, y: 175 },
      { x: 420, y: 175, type: 'link', path: '/Applications' },
    ],
  },
  win: {
    icon: 'build/icons/icon.ico',
    target: [{ target: 'nsis', arch: ['x64'] }],
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
  },
  linux: {
    category: 'Utility',
    icon: join(__dirname, 'build', 'icons', 'icon.png'),
    target: [{ target: 'AppImage' }],
  },
};
