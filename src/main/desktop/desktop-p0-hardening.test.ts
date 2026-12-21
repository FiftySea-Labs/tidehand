import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRelayServer } from '@tidehand/remote-relay';
import { encodeBase64Url } from '@tidehand/remote-protocol';
import { randomBytes } from 'node:crypto';
import type { Item, Store } from '../../shared/host';
import {
  createHostIdentityService,
  createRemoteGateway,
  createRemotePushService,
  createRemoteService,
  REMOTE_PUSH_TABLE,
} from '../remote';
import { openWorkspace } from '../storage/sqlite';
import { listMigrationBackups, restoreFromBackup, snapshotBeforeMigration } from '../storage/backup';
import { runBoundedShutdown } from './exit-watchdog';
import { createLoginItemService } from './login-item';
import {
  buildMainWindowCsp,
  canCheckRendererPermission,
  canRequestRendererPermission,
  isTrustedRendererUrl,
} from './security';
import { beginStartAttempts, START_FAILURE_LIMIT } from './start-attempts';
import { compareVersions, createUpdateService, type UpdateBackend } from './updater';
import { createWakeCoordinator } from './wake-coordinator';
import { createWindowBoundsStore, resolveWindowBounds } from './window-bounds';

const require = createRequire(import.meta.url);
const signing = require('../../../scripts/resolve-signing-identity.cjs') as {
  DEFAULT_MAC_ENTITLEMENTS_PATH: string;
  DEFAULT_MAC_INHERIT_ENTITLEMENTS_PATH: string;
  extractTeamIdFromIdentityName(name: string): string | undefined;
  resolveElectronBuilderMacSigning(input: {
    platform?: string;
    env?: Record<string, string | undefined>;
    identities?: Array<{ sha1: string; name: string }>;
    silent?: boolean;
  }): {
    identity: string | null | undefined;
    hardenedRuntime: boolean;
    teamId?: string;
  };
  resolveMacSigningConfig(input: {
    platform?: string;
    env?: Record<string, string | undefined>;
    identities?: Array<{ sha1: string; name: string }>;
    silent?: boolean;
  }): {
    identity: string;
    optionsForFile: () => { entitlements?: string; hardenedRuntime: boolean };
  };
  resolveMacNotarizeConfig(env?: Record<string, string | undefined>): Record<string, string> | undefined;
};
const builderConfig = require('../../../electron-builder.config.cjs') as {
  appId: string;
  electronUpdaterCompatibility: string;
  electronFuses: Record<string, boolean>;
  mac: {
    entitlementsInherit?: string;
    extendInfo: Record<string, unknown>;
    target: Array<{ target: string }>;
  };
  win: { target: Array<{ target: string }> };
  linux: { target: Array<{ target: string }> };
};

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(tables.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(tables.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = tables.get(scope) ?? new Map<string, Item>();
      rows.set(item.id, structuredClone(item));
      tables.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      map.set(key, value);
    },
    async remove(key: string) {
      map.delete(key);
    },
    map,
  };
}

// ── B1: Default relay wiring, persisted hostToken & embedded local relay ──

