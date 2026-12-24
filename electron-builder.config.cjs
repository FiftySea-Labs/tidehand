const { existsSync } = require('node:fs');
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
  asarUnpack: [
    'node_modules/@lydell/node-pty*/**/*',
    'node_modules/@betteroffice/xlsx/**/*',
    '!node_modules/@betteroffice/xlsx/dist/generated/xlsx_wasm_bg.wasm',
  ],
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
  files: [
    'out/**/*',
    '!out/native/**',
    'package.json',
    'LICENSE',
    'NOTICE',
    '!**/*.map',
    '!node_modules/@betteroffice/xlsx/dist/generated/xlsx_wasm_bg.wasm',
  ],
  extraResources: [
    { from: 'LICENSE', to: 'LICENSE' },
    { from: 'NOTICE', to: 'NOTICE' },
    { from: 'node_modules/tar/LICENSE.md', to: 'LICENSE.md' },
    { from: 'build/icons/tray', to: 'tray' },
    { from: 'build/icons/app-icons', to: 'app-icons' },
    { from: 'public/tidehand.png', to: 'tidehand.png' },
    { from: 'resources/system-skills', to: 'system-skills' },
    { from: 'resources/cli/tidehand-mcp.mjs', to: 'cli/tidehand-mcp.mjs' },
  ],
  afterPack: './scripts/stage-mac-permission-locales.cjs',
  mac: {
    category: 'public.app-category.productivity',
    minimumSystemVersion: '13.0',
    icon: 'build/icons/icon.icns',
    extraResources: [
      ...(existsSync(join(__dirname, 'out/native/macos-permissions.node'))
        ? [{ from: 'out/native/macos-permissions.node', to: 'native/macos-permissions.node' }]
        : []),
    ],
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
      NSCalendarsFullAccessUsageDescription:
        'TideHand reads and creates calendar events when you ask a BOT or Flow to manage your schedule.',
      NSCalendarsWriteOnlyAccessUsageDescription:
        'TideHand adds events to your calendar when you ask a BOT or Flow to schedule them.',
      NSCalendarsUsageDescription:
        'TideHand accesses your calendars when you ask a BOT or Flow to manage your schedule.',
      NSRemindersFullAccessUsageDescription:
        'TideHand reads and creates reminders when you ask a BOT or Flow to track tasks.',
      NSRemindersUsageDescription: 'TideHand accesses your reminders when you ask a BOT or Flow to track tasks.',
      NSContactsUsageDescription:
        'TideHand accesses Contacts only when you ask a BOT or Flow to look up or update contact details.',
      NSDesktopFolderUsageDescription:
        'TideHand accesses files on your Desktop when you authorize a workspace or ask a BOT to work with them.',
      NSDocumentsFolderUsageDescription:
        'TideHand accesses files in your Documents folder when you authorize a workspace or ask a BOT to work with them.',
      NSDownloadsFolderUsageDescription:
        'TideHand accesses files in your Downloads folder when you authorize a workspace or ask a BOT to work with them.',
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