test('B1: default relay auto-registers hostToken, persists it across restarts, and embedded local relay wires cleanly', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const store = createMemoryStore();
  const secrets = createMemorySecrets();
  const identity = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  const service1 = createRemoteService({
    store,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
  });

  try {
    await service1.handlers['remote.setEnabled']({ enabled: true });
    // Wait briefly for relay WebSocket handshake to connect.
    const deadline = Date.now() + 3_000;
    while (service1.relayClient?.status !== 'online' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    equal(service1.relayClient?.status, 'online');
    const persistedKeys = [...secrets.map.keys()].filter((k) => k.startsWith('remote-relay-host-token-'));
    equal(persistedKeys.length, 1);

    await service1.close();

    // Restart a fresh RemoteService against the same store & secrets: must reuse persisted hostToken without 403.
    const service2 = createRemoteService({
      store,
      secrets,
      getIdentity: () => identity.ensure(),
      gateway,
      lanHost: '127.0.0.1',
      lanPort: 0,
      advertiseMdns: false,
      defaultRelayUrl: relay.httpUrl,
    });
    try {
      await service2.startIfEnabled();
      const deadline2 = Date.now() + 3_000;
      while (service2.relayClient?.status !== 'online' && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      equal(service2.relayClient?.status, 'online');

      // Start embedded local relay and verify state exposes it.
      const started = (await service2.handlers['remote.startLocalRelay']({})) as { running: boolean; httpUrl: string };
      equal(started.running, true);
      ok(started.httpUrl.startsWith('http://127.0.0.1:'));
      const stopped = (await service2.handlers['remote.stopLocalRelay']({})) as { running: boolean };
      equal(stopped.running, false);
    } finally {
      await service2.close();
    }
  } finally {
    gateway.close();
    await relay.close();
  }
});

// ── B2: M14 Sealed Push gateway capability & revoke cleanup ──

test('B2: gateway advertises push-seal-v1 only when pushService is wired and revokeDevice clears push registration', async () => {
  const store = createMemoryStore();
  const secrets = createMemorySecrets();
  const identity = createHostIdentityService(store, secrets);

  const gatewayWithoutPush = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'h1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });
  const repliesNoPush: Array<{ kind: string; capabilities?: string[] }> = [];
  await gatewayWithoutPush.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios' },
    {
      kind: 'session.hello',
      protocolVersion: 1,
      allowlistHash: '',
      capabilities: ['diff-v1', 'push-seal-v1'],
      appVersion: '0.1.0',
    },
    (msg) => repliesNoPush.push(msg as { kind: string; capabilities?: string[] }),
  );
  deepEqual(repliesNoPush[0]?.capabilities, ['diff-v1']);
  gatewayWithoutPush.close();

  const dispatched: unknown[] = [];
  const pushService = createRemotePushService({
    store,
    secrets,
    getHostIdentity: async () => ({ hostId: 'h1', hostName: 'Mac' }),
    deliverToGateway: async (payload) => {
      dispatched.push(payload);
    },
  });
  const gatewayWithPush = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    pushService,
    getHostIdentity: async () => ({ hostId: 'h1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });
  const repliesWithPush: Array<{ kind: string; capabilities?: string[] }> = [];
  await gatewayWithPush.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios' },
    {
      kind: 'session.hello',
      protocolVersion: 1,
      allowlistHash: '',
      capabilities: ['diff-v1', 'push-seal-v1'],
      appVersion: '0.1.0',
    },
    (msg) => repliesWithPush.push(msg as { kind: string; capabilities?: string[] }),
  );
  deepEqual(repliesWithPush[0]?.capabilities, ['diff-v1', 'push-seal-v1']);

  const regRes = await gatewayWithPush.dispatchInvoke(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios' },
    'remote.pushRegister',
    { platform: 'ios', pushToken: 'apns-tok-1', pushSealSecret: encodeBase64Url(randomBytes(32)) },
  );
  equal(regRes.ok, true);
  ok(store.get(REMOTE_PUSH_TABLE, 'dev-1'));

  const service = createRemoteService({
    store,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway: gatewayWithPush,
    pushService,
    advertiseMdns: false,
  });
  service.devices.admitDevice({
    deviceId: 'dev-1',
    name: 'iPhone',
    platform: 'ios',
    publicKey: 'pk-1',
  });
  await service.handlers['remote.revokeDevice']({ deviceId: 'dev-1' });
  equal(store.get(REMOTE_PUSH_TABLE, 'dev-1'), undefined);

  await service.close();
  pushService.close();
  gatewayWithPush.close();
});

// ── B3: Packaging, entitlements, TCC extendInfo, makers, and notarization ──

test('B3: electron-builder config and signing helpers wire immutable appId, entitlements, TCC usage descriptions, targets, fuses, and optional notarization', () => {
  ok(existsSync(signing.DEFAULT_MAC_ENTITLEMENTS_PATH));
  const devIdConfig = signing.resolveMacSigningConfig({
    platform: 'darwin',
    env: {},
    identities: [
      { sha1: '2222222222222222222222222222222222222222', name: 'Developer ID Application: TideHand (TEAM123456)' },
    ],
    silent: true,
  });
  equal(devIdConfig.optionsForFile().hardenedRuntime, true);
  equal(devIdConfig.optionsForFile().entitlements, signing.DEFAULT_MAC_ENTITLEMENTS_PATH);

  equal(signing.resolveMacNotarizeConfig({}), undefined);
  deepEqual(
    signing.resolveMacNotarizeConfig({
      APPLE_API_KEY: '/tmp/AuthKey.p8',
      APPLE_API_KEY_ID: 'KEY123',
      APPLE_API_ISSUER: 'ISSUER456',
    }),
    { appleApiKey: '/tmp/AuthKey.p8', appleApiKeyId: 'KEY123', appleApiIssuer: 'ISSUER456' },
  );

  equal(builderConfig.appId, 'com.fiftysea.tidehand.desktop');
  equal(builderConfig.mac.entitlementsInherit, 'build/entitlements.mac.inherit.plist');
  ok(existsSync(signing.DEFAULT_MAC_INHERIT_ENTITLEMENTS_PATH));

  // Verify CI CSC_LINK signing does not get disabled by `identity: null`.
  const ciSigning = signing.resolveElectronBuilderMacSigning({
    platform: 'darwin',
    env: { CSC_LINK: 'base64-p12-payload', APPLE_TEAM_ID: 'TEAM123456' },
    identities: [],
    silent: true,
  });
  equal(ciSigning.identity, undefined);
  equal(ciSigning.hardenedRuntime, true);
  equal(ciSigning.teamId, 'TEAM123456');
  equal(signing.extractTeamIdFromIdentityName('Developer ID Application: FiftySea (TEAM123456)'), 'TEAM123456');

  equal(builderConfig.electronUpdaterCompatibility, '>=2.16');
  equal(builderConfig.electronFuses.runAsNode, false);
  equal(builderConfig.electronFuses.onlyLoadAppFromAsar, true);
  ok(typeof builderConfig.mac.extendInfo.NSMicrophoneUsageDescription === 'string');
  ok(typeof builderConfig.mac.extendInfo.NSScreenCaptureUsageDescription === 'string');
  ok(typeof builderConfig.mac.extendInfo.NSLocalNetworkUsageDescription === 'string');
  deepEqual(builderConfig.mac.extendInfo.NSBonjourServices, ['_tidehand._tcp']);
  ok(builderConfig.mac.target.some((t) => t.target === 'zip'));
  ok(builderConfig.mac.target.some((t) => t.target === 'dmg'));
  ok(builderConfig.win.target.some((t) => t.target === 'nsis'));
  ok(builderConfig.linux.target.some((t) => t.target === 'AppImage'));
});

// ── B4: Main-process permission default-deny and HTTP CSP ──

test('B4: renderer permission gate enforces default-deny and CSP locks down main window', () => {
  const devCtx = { devServerUrl: 'http://localhost:5173', rendererFile: '/app/dist/index.html' };
  equal(isTrustedRendererUrl('http://localhost:5173/', devCtx), true);
  equal(isTrustedRendererUrl('http://localhost:51730/', devCtx), false);
  equal(isTrustedRendererUrl('https://evil.example/', devCtx), false);

  // Audio and clipboard allowed on trusted mainFrame; video, geolocation, subframes denied.
  equal(canCheckRendererPermission('media', 'http://localhost:5173', { mediaType: 'audio' }, devCtx), true);
  equal(canCheckRendererPermission('media', 'http://localhost:5173', { mediaType: 'video' }, devCtx), false);
  equal(canCheckRendererPermission('clipboard-sanitized-write', 'http://localhost:5173', {}, devCtx), true);
  equal(canCheckRendererPermission('notifications', 'http://localhost:5173', {}, devCtx), false);

  equal(
    canRequestRendererPermission(
      'media',
      { requestingUrl: 'http://localhost:5173/index.html', isMainFrame: true, mediaTypes: ['audio'] },
      devCtx,
    ),
    true,
  );
  equal(
    canRequestRendererPermission(
      'media',
      { requestingUrl: 'http://localhost:5173/index.html', isMainFrame: true, mediaTypes: ['audio', 'video'] },
      devCtx,
    ),
    false,
  );
  equal(
    canRequestRendererPermission(
      'media',
      { requestingUrl: 'http://localhost:5173/index.html', isMainFrame: false, mediaTypes: ['audio'] },
      devCtx,
    ),
    false,
  );
  equal(
    canRequestRendererPermission(
      'clipboard-sanitized-write',
      { requestingUrl: 'https://evil.example', isMainFrame: true },
      devCtx,
    ),
    false,
  );

  const prodCsp = buildMainWindowCsp({ isDev: false, devServerOrigin: null });
  ok(prodCsp.includes("script-src 'self'"));
  ok(!prodCsp.includes("script-src 'self' 'unsafe-inline'"));
  ok(prodCsp.includes("frame-ancestors 'none'"));
  ok(prodCsp.includes("img-src 'self' data: blob: https: tidehand-preview:"));
  ok(!prodCsp.includes('img-src http:'));
  ok(prodCsp.includes('frame-src tidehand-mcp-app: tidehand-artifact: tidehand-preview: tidehand-viewer:'));
  ok(!prodCsp.includes('frame-src data:'));

  // Verify packaged index.html <meta http-equiv="Content-Security-Policy"> stays aligned with prod CSP
  const indexHtml = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
  const metaMatch = indexHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  ok(metaMatch?.[1], 'index.html must declare a Content-Security-Policy meta tag');
  const metaCsp = metaMatch[1];
  for (const requiredDirective of [
    "worker-src 'self' blob:",
    "media-src 'self' blob: tidehand-preview:",
    "connect-src 'self' blob: tidehand-preview:",
    "img-src 'self' data: blob: https: tidehand-preview:",
    'frame-src tidehand-mcp-app: tidehand-artifact: tidehand-preview: tidehand-viewer:',
  ]) {
    ok(metaCsp.includes(requiredDirective), `index.html CSP must include "${requiredDirective}"`);
  }
});

// ── B5: Exit watchdog, start-attempts crash loop, and backup restore ──

test('B5: bounded shutdown enforces timeout, start attempts detects crash loops, and backup restore preserves current state', async () => {
  const fast = await runBoundedShutdown(async () => {}, 500);
  equal(fast.timedOut, false);

  let timedOutCallback = false;
  const hung = await runBoundedShutdown(
    () => new Promise<void>(() => {}),
    40,
    () => {
      timedOutCallback = true;
    },
  );
  equal(hung.timedOut, true);
  equal(timedOutCallback, true);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-b5-'));
  try {
    for (let i = 0; i < START_FAILURE_LIMIT; i++) {
      const attempt = beginStartAttempts({ userDataDir: dir, appVersion: '0.1.0' });
      attempt.markFailed('error', 'STORAGE_CORRUPT');
    }
    const looped = beginStartAttempts({ userDataDir: dir, appVersion: '0.1.0' });
    equal(looped.loopDetected, true);
    equal(looped.summary().lastErrorCode, 'STORAGE_CORRUPT');
    looped.markFinished();
    const clean = beginStartAttempts({ userDataDir: dir, appVersion: '0.1.0' });
    equal(clean.loopDetected, false);
    clean.markFinished();

    // Test migration backup listing & safe restoration.
    const wsRoot = join(dir, 'workspace');
    const ws = openWorkspace(wsRoot);
    ws.put('bots', { id: 'bot-1', name: 'Original Bot' });
    const artId = '11111111-1111-4111-8111-111111111111';
    mkdirSync(join(wsRoot, 'artifacts'), { recursive: true });
    writeFileSync(join(wsRoot, 'artifacts', artId), 'v1-artifact');
    ws.put('artifacts', { id: artId, name: 'note.txt' });
    snapshotBeforeMigration(ws.db!, wsRoot, 2);
    ws.put('bots', { id: 'bot-1', name: 'Modified Bot' });
    writeFileSync(join(wsRoot, 'artifacts', artId), 'v2-artifact');
    ws.close();

    const backups = listMigrationBackups(wsRoot);
    equal(backups.length, 1);
    equal(backups[0]!.version, 2);
    equal(backups[0]!.artifactCount, 1);

    throws(() => restoreFromBackup(wsRoot, '../escape'), /INVALID_BACKUP_ID/);
    const restored = restoreFromBackup(wsRoot, backups[0]!.id);
    equal(restored.restoredId, backups[0]!.id);
    equal(restored.restoredArtifacts, 1);
    ok(restored.previousArchiveDir && existsSync(join(restored.previousArchiveDir, 'workspace.sqlite')));
    equal(readFileSync(join(wsRoot, 'artifacts', artId), 'utf8'), 'v1-artifact');

    const reopened = openWorkspace(wsRoot);
    equal(reopened.get<{ id: string; name: string }>('bots', 'bot-1')?.name, 'Original Bot');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── B6: Auto-updater state machine and active-run install guard ──

test('B6: update service checks releases, persists channel preferences, and blocks restart while runs are active', async () => {
  equal(compareVersions('v0.2.0', '0.1.9') > 0, true);
  equal(compareVersions('0.2.0', '0.2.0-beta.1') > 0, true);
  equal(compareVersions('0.1.0', '0.1.0'), 0);

  const store = createMemoryStore();
  const activeRuns = 2;
  let installed = false;
  const backend: UpdateBackend = {
    nativeInstallSupported: true,
    async check() {
      return {
        available: true,
        downloaded: true,
        release: { version: '0.2.0', releaseUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.2.0' },
      };
    },
    quitAndInstall() {
      installed = true;
    },
  };

  const updater = createUpdateService({
    store,
    currentVersion: '0.1.0',
    isPackaged: true,
    getActiveRunCount: () => activeRuns,
    openExternalUrl: async () => {},
    backend,
  });

  await updater.handlers['updates.setPreferences']({ autoCheck: false, channel: 'beta' });
  const checked = await updater.checkForUpdates();
  equal(checked.status, 'downloaded');
  equal(checked.preferences.channel, 'beta');
  equal(checked.preferences.autoCheck, false);

  // Blocked while active runs exist.
  const blocked = await updater.installAndRestart({});
  equal(blocked.started, false);
  equal(blocked.blocked, true);
  equal(blocked.activeRunCount, 2);
  equal(installed, false);

  // Explicit force overrides guard.
  const forced = await updater.installAndRestart({ force: true });
  equal(forced.started, true);
  equal(installed, true);
});

// ── B7: Window bounds clamping, wake network readiness, and login item ──

test('B7: window bounds clamp disconnected displays, wake coordinator waits for stable network, and login item handles Linux/dev', async () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 };
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };

  // Valid position on attached secondary display is preserved.
  const onSecond = resolveWindowBounds(
    { x: 1600, y: 100, width: 1200, height: 800, isMaximized: false },
    [primary, secondary],
    primary,
    { width: 1440, height: 900 },
    { width: 360, height: 540 },
  );
  deepEqual(onSecond, { x: 1600, y: 100, width: 1200, height: 800, isMaximized: false });

  // Disconnected secondary display re-centers clamped inside primary display.
  const clamped = resolveWindowBounds(
    { x: 2000, y: 100, width: 1600, height: 1000, isMaximized: true },
    [primary],
    primary,
    { width: 1440, height: 900 },
    { width: 360, height: 540 },
  );
  equal(clamped.x, 0);
  equal(clamped.y, 0);
  equal(clamped.width, 1440);
  equal(clamped.height, 900);
  equal(clamped.isMaximized, true);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-b7-'));
  try {
    const boundsFile = join(dir, 'window-bounds-v1.json');
    const store = createWindowBoundsStore(boundsFile, 10);
    store.flush({ x: 80, y: 60, width: 1280, height: 820, isMaximized: false });
    const reloaded = createWindowBoundsStore(boundsFile, 10);
    deepEqual(reloaded.get(), { x: 80, y: 60, width: 1280, height: 820, isMaximized: false });

    // WakeCoordinator waits for 2 consecutive online reads before resuming.
    const readings = [false, true, false, true, true];
    let idx = 0;
    let pauses = 0;
    let resumes = 0;
    const wake = createWakeCoordinator({
      onPause: () => {
        pauses++;
      },
      onResume: () => {
        resumes++;
      },
      isOnline: () => readings[Math.min(idx++, readings.length - 1)]!,
      pollMs: 10,
      requiredOnlineReads: 2,
      maxWaitMs: 500,
    });
    wake.suspend();
    equal(pauses, 1);
    wake.resume();
    await new Promise((r) => setTimeout(r, 120));
    equal(resumes, 1);
    wake.dispose();

    // Login item: unpackaged dev reports unsupported; Linux packaged writes/removes .desktop file.
    const devLogin = createLoginItemService({ isPackaged: false, platform: 'darwin' });
    deepEqual(devLogin.getState(), { supported: false, enabled: false });

    const linuxLogin = createLoginItemService({
      isPackaged: true,
      platform: 'linux',
      appName: 'TideHand',
      executablePath: '/opt/tidehand/tidehand',
      xdgConfigHome: dir,
    });
    deepEqual(linuxLogin.getState(), { supported: true, enabled: false });
    deepEqual(linuxLogin.setEnabled(true), { supported: true, enabled: true });
    ok(existsSync(join(dir, 'autostart', 'tidehand.desktop')));
    deepEqual(linuxLogin.setEnabled(false), { supported: true, enabled: false });
    equal(existsSync(join(dir, 'autostart', 'tidehand.desktop')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
