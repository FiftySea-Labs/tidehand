import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ConnectionRecoveryController,
  evaluateHandshakeCompatibility,
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
} from '@tidehand/remote-protocol';
import type { Item, Store } from '../../shared/host';
import {
  aggregateReleaseNotesSince,
  compareSemver,
  DEFAULT_DESKTOP_UPDATE_MIRROR_URL,
  evaluatePolicyMinimumVersion,
  parseReleasesNotesDocument,
  parseUpdatePolicyDocument,
  resolveDesktopUpdateMirrorUrl,
  resolveUpdatePolicyBaseUrl,
  validateCustomUpdateFeedUrl,
} from '../../shared/update-policy';
import { createRemoteGateway } from '../remote';
import {
  classifyDesktopUpdateError,
  createElectronUpdaterBackend,
  createMonotonicProgressNormalizer,
  createReadonlyReleaseBackend,
  isDesktopReleaseTagForChannel,
  supportsNativeDesktopUpdater,
} from './electron-updater-adapter';
import {
  isShipItInstallInProgress,
  reconcilePreviousUpdateInstall,
  writeUpdateHandover,
  writeUpdateInstallRecord,
} from './update-install-guard';
import {
  AUTO_UPDATE_IDLE_THRESHOLD_SECONDS,
  evaluateUpdateReadiness,
  getIdleAutoInstallBlockReason,
} from './update-readiness';
import { createUpdateService, type UpdateBackend } from './updater';
import { createQuitUpdateHandoverGuard } from './quit-update-handover';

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

test('AC-UPD-3 & AC-UPD-6: custom HTTPS URL validator & fail-open policy.json four anti-lockout invariants', () => {
  equal(compareSemver('1.0.0', '1.0.0-beta.2') > 0, true);
  equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2') > 0, true);

  deepEqual(validateCustomUpdateFeedUrl('https://updates.example.com/desktop/'), {
    ok: true,
    url: 'https://updates.example.com/desktop',
  });
  equal(validateCustomUpdateFeedUrl('http://updates.example.com/desktop').ok, false);
  equal(validateCustomUpdateFeedUrl('https://user:pass@updates.example.com/desktop').ok, false);
  equal(validateCustomUpdateFeedUrl('https://updates.example.com/desktop?token=1').ok, false);
  equal(validateCustomUpdateFeedUrl('http://127.0.0.1:8080/feed', { allowLoopbackHttp: true }).ok, true);

  const doc = parseUpdatePolicyDocument({
    schemaVersion: 1,
    updatedAt: '2026-11-28T12:00:00Z',
    surfaces: {
      desktop: {
        latestVersion: '0.3.0',
        minimumVersion: '0.2.0',
        releaseUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/latest',
      },
    },
  });
  ok(doc);
  const blocked = evaluatePolicyMinimumVersion('0.1.0', doc.surfaces.desktop);
  equal(blocked.required, true);
  equal(blocked.minimumVersion, '0.2.0');

  // Guard: minimumVersion > latestVersion must NEVER lock out users.
  equal(
    evaluatePolicyMinimumVersion('0.1.0', {
      latestVersion: '0.2.0',
      minimumVersion: '0.3.0',
      releaseUrl: 'https://example.com/releases',
    }).required,
    false,
  );

  // Guard: missing install URL must NEVER render a dead-end blocking screen.
  equal(
    evaluatePolicyMinimumVersion('0.1.0', {
      latestVersion: '0.3.0',
      minimumVersion: '0.2.0',
    }).required,
    false,
  );
});

test('AC-UPD-2: ShipIt handover guard detects active swap and reconciles failed restarts without looping', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-upd-guard-'));
  const shipItDir = join(dir, 'shipit');
  mkdirSync(shipItDir, { recursive: true });
  try {
    const startMs = Date.now() - 5_000;
    writeUpdateHandover(dir, '0.1.0', '0.2.0', startMs);
    writeFileSync(
      join(shipItDir, 'ShipIt_stderr.log'),
      '2026-11-28 Detected this as an install request\nCopying bundle...\n',
    );
    equal(
      isShipItInstallInProgress({
        userDataDir: dir,
        currentVersion: '0.1.0',
        shipItDir,
        platform: 'darwin',
        checkLaunchdJob: () => true,
      }),
      true,
    );

    // Once ShipIt logs launching app, handover is no longer blocking.
    writeFileSync(
      join(shipItDir, 'ShipIt_stderr.log'),
      '2026-11-28 Detected this as an install request\nand launching: /Applications/TideHand.app\n',
    );
    equal(
      isShipItInstallInProgress({
        userDataDir: dir,
        currentVersion: '0.1.0',
        shipItDir,
        platform: 'darwin',
        checkLaunchdJob: () => true,
      }),
      false,
    );

    // Failed restart #1 -> not yet suppressed; failed restart #2 -> autoInstallSuppressed = true.
    writeUpdateInstallRecord(dir, '0.1.0', '0.2.0');
    const first = reconcilePreviousUpdateInstall(dir, '0.1.0');
    equal(first.failedVersion, '0.2.0');
    equal(first.failureCount, 1);
    equal(first.autoInstallSuppressed, false);

    writeUpdateInstallRecord(dir, '0.1.0', '0.2.0');
    const second = reconcilePreviousUpdateInstall(dir, '0.1.0');
    equal(second.failureCount, 2);
    equal(second.autoInstallSuppressed, true);

    // Once version actually advances to 0.2.0, failure markers are cleared.
    writeUpdateInstallRecord(dir, '0.1.0', '0.2.0');
    const succeeded = reconcilePreviousUpdateInstall(dir, '0.2.0');
    equal(succeeded.failedVersion, null);
    equal(succeeded.autoInstallSuppressed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-UPD-2: readiness guard & unattended idle auto-install policy enforce all safety boundaries', () => {
  const blocked = evaluateUpdateReadiness({
    activeRunCount: 1,
    activeFileTransferCount: 1,
    activeRuntimeDownloadCount: 0,
    remoteInteractiveActive: true,
    updaterBusy: false,
    isMacApplicationsFolderOk: false,
    unattended: true,
  });
  equal(blocked.safeToRestart, false);
  deepEqual(blocked.reasons, [
    'move_to_applications_required',
    'active_runs',
    'active_file_transfers',
    'remote_interactive_session',
  ]);

  const cleanReadiness = evaluateUpdateReadiness({
    activeRunCount: 0,
    activeFileTransferCount: 0,
    activeRuntimeDownloadCount: 0,
    remoteInteractiveActive: false,
    updaterBusy: false,
    isMacApplicationsFolderOk: true,
    unattended: true,
  });
  const now = 1_000_000;
  // Locked screen past idle threshold and quiet/resume cooldowns -> allowed (null).
  equal(
    getIdleAutoInstallBlockReason({
      enabled: true,
      status: 'downloaded',
      isInstalling: false,
      suppressedByFailure: false,
      readiness: cleanReadiness,
      idleState: 'locked',
      idleTimeSeconds: AUTO_UPDATE_IDLE_THRESHOLD_SECONDS,
      nowMs: now,
      lastBusyAtMs: now - 120_000,
      lastResumeAtMs: now - 120_000,
    }),
    null,
  );
  // Unknown idle state fails closed.
  equal(
    getIdleAutoInstallBlockReason({
      enabled: true,
      status: 'downloaded',
      isInstalling: false,
      suppressedByFailure: false,
      readiness: cleanReadiness,
      idleState: 'unknown',
      idleTimeSeconds: AUTO_UPDATE_IDLE_THRESHOLD_SECONDS + 100,
      nowMs: now,
      lastBusyAtMs: null,
      lastResumeAtMs: null,
    }),
    'screen_state_unknown',
  );
  // Recent wake cooldown blocks unattended restart.
  equal(
    getIdleAutoInstallBlockReason({
      enabled: true,
      status: 'downloaded',
      isInstalling: false,
      suppressedByFailure: false,
      readiness: cleanReadiness,
      idleState: 'idle',
      idleTimeSeconds: AUTO_UPDATE_IDLE_THRESHOLD_SECONDS + 100,
      nowMs: now,
      lastBusyAtMs: null,
      lastResumeAtMs: now - 10_000,
    }),
    'recent_resume',
  );
});

test('AC-UPD-1 & AC-UPD-3: electron-updater adapter pins explicit controls, monotonic progress, and source isolation', async () => {
  equal(supportsNativeDesktopUpdater('darwin', {}, '/Applications/TideHand.app'), true);
  equal(supportsNativeDesktopUpdater('linux', {}, '/usr/bin/tidehand'), false);
  equal(supportsNativeDesktopUpdater('linux', { APPIMAGE: '/home/u/TideHand.AppImage' }, '/tmp/.mount/tidehand'), true);
  equal(supportsNativeDesktopUpdater('linux', { APPIMAGE: '/a' }, '/nix/store/abc-tidehand'), false);

  const norm = createMonotonicProgressNormalizer();
  equal(norm.normalize(12.4), 12.4);
  equal(norm.normalize(4.0), 12.4);
  equal(norm.normalize(120), 100);

  const feeds: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let quitCalled = false;
  const fakeUpdater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: false,
    allowDowngrade: true,
    channel: null as string | null,
    setFeedURL(opts: Record<string, unknown>) {
      feeds.push(opts);
    },
    async checkForUpdates() {
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.2.0', releaseDate: '2026-11-28T00:00:00Z', releaseNotes: 'Notes' },
        cancellationToken: {
          cancelled: false,
          cancel() {
            this.cancelled = true;
          },
        },
      };
    },
    async downloadUpdate() {
      for (const fn of listeners.get('download-progress') ?? []) {
        fn({ percent: 45.2, transferred: 45, total: 100, bytesPerSecond: 10 });
        fn({ percent: 20.0, transferred: 20, total: 100, bytesPerSecond: 10 });
      }
    },
    quitAndInstall() {
      quitCalled = true;
    },
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
  };

  const backend = await createElectronUpdaterBackend({
    platform: 'darwin',
    loadUpdater: async () => fakeUpdater,
  });
  ok(backend);
  equal(fakeUpdater.autoDownload, false);
  equal(fakeUpdater.autoInstallOnAppQuit, false);
  equal(fakeUpdater.allowDowngrade, false);

  // Disabled mode makes zero feed calls.
  const disabledRes = await backend.check(
    { sourceMode: 'disabled', channel: 'stable', githubRepo: 'FiftySea-Labs/tidehand' },
    '0.1.0',
  );
  equal(disabledRes.available, false);
  equal(feeds.length, 0);

  // Custom HTTPS mode uses generic provider without touching GitHub.
  const customRes = await backend.check(
    {
      sourceMode: 'custom',
      customFeedUrl: 'https://mirror.example.com/tidehand',
      channel: 'beta',
      githubRepo: 'FiftySea-Labs/tidehand',
    },
    '0.1.0',
  );
  equal(customRes.available, true);
  equal(customRes.release?.version, '0.2.0');
  equal(feeds[0]?.provider, 'generic');
  equal(feeds[0]?.url, 'https://mirror.example.com/tidehand');

  const seenPercents: number[] = [];
  await backend.download!(
    {
      sourceMode: 'custom',
      customFeedUrl: 'https://mirror.example.com/tidehand',
      channel: 'beta',
      githubRepo: 'FiftySea-Labs/tidehand',
    },
    (p) => seenPercents.push(p.percent),
  );
  deepEqual(seenPercents, [45.2, 45.2, 100]);

  backend.quitAndInstall();
  equal(quitCalled, true);
});

test('AC-UPD-1/2/3: UpdateService handles superseding fallback, two-phase beforeInstall handover, and disabled zero-network', async () => {
  const store = createMemoryStore();
  let checkCount = 0;
  let nextCheckVersion = '0.2.0';
  let failDownload = false;
  const order: string[] = [];

  const backend: UpdateBackend = {
    nativeInstallSupported: true,
    async check(cfg) {
      checkCount++;
      if (cfg.sourceMode === 'disabled') throw new Error('MUST_NOT_CALL_WHEN_DISABLED');
      return {
        available: true,
        downloaded: false,
        release: { version: nextCheckVersion, releaseUrl: `https://example.com/${nextCheckVersion}` },
      };
    },
    async download() {
      if (failDownload) throw new Error('NETWORK_DROP');
      return { release: { version: nextCheckVersion, releaseUrl: `https://example.com/${nextCheckVersion}` } };
    },
    quitAndInstall() {
      order.push('quitAndInstall');
    },
  };

  let inAppsFolder = true;
  let activeTransfers = 0;
  const service = createUpdateService({
    store,
    currentVersion: '0.1.0',
    isPackaged: true,
    getActiveRunCount: () => 0,
    getActiveFileTransferCount: () => activeTransfers,
    isMacApplicationsFolderOk: () => inAppsFolder,
    beforeInstall: async (ver) => {
      order.push(`beforeInstall:${ver}`);
    },
    openExternalUrl: async () => {},
    backend,
  });

  // Auto-download downloads 0.2.0 cleanly.
  const first = await service.checkForUpdates();
  equal(first.status, 'downloaded');
  equal(first.downloadedRelease?.version, '0.2.0');

  // Superseding: 0.3.0 appears, download fails -> cleanly falls back to downloaded 0.2.0!
  nextCheckVersion = '0.3.0';
  failDownload = true;
  const superseded = await service.checkForUpdates();
  equal(superseded.status, 'downloaded');
  equal(superseded.downloadedRelease?.version, '0.2.0');

  // Blocked when not in /Applications (cannot be forced).
  inAppsFolder = false;
  const notInApps = await service.installAndRestart({ force: true });
  equal(notInApps.started, false);
  equal(notInApps.reason, 'UPDATE_MOVE_TO_APPLICATIONS_REQUIRED');
  inAppsFolder = true;

  // Blocked when file transfer is active (unless forced).
  activeTransfers = 1;
  const blockedTransfer = await service.installAndRestart({});
  equal(blockedTransfer.started, false);
  ok(blockedTransfer.reasons?.includes('active_file_transfers'));
  activeTransfers = 0;

  // Two-phase install calls beforeInstall BEFORE quitAndInstall.
  const started = await service.installAndRestart({});
  equal(started.started, true);
  deepEqual(order, ['beforeInstall:0.2.0', 'quitAndInstall']);

  // M3: Update source is always pinned to official; legacy sourceMode overrides are normalized cleanly.
  const pinnedState = (await service.handlers['updates.setPreferences']({
    sourceMode: 'disabled',
    customFeedUrl: 'https://mirror.example.com/desktop',
    autoCheck: false,
  })) as { preferences: { sourceMode: string; customFeedUrl?: string; autoCheck: boolean } };
  equal(pinnedState.preferences.sourceMode, 'official');
  equal(pinnedState.preferences.customFeedUrl, undefined);
  equal(pinnedState.preferences.autoCheck, false);
  // Manual check still runs against official source even when autoCheck is off.
  const beforeManualCheck = checkCount;
  await service.checkForUpdates();
  equal(checkCount, beforeManualCheck + 1);
  service.dispose();
});

test('M2 & M3: classifyDesktopUpdateError sanitizes raw HTTP headers, treats 404 as up_to_date, and migrates legacy sourceMode', async () => {
  const raw404 = new Error(
    'HttpError: 404 "method: GET url: https://github.com/FiftySea-Labs/tidehand/releases.atom\nHeaders: set-cookie: _gh_sess=SECRET; content-security-policy: default-src \'none\'"',
  );
  const classified404 = classifyDesktopUpdateError(raw404);
  equal(classified404.code, 'UPDATE_NOT_PUBLISHED');
  equal(classified404.treatAsNoRelease, true);

  const raw502 = new Error('HttpError: 502 Bad Gateway\nHeaders: set-cookie: secret=1; x-request-id: abc');
  const classified502 = classifyDesktopUpdateError(raw502);
  equal(classified502.code, 'UPDATE_SERVER_ERROR');
  equal(classified502.treatAsNoRelease, false);

  const rawNetwork = new Error('net::ERR_INTERNET_DISCONNECTED');
  equal(classifyDesktopUpdateError(rawNetwork).code, 'UPDATE_NETWORK_UNREACHABLE');

  const store = createMemoryStore();
  // Seed legacy stored disabled/custom preference to verify automatic migration to official.
  store.put('settings', {
    id: 'desktop-updates',
    version: 3,
    sourceMode: 'disabled',
    customFeedUrl: 'https://old.example.com/feed',
    autoCheck: true,
    autoDownload: true,
    autoInstallOnIdle: false,
    channel: 'stable',
  });

  let checkError: Error | null = raw404;
  const service = createUpdateService({
    store,
    currentVersion: '0.1.0',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: {
      nativeInstallSupported: true,
      async check(cfg) {
        equal(cfg.sourceMode, 'official');
        equal(cfg.customFeedUrl, undefined);
        if (checkError) throw checkError;
        return { available: false, downloaded: false };
      },
      quitAndInstall() {},
    },
  });

  equal(service.getState().preferences.sourceMode, 'official');
  equal(service.getState().preferences.customFeedUrl, undefined);

  // 404 releases.atom should resolve cleanly to up_to_date with zero raw error text leaked.
  const after404 = await service.checkForUpdates();
  equal(after404.status, 'up_to_date');
  equal(after404.errorCode, undefined);
  equal(after404.errorMessage, undefined);

  // 502 error should surface only clean error code, never raw HTTP headers or cookies.
  checkError = raw502;
  const after502 = await service.checkForUpdates();
  equal(after502.status, 'error');
  equal(after502.errorCode, 'UPDATE_SERVER_ERROR');
  equal(after502.errorMessage, 'UPDATE_SERVER_ERROR');
  equal(after502.errorMessage?.includes('set-cookie'), false);
  service.dispose();
});

test('AC-UPD-6: bidirectional remote handshake compatibility distinguishes upgrade_mobile vs upgrade_desktop', async () => {
  const tooOldClient = evaluateHandshakeCompatibility({
    hostProtocolVersion: REMOTE_PROTOCOL_VERSION,
    clientProtocolVersion: REMOTE_PROTOCOL_VERSION,
    hostVersion: '0.3.0',
    clientVersion: '0.1.0',
    minClientVersion: '0.2.0',
    minHostVersion: '0.1.0',
  });
  equal(tooOldClient.compatible, false);
  if (!tooOldClient.compatible) {
    equal(tooOldClient.code, 'CLIENT_UPGRADE_REQUIRED');
    equal(tooOldClient.direction, 'upgrade_mobile');
    equal(tooOldClient.requiredVersion, '0.2.0');
  }

  const tooOldHost = evaluateHandshakeCompatibility({
    hostProtocolVersion: REMOTE_PROTOCOL_VERSION,
    clientProtocolVersion: REMOTE_PROTOCOL_VERSION,
    hostVersion: '0.1.0',
    clientVersion: '0.3.0',
    minClientVersion: '0.1.0',
    minHostVersion: '0.2.0',
  });
  equal(tooOldHost.compatible, false);
  if (!tooOldHost.compatible) {
    equal(tooOldHost.code, 'HOST_UPGRADE_REQUIRED');
    equal(tooOldHost.direction, 'upgrade_desktop');
    equal(tooOldHost.requiredVersion, '0.2.0');
  }

  // Gateway rejects outdated mobile client with CLIENT_UPGRADE_REQUIRED.
  const store = createMemoryStore();
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.3.0',
    minClientVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'h1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });
  const replies: Array<{ kind: string; ok?: boolean; error?: { code: string; details?: Record<string, unknown> } }> =
    [];
  await gateway.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios' },
    { kind: 'session.hello', protocolVersion: 1, appVersion: '0.1.0', allowlistHash: '', capabilities: [] },
    (m) => replies.push(m as (typeof replies)[number]),
  );
  equal(replies[0]?.ok, false);
  equal(replies[0]?.error?.code, 'CLIENT_UPGRADE_REQUIRED');
  equal(replies[0]?.error?.details?.direction, 'upgrade_mobile');
  gateway.close();

  // Recovery controller transitions to terminal directional protocol_incompatible.
  const recovery = new ConnectionRecoveryController({
    connect: async () => {
      throw new RemoteProtocolError('HOST_UPGRADE_REQUIRED', {
        hostVersion: '0.1.0',
        minHostVersion: '0.2.0',
        direction: 'upgrade_desktop',
      });
    },
    disconnect: () => {},
  });
  recovery.start();
  await new Promise((r) => setTimeout(r, 20));
  equal(recovery.currentState.kind, 'protocol_incompatible');
  if (recovery.currentState.kind === 'protocol_incompatible') {
    equal(recovery.currentState.direction, 'upgrade_desktop');
    equal(recovery.currentState.requiredVersion, '0.2.0');
  }
  recovery.stop();
});

test('AC-UPD-7: verify-update-artifacts & merge-mac-update-manifests enforce SHA-512 and blockmap gates', async () => {
  const verifyModPath = '../../../scripts/verify-update-artifacts.mjs';
  const mergeModPath = '../../../scripts/merge-mac-update-manifests.mjs';
  const { verifyUpdateArtifacts } = (await import(verifyModPath)) as {
    verifyUpdateArtifacts: (platform: string, distDir: string) => Promise<{ version: string; artifacts: string[] }>;
  };
  const { mergeMacManifests } = (await import(mergeModPath)) as {
    mergeMacManifests: (texts: string[]) => string;
  };

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-verify-gate-'));
  try {
    const zipBytes = Buffer.from('fake-signed-macos-zip-bytes');
    const sha512 = createHash('sha512').update(zipBytes).digest('base64');
    const zipName = 'TideHand-0.2.0-mac-arm64.zip';
    writeFileSync(join(dir, zipName), zipBytes);
    writeFileSync(join(dir, `${zipName}.blockmap`), Buffer.from('blockmap'));
    writeFileSync(join(dir, 'TideHand-0.2.0-mac-arm64.dmg'), Buffer.from('dmg'));

    const armManifest = [
      'version: 0.2.0',
      'files:',
      `  - url: ${zipName}`,
      `    sha512: ${sha512}`,
      `    size: ${zipBytes.length}`,
      `path: ${zipName}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-11-28T12:00:00.000Z'",
    ].join('\n');
    writeFileSync(join(dir, 'latest-mac.yml'), armManifest);

    const verified = await verifyUpdateArtifacts('macos', dir);
    equal(verified.version, '0.2.0');
    deepEqual(verified.artifacts, [zipName]);

    // Missing blockmap must fail Gate F.
    rmSync(join(dir, `${zipName}.blockmap`));
    await rejects(() => verifyUpdateArtifacts('macos', dir), /Missing blockmap/);

    // Dual-arch manifest merge combines arm64 and x64 entries.
    const x64Manifest = armManifest.replaceAll('arm64', 'x64');
    const merged = mergeMacManifests([armManifest, x64Manifest]);
    ok(merged.includes('TideHand-0.2.0-mac-arm64.zip'));
    ok(merged.includes('TideHand-0.2.0-mac-x64.zip'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-REL-1/2/3: beta & prerelease channel manifests, tag/version parity, cross-channel isolation, and dual-arch merge', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { assertTagMatchesPackageVersion, getAllPlatformManifestFilenames, resolveDesktopPublishConfig } =
    require('../../../scripts/release-channel.cjs') as {
      assertTagMatchesPackageVersion: (
        tag: string,
        pkgVersion: string,
      ) => {
        version: string;
        tag: string;
        channel: string;
        isPrerelease: boolean;
        manifests: Record<string, string>;
      };
      getAllPlatformManifestFilenames: (channel: string) => Record<string, string>;
      resolveDesktopPublishConfig: (version: string) => Record<string, unknown>;
    };

  const verifyModPath = '../../../scripts/verify-update-artifacts.mjs';
  const mergeModPath = '../../../scripts/merge-mac-update-manifests.mjs';
  const { verifyUpdateArtifacts, verifyPublishDirectory } = (await import(verifyModPath)) as {
    verifyUpdateArtifacts: (
      platform: string,
      distDir: string,
      options?: { channel?: string; expectedVersion?: string; expectedTag?: string; packageJsonPath?: string },
    ) => Promise<{ channel: string; manifest: string; version: string; artifacts: string[] }>;
    verifyPublishDirectory: (
      publishDir: string,
      options?: { channel?: string; expectedVersion?: string; expectedTag?: string },
    ) => Promise<{ channel: string; version: string | null; manifests: Record<string, string> }>;
  };
  const { mergeMacManifests } = (await import(mergeModPath)) as {
    mergeMacManifests: (texts: string[], options?: { expectedVersion?: string; requireDualArch?: boolean }) => string;
  };

  // Stable vs beta electron-builder publish config alignment.
  deepEqual(resolveDesktopPublishConfig('0.2.0'), {
    provider: 'github',
    owner: 'FiftySea-Labs',
    repo: 'tidehand',
    releaseType: 'release',
  });
  deepEqual(resolveDesktopPublishConfig('0.2.0-beta.1'), {
    provider: 'github',
    owner: 'FiftySea-Labs',
    repo: 'tidehand',
    releaseType: 'prerelease',
    channel: 'beta',
  });

  // Tag & package.json version validation.
  const stableMeta = assertTagMatchesPackageVersion('v0.2.0', '0.2.0');
  equal(stableMeta.channel, 'latest');
  equal(stableMeta.isPrerelease, false);
  deepEqual(stableMeta.manifests, getAllPlatformManifestFilenames('latest'));

  const betaMeta = assertTagMatchesPackageVersion('v0.2.0-beta.1', '0.2.0-beta.1');
  equal(betaMeta.channel, 'beta');
  equal(betaMeta.isPrerelease, true);
  deepEqual(betaMeta.manifests, {
    macos: 'beta-mac.yml',
    windows: 'beta.yml',
    linux: 'beta-linux.yml',
    'linux-arm64': 'beta-linux-arm64.yml',
  });

  // Tag mismatch or missing leading `v` must block immediately.
  let tagMismatchError: unknown = null;
  try {
    assertTagMatchesPackageVersion('v0.2.0-beta.2', '0.2.0-beta.1');
  } catch (err) {
    tagMismatchError = err;
  }
  ok(tagMismatchError instanceof Error && /does not match package\.json version/.test(tagMismatchError.message));

  let missingPrefixError: unknown = null;
  try {
    assertTagMatchesPackageVersion('0.2.0-beta.1', '0.2.0-beta.1');
  } catch (err) {
    missingPrefixError = err;
  }
  ok(missingPrefixError instanceof Error && /must start with "v"/.test(missingPrefixError.message));

  // Beta platform verification + cross-channel leakage + publish directory verification.
  const root = mkdtempSync(join(tmpdir(), 'tidehand-beta-release-'));
  try {
    const macDir = join(root, 'mac');
    const winDir = join(root, 'win');
    const linuxDir = join(root, 'linux');
    const linuxArmDir = join(root, 'linux-arm64');
    const publishDir = join(root, 'publish');
    for (const d of [macDir, winDir, linuxDir, linuxArmDir, publishDir]) mkdirSync(d, { recursive: true });

    const makeManifest = (version: string, filename: string, bytes: Buffer, blockMapSize?: number) => {
      const sha512 = createHash('sha512').update(bytes).digest('base64');
      return [
        `version: ${version}`,
        'files:',
        `  - url: ${filename}`,
        `    sha512: ${sha512}`,
        `    size: ${bytes.length}`,
        ...(typeof blockMapSize === 'number' ? [`    blockMapSize: ${blockMapSize}`] : []),
        `path: ${filename}`,
        `sha512: ${sha512}`,
        "releaseDate: '2026-11-28T12:00:00.000Z'",
      ].join('\n');
    };

    const betaVer = '0.2.0-beta.1';
    const armZip = 'TideHand-0.2.0-beta.1-mac-arm64.zip';
    const x64Zip = 'TideHand-0.2.0-beta.1-mac-x64.zip';
    const winExe = 'TideHand-0.2.0-beta.1-win-x64.exe';
    const linX64 = 'TideHand-0.2.0-beta.1-linux-x64.AppImage';
    const linArm = 'TideHand-0.2.0-beta.1-linux-arm64.AppImage';
    const armBytes = Buffer.from('beta-mac-arm64-zip');
    const x64Bytes = Buffer.from('beta-mac-x64-zip');
    const winBytes = Buffer.from('beta-win-nsis-exe');
    const linX64Bytes = Buffer.from('beta-linux-x64-appimage');
    const linArmBytes = Buffer.from('beta-linux-arm64-appimage');

    const betaMacArmYml = makeManifest(betaVer, armZip, armBytes);
    const betaMacX64Yml = makeManifest(betaVer, x64Zip, x64Bytes);
    const betaWinYml = makeManifest(betaVer, winExe, winBytes);
    const betaLinuxYml = makeManifest(betaVer, linX64, linX64Bytes, 4096);
    const betaLinuxArmYml = makeManifest(betaVer, linArm, linArmBytes, 4096);

    writeFileSync(join(macDir, armZip), armBytes);
    writeFileSync(join(macDir, `${armZip}.blockmap`), Buffer.from('bm'));
    writeFileSync(join(macDir, 'beta-mac.yml'), betaMacArmYml);

    writeFileSync(join(winDir, winExe), winBytes);
    writeFileSync(join(winDir, `${winExe}.blockmap`), Buffer.from('bm'));
    writeFileSync(join(winDir, 'beta.yml'), betaWinYml);

    writeFileSync(join(linuxDir, linX64), linX64Bytes);
    writeFileSync(join(linuxDir, 'beta-linux.yml'), betaLinuxYml);

    writeFileSync(join(linuxArmDir, linArm), linArmBytes);
    writeFileSync(join(linuxArmDir, 'beta-linux-arm64.yml'), betaLinuxArmYml);

    const macRes = await verifyUpdateArtifacts('macos', macDir, {
      expectedVersion: betaVer,
      expectedTag: `v${betaVer}`,
    });
    equal(macRes.channel, 'beta');
    equal(macRes.manifest, 'beta-mac.yml');
    equal(macRes.version, betaVer);

    const winRes = await verifyUpdateArtifacts('windows', winDir, { expectedVersion: betaVer });
    equal(winRes.manifest, 'beta.yml');
    const linRes = await verifyUpdateArtifacts('linux', linuxDir, { expectedVersion: betaVer });
    equal(linRes.manifest, 'beta-linux.yml');
    const linArmRes = await verifyUpdateArtifacts('linux-arm64', linuxArmDir, { expectedVersion: betaVer });
    equal(linArmRes.manifest, 'beta-linux-arm64.yml');

    // Version mismatch against expectedTag/expectedVersion must fail.
    await rejects(
      () => verifyUpdateArtifacts('macos', macDir, { expectedVersion: '0.2.0-beta.2' }),
      /does not match expected version/,
    );
    await rejects(
      () => verifyUpdateArtifacts('macos', macDir, { expectedVersion: betaVer, expectedTag: 'v0.2.0-beta.9' }),
      /does not match package\.json version/,
    );

    // Cross-channel manifest leakage (latest-mac.yml alongside beta-mac.yml) must fail.
    writeFileSync(join(macDir, 'latest-mac.yml'), betaMacArmYml);
    await rejects(
      () => verifyUpdateArtifacts('macos', macDir, { expectedVersion: betaVer }),
      /Unexpected cross-channel manifest/,
    );
    rmSync(join(macDir, 'latest-mac.yml'));

    // Dual-arch merge for beta-mac.yml succeeds and blocks duplicate/single-arch mistakes.
    const mergedBetaMac = mergeMacManifests([betaMacArmYml, betaMacX64Yml], {
      expectedVersion: betaVer,
      requireDualArch: true,
    });
    ok(mergedBetaMac.includes(`version: ${betaVer}`));
    ok(mergedBetaMac.includes(armZip));
    ok(mergedBetaMac.includes(x64Zip));

    let singleArchError: unknown = null;
    try {
      mergeMacManifests([betaMacArmYml], { expectedVersion: betaVer, requireDualArch: true });
    } catch (err) {
      singleArchError = err;
    }
    ok(singleArchError instanceof Error && /both arm64 and x64/.test(singleArchError.message));

    // Aggregated publish directory verification passes with all 4 beta manifests and rejects stray latest-*.yml.
    writeFileSync(join(publishDir, armZip), armBytes);
    writeFileSync(join(publishDir, x64Zip), x64Bytes);
    writeFileSync(join(publishDir, winExe), winBytes);
    writeFileSync(join(publishDir, linX64), linX64Bytes);
    writeFileSync(join(publishDir, linArm), linArmBytes);
    writeFileSync(join(publishDir, 'beta-mac.yml'), mergedBetaMac);
    writeFileSync(join(publishDir, 'beta.yml'), betaWinYml);
    writeFileSync(join(publishDir, 'beta-linux.yml'), betaLinuxYml);
    writeFileSync(join(publishDir, 'beta-linux-arm64.yml'), betaLinuxArmYml);

    const publishCheck = await verifyPublishDirectory(publishDir, {
      channel: 'beta',
      expectedVersion: betaVer,
      expectedTag: `v${betaVer}`,
    });
    equal(publishCheck.channel, 'beta');
    equal(publishCheck.version, betaVer);

    writeFileSync(join(publishDir, 'latest-mac.yml'), mergedBetaMac);
    await rejects(
      () => verifyPublishDirectory(publishDir, { channel: 'beta', expectedVersion: betaVer }),
      /Unexpected cross-channel/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AC-REL-4: electron-updater adapter keeps allowDowngrade=false after channel setter and readonly beta skips non-desktop tags', async () => {
  // Simulate real `electron-updater@6.8.11` behavior where assigning `.channel` flips `allowDowngrade = true`.
  let channelValue: string | null = null;
  let allowDowngradeValue = false;
  const fakeUpdater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: false,
    get allowDowngrade() {
      return allowDowngradeValue;
    },
    set allowDowngrade(v: boolean) {
      allowDowngradeValue = v;
    },
    get channel() {
      return channelValue;
    },
    set channel(v: string | null) {
      channelValue = v;
      allowDowngradeValue = true;
    },
    setFeedURL() {},
    async checkForUpdates() {
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.2.0-beta.2', releaseDate: '2026-11-28T00:00:00Z' },
      };
    },
    async downloadUpdate() {},
    quitAndInstall() {},
    on() {},
    off() {},
  };

  const nativeBackend = await createElectronUpdaterBackend({
    platform: 'darwin',
    loadUpdater: async () => fakeUpdater,
  });
  ok(nativeBackend);
  const betaCheck = await nativeBackend.check(
    { sourceMode: 'official', channel: 'beta', githubRepo: 'FiftySea-Labs/tidehand' },
    '0.2.0-beta.1',
  );
  equal(betaCheck.available, true);
  equal(betaCheck.release?.version, '0.2.0-beta.2');
  equal(fakeUpdater.channel, 'beta');
  equal(fakeUpdater.allowPrerelease, true);
  equal(fakeUpdater.allowDowngrade, false);

  // Switching back to stable keeps allowDowngrade=false (waits for higher stable release).
  const stableCheck = await nativeBackend.check(
    { sourceMode: 'official', channel: 'stable', githubRepo: 'FiftySea-Labs/tidehand' },
    '0.2.0-beta.2',
  );
  equal(stableCheck.available, false);
  equal(fakeUpdater.channel, 'latest');
  equal(fakeUpdater.allowPrerelease, false);
  equal(fakeUpdater.allowDowngrade, false);

  // Readonly backend aligns with GitHubProvider tag filtering.
  equal(isDesktopReleaseTagForChannel('v0.2.0', 'stable'), true);
  equal(isDesktopReleaseTagForChannel('v0.2.0-beta.1', 'stable'), false);
  equal(isDesktopReleaseTagForChannel('v0.2.0-beta.1', 'beta'), true);
  equal(isDesktopReleaseTagForChannel('v0.2.0-alpha.1', 'beta'), false);
  equal(isDesktopReleaseTagForChannel('mobile-v0.2.0', 'beta'), false);

  const readonlyBackend = createReadonlyReleaseBackend({
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([
          {
            draft: false,
            prerelease: true,
            tag_name: 'mobile-v0.3.0',
            html_url: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/mobile-v0.3.0',
          },
          {
            draft: false,
            prerelease: true,
            tag_name: 'v0.2.1-alpha.1',
            html_url: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.2.1-alpha.1',
          },
          {
            draft: false,
            prerelease: true,
            tag_name: 'v0.2.0-beta.3',
            html_url: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.2.0-beta.3',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch,
  });
  const roRes = await readonlyBackend.check(
    { sourceMode: 'official', channel: 'beta', githubRepo: 'FiftySea-Labs/tidehand' },
    '0.2.0-beta.1',
  );
  equal(roRes.available, true);
  equal(roRes.release?.version, '0.2.0-beta.3');
});

test('public repo zero-release error without 404 resolves to up_to_date, missing manifest surfaces UPDATE_MANIFEST_MISSING, and logs are emitted', async () => {
  // Public GitHub repos with zero releases return HTTP 200 empty Atom feed; GitHubProvider throws without 404.
  const noPublishedErr = Object.assign(new Error('No published versions on GitHub'), {
    code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  });
  const classifiedNoPub = classifyDesktopUpdateError(noPublishedErr);
  equal(classifiedNoPub.code, 'UPDATE_NOT_PUBLISHED');
  equal(classifiedNoPub.treatAsNoRelease, true);

  // Published release missing latest-mac.yml must not silently report up_to_date.
  const missingManifestErr = Object.assign(
    new Error('Cannot find latest-mac.yml in the latest release artifacts (404)'),
    { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' },
  );
  const classifiedManifest = classifyDesktopUpdateError(missingManifestErr);
  equal(classifiedManifest.code, 'UPDATE_MANIFEST_MISSING');
  equal(classifiedManifest.treatAsNoRelease, false);

  const logs: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  const store = createMemoryStore();
  let checkErr: Error | null = noPublishedErr;
  let runtimeDownloads = 0;

  const service = createUpdateService({
    store,
    currentVersion: '0.1.0',
    isPackaged: true,
    getActiveRunCount: () => 0,
    getActiveRuntimeDownloadCount: () => runtimeDownloads,
    openExternalUrl: async () => {},
    onLog: (level, message, data) => logs.push({ level, message, data }),
    backend: {
      nativeInstallSupported: true,
      async check() {
        if (checkErr) throw checkErr;
        return { available: true, downloaded: true, release: { version: '0.2.0' } };
      },
      quitAndInstall() {},
    },
  });

  const emptyRepoState = await service.checkForUpdates();
  equal(emptyRepoState.status, 'up_to_date');
  equal(emptyRepoState.errorCode, undefined);
  equal(
    logs.some((entry) => entry.level === 'info' && entry.data?.code === 'UPDATE_NOT_PUBLISHED'),
    true,
  );

  checkErr = missingManifestErr;
  const missingManifestState = await service.checkForUpdates();
  equal(missingManifestState.status, 'error');
  equal(missingManifestState.errorCode, 'UPDATE_MANIFEST_MISSING');
  equal(
    logs.some((entry) => entry.level === 'warn' && entry.data?.errorCode === 'UPDATE_MANIFEST_MISSING'),
    true,
  );

  // Active runtime download blocks restart until cleared.
  checkErr = null;
  await service.checkForUpdates();
  runtimeDownloads = 1;
  const blocked = await service.installAndRestart({ force: false });
  equal(blocked.started, false);
  equal(blocked.blocked, true);
  equal(blocked.reasons?.includes('runtime_download'), true);

  // Wrapped ERR_UPDATER_LATEST_VERSION_NOT_FOUND errors from GitHubProvider must NOT mask network/500/429/timeout failures.
  const wrappedOffline = Object.assign(
    new Error(
      'Unable to find latest version on GitHub (https://github.com/FiftySea-Labs/tidehand/releases/latest): net::ERR_INTERNET_DISCONNECTED\nHeaders: set-cookie: secret=1',
    ),
    { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' },
  );
  equal(classifyDesktopUpdateError(wrappedOffline).code, 'UPDATE_NETWORK_UNREACHABLE');
  equal(classifyDesktopUpdateError(wrappedOffline).treatAsNoRelease, false);

  const wrapped500 = Object.assign(
    new Error('Unable to find latest version on GitHub: HttpError: 500 Internal Server Error'),
    { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' },
  );
  equal(classifyDesktopUpdateError(wrapped500).code, 'UPDATE_SERVER_ERROR');
  equal(classifyDesktopUpdateError(wrapped500).treatAsNoRelease, false);

  const wrapped429 = Object.assign(
    new Error('Unable to find latest version on GitHub: HttpError: 429 Too Many Requests'),
    { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' },
  );
  equal(classifyDesktopUpdateError(wrapped429).code, 'UPDATE_RATE_LIMITED');
  equal(classifyDesktopUpdateError(wrapped429).treatAsNoRelease, false);

  const wrappedTimeout = Object.assign(new Error('Unable to find latest version on GitHub: ETIMEDOUT'), {
    code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
  });
  equal(classifyDesktopUpdateError(wrappedTimeout).code, 'UPDATE_CHECK_TIMEOUT');
  equal(classifyDesktopUpdateError(wrappedTimeout).treatAsNoRelease, false);

  // Verify real createElectronUpdaterBackend logs no-release info and sanitized failure summaries without cookies.
  const backendLogs: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  let adapterErr: Error | null = noPublishedErr;
  const realBackend = await createElectronUpdaterBackend({
    platform: 'darwin',
    loadUpdater: async () => ({
      autoDownload: true,
      autoInstallOnAppQuit: true,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: null,
      setFeedURL() {},
      async checkForUpdates() {
        if (adapterErr) throw adapterErr;
        return null;
      },
      async downloadUpdate() {},
      quitAndInstall() {},
      on() {},
    }),
  });
  const backendService = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.0',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: realBackend!,
    onLog: (level, message, data) => backendLogs.push({ level, message, data }),
  });

  const noPubViaBackend = await backendService.checkForUpdates();
  equal(noPubViaBackend.status, 'up_to_date');
  equal(
    backendLogs.some((e) => e.level === 'info' && e.data?.code === 'UPDATE_NOT_PUBLISHED'),
    true,
  );

  adapterErr = wrappedOffline;
  const offlineViaBackend = await backendService.checkForUpdates();
  equal(offlineViaBackend.status, 'error');
  equal(offlineViaBackend.errorCode, 'UPDATE_NETWORK_UNREACHABLE');
  const warnLog = backendLogs.find((e) => e.level === 'warn' && e.data?.errorCode === 'UPDATE_NETWORK_UNREACHABLE');
  equal(typeof warnLog?.data?.summary, 'string');
  equal(String(warnLog?.data?.summary).includes('set-cookie'), false);

  backendService.dispose();
  service.dispose();
});

test('desktop-in-app-updates: mirror URL resolution & multi-version localized release notes aggregation', () => {
  equal(resolveDesktopUpdateMirrorUrl(undefined), DEFAULT_DESKTOP_UPDATE_MIRROR_URL);
  equal(DEFAULT_DESKTOP_UPDATE_MIRROR_URL, 'https://ota.tidehand.app/desktop');
  equal(resolveDesktopUpdateMirrorUrl(''), DEFAULT_DESKTOP_UPDATE_MIRROR_URL);
  equal(resolveDesktopUpdateMirrorUrl('none'), undefined);
  equal(resolveDesktopUpdateMirrorUrl('github'), undefined);
  equal(resolveDesktopUpdateMirrorUrl('https://mirror.example.com/desktop/'), 'https://mirror.example.com/desktop');
  equal(resolveUpdatePolicyBaseUrl(undefined, DEFAULT_DESKTOP_UPDATE_MIRROR_URL), 'https://ota.tidehand.app');
  equal(
    resolveUpdatePolicyBaseUrl(undefined, 'https://mirror.example.com/tidehand/desktop'),
    'https://mirror.example.com/tidehand',
  );
  equal(
    resolveUpdatePolicyBaseUrl('https://policy.example.com/', DEFAULT_DESKTOP_UPDATE_MIRROR_URL),
    'https://policy.example.com',
  );
  equal(resolveUpdatePolicyBaseUrl(undefined, undefined), undefined);

  const entries = parseReleasesNotesDocument({
    schemaVersion: 1,
    releases: [
      {
        version: '0.1.40',
        notes: 'English 40',
        notesByLocale: { en: 'English 40', 'zh-CN': 'ZH-CN 40' },
      },
      {
        version: '0.1.39',
        notes: 'English 39',
        notesByLocale: { en: 'English 39', 'zh-CN': 'ZH-CN 39' },
      },
      {
        version: '0.1.38',
        notes: 'Old 38',
      },
    ],
  });
  equal(entries.length, 3);
  equal(
    aggregateReleaseNotesSince(entries, '0.1.38', '0.1.40', 'zh-CN'),
    '## v0.1.40\n\nZH-CN 40\n\n## v0.1.39\n\nZH-CN 39',
  );
  equal(aggregateReleaseNotesSince(entries, '0.1.39', '0.1.40', 'en'), 'English 40');
});

test('desktop-in-app-updates: mirror-first check & download automatically fall back to GitHub Releases', async () => {
  const feedCalls: Array<Record<string, unknown>> = [];
  let checkCount = 0;
  let downloadCount = 0;
  let lastQuitArgs: { silent?: boolean; forceRun?: boolean; autoRun?: boolean } | null = null;

  const adapterObj = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: true,
    allowPrerelease: false,
    allowDowngrade: false,
    channel: null as string | null,
    setFeedURL(opts: Record<string, unknown>) {
      feedCalls.push(opts);
    },
    async checkForUpdates() {
      checkCount += 1;
      // 1st check (mirror) fails with 503 -> must fail over to GitHub.
      if (checkCount === 1) throw new Error('HttpError: 503 Service Unavailable');
      return {
        isUpdateAvailable: true,
        updateInfo: {
          version: '0.1.40',
          releaseDate: '2026-12-27T00:00:00Z',
          releaseNotes: 'Fallback GitHub notes',
          files: [{ url: 'TideHand-0.1.40-mac-arm64.zip', size: 100_000_000 }],
        },
      };
    },
    async downloadUpdate() {
      downloadCount += 1;
      return ['/tmp/TideHand-0.1.40-mac-arm64.zip'];
    },
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
      lastQuitArgs = { silent: isSilent, forceRun: isForceRunAfter, autoRun: adapterObj.autoRunAppAfterInstall };
    },
    on() {},
    off() {},
  };

  const backend = await createElectronUpdaterBackend({
    platform: 'darwin',
    arch: 'arm64',
    loadUpdater: async () => adapterObj,
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  ok(backend);

  const checkRes = await backend.check(
    {
      sourceMode: 'official',
      channel: 'stable',
      githubRepo: 'FiftySea-Labs/tidehand',
      officialMirrorUrl: 'https://ota.tidehand.app/desktop',
      locale: 'zh-CN',
    },
    '0.1.38',
  );
  equal(checkRes.available, true);
  equal(checkRes.release?.version, '0.1.40');
  equal(feedCalls[0]?.provider, 'generic');
  equal(feedCalls[1]?.provider, 'github');

  await backend.download?.(
    {
      sourceMode: 'official',
      channel: 'stable',
      githubRepo: 'FiftySea-Labs/tidehand',
      officialMirrorUrl: 'https://ota.tidehand.app/desktop',
    },
    () => {},
  );
  equal(downloadCount, 1);

  await backend.quitAndInstall({ relaunch: false });
  deepEqual(lastQuitArgs, { silent: false, forceRun: false, autoRun: false });
});

test('desktop-in-app-updates: stall watchdog survives slow steady transfers and aborts on zero-byte stall', async () => {
  const store = createMemoryStore();
  // Slow steady transfer: total > stallMs (90ms > 45ms), but progress ticks every 20ms -> succeeds.
  const steadyBackend: UpdateBackend = {
    nativeInstallSupported: true,
    async check() {
      return { available: true, release: { version: '0.1.40' } };
    },
    async download(_cfg, onProgress) {
      for (let i = 1; i <= 4; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        onProgress?.({ percent: i * 25, transferredBytes: i * 1000, totalBytes: 4000, bytesPerSecond: 50_000 });
      }
      return { release: { version: '0.1.40' } };
    },
    quitAndInstall() {},
  };
  const steadyService = createUpdateService({
    store,
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: steadyBackend,
    downloadStallTimeoutMs: 45,
    downloadMaxTimeoutMs: 2_000,
  });
  const okState = await steadyService.checkForUpdates();
  equal(okState.status, 'downloaded');
  steadyService.dispose();

  // Hung socket: zero bytes arrive -> aborts cleanly with UPDATE_DOWNLOAD_TIMEOUT.
  let cancelled = false;
  const hungBackend: UpdateBackend = {
    nativeInstallSupported: true,
    async check() {
      return { available: true, release: { version: '0.1.40' } };
    },
    download() {
      return new Promise(() => {
        // Intentionally never resolves to simulate a stalled socket.
      });
    },
    cancelDownload() {
      cancelled = true;
    },
    quitAndInstall() {},
  };
  const hungService = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: hungBackend,
    downloadStallTimeoutMs: 35,
    downloadMaxTimeoutMs: 500,
  });
  const errState = await hungService.checkForUpdates();
  equal(errState.status, 'error');
  equal(errState.errorCode, 'UPDATE_DOWNLOAD_TIMEOUT');
  equal(cancelled, true);
  hungService.dispose();
});

test('desktop-in-app-updates: skipVersion, dismissSucceededUpgrade, moveToApplications, when_idle, and installOnQuit', async () => {
  const store = createMemoryStore();
  let activeRuns = 0;
  let movedCalled = false;
  let scheduledVersion = '';
  let cancelledSchedule = false;
  let relaunchArg: boolean | undefined;

  const backend: UpdateBackend = {
    nativeInstallSupported: true,
    async check() {
      return { available: true, downloaded: true, release: { version: '0.1.40', notes: 'Release highlights' } };
    },
    quitAndInstall(opts) {
      relaunchArg = opts?.relaunch;
    },
  };

  const service = createUpdateService({
    store,
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => activeRuns,
    openExternalUrl: async () => {},
    backend,
    succeededUpgrade: { fromVersion: '0.1.37', targetVersion: '0.1.38', completedAt: 1_700_000_000_000 },
    moveToApplications: () => {
      movedCalled = true;
      return true;
    },
    scheduleInstallWhenIdle: async (version) => {
      scheduledVersion = version;
    },
    cancelScheduledInstall: () => {
      cancelledSchedule = true;
    },
  });

  // Initial state exposes installOnQuit: true and succeededUpgrade.
  equal(service.getState().preferences.installOnQuit, true);
  equal(service.getState().succeededUpgrade?.targetVersion, '0.1.38');

  // Dismissing succeededUpgrade persists and removes it from state.
  await service.handlers['updates.dismissSucceededUpgrade']!({ version: '0.1.38' });
  equal(service.getState().succeededUpgrade, undefined);

  // Skip version persists skippedVersion.
  await service.checkForUpdates();
  await service.handlers['updates.skipVersion']!({ version: '0.1.40' });
  equal(service.getState().skippedVersion, '0.1.40');

  // Local moveToApplications and when_idle scheduling delegate cleanly.
  const moveRes = (await service.handlers['updates.moveToApplications']!({})) as { moved: boolean };
  equal(moveRes.moved, true);
  equal(movedCalled, true);

  await service.handlers['updates.scheduleInstallWhenIdle']!({ expectedVersion: '0.1.40' });
  equal(scheduledVersion, '0.1.40');
  await service.handlers['updates.cancelScheduledInstall']!({});
  equal(cancelledSchedule, true);

  // installOnQuit refuses when skipped, refuses when active runs exist, and hands off silently (`relaunch: false`) when idle.
  equal(service.canInstallOnQuit(), false);
  await service.handlers['updates.skipVersion']!({ version: '' });
  activeRuns = 1;
  equal(service.canInstallOnQuit(), false);
  activeRuns = 0;
  equal(service.canInstallOnQuit(), true);
  const quitRes = await service.installOnQuit();
  equal(quitRes.started, true);
  equal(relaunchArg, false);

  service.dispose();
});

test('CR regressions: download cancel skips GitHub failover, attempt reset preserves stall watchdog, and stale GitHub recheck rejects', async () => {
  // 1. Cancelled mirror download must NOT trigger an orphan GitHub download.
  const providersUsed: string[] = [];
  let githubDownloadCalls = 0;
  let rejectMirrorDownload: ((err: Error) => void) | undefined;
  let cancelTokenCancelled = false;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const cancelAdapter = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: false,
    allowDowngrade: false,
    channel: null as string | null,
    setFeedURL(opts: Record<string, unknown>) {
      providersUsed.push(String(opts.provider));
    },
    async checkForUpdates() {
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.40', files: [{ url: 'TideHand-0.1.40-mac-arm64.zip', size: 1000 }] },
        cancellationToken: {
          get cancelled() {
            return cancelTokenCancelled;
          },
          cancel() {
            cancelTokenCancelled = true;
            rejectMirrorDownload?.(Object.assign(new Error('Cancelled'), { name: 'CancellationError' }));
          },
        },
      };
    },
    async downloadUpdate() {
      if (providersUsed[providersUsed.length - 1] === 'github') {
        githubDownloadCalls += 1;
        return ['/tmp/github.zip'];
      }
      return await new Promise((_resolve, reject) => {
        rejectMirrorDownload = reject;
      });
    },
    quitAndInstall() {},
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
  };

  const cancelBackend = await createElectronUpdaterBackend({
    platform: 'darwin',
    arch: 'arm64',
    loadUpdater: async () => cancelAdapter,
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  ok(cancelBackend);
  const cancelService = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: cancelBackend,
    officialMirrorUrl: 'https://ota.tidehand.app/desktop',
    downloadStallTimeoutMs: 35,
    downloadMaxTimeoutMs: 500,
  });
  const cancelledState = await cancelService.checkForUpdates();
  equal(cancelledState.status, 'error');
  equal(cancelledState.errorCode, 'UPDATE_DOWNLOAD_TIMEOUT');
  equal(githubDownloadCalls, 0);
  cancelService.dispose();

  // 2. Mirror -> GitHub failover resets progress high-water mark via `attempt` so stall watchdog does not false-fire.
  const failoverService = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend: {
      nativeInstallSupported: true,
      async check() {
        return { available: true, release: { version: '0.1.40' } };
      },
      async download(_cfg, onProgress) {
        // Attempt 1 (mirror) reaches 40% (4000 bytes), then fails over to attempt 2 (GitHub) starting from 0.
        onProgress?.({ percent: 40, transferredBytes: 4000, totalBytes: 10000, bytesPerSecond: 1000, attempt: 1 });
        await new Promise((r) => setTimeout(r, 20));
        onProgress?.({ percent: 0, transferredBytes: 0, totalBytes: 10000, bytesPerSecond: 0, attempt: 2 });
        for (let i = 1; i <= 4; i += 1) {
          await new Promise((r) => setTimeout(r, 20));
          onProgress?.({
            percent: i * 8,
            transferredBytes: i * 800,
            totalBytes: 10000,
            bytesPerSecond: 1000,
            attempt: 2,
          });
        }
        return { release: { version: '0.1.40' } };
      },
      quitAndInstall() {},
    },
    downloadStallTimeoutMs: 45,
    downloadMaxTimeoutMs: 2_000,
  });
  const failoverState = await failoverService.checkForUpdates();
  equal(failoverState.status, 'downloaded');
  failoverService.dispose();

  // 3. GitHub failover recheck with stale version rejects cleanly instead of downloading wrong payload.
  let staleFeedProvider = '';
  let staleGithubDownloads = 0;
  const staleBackend = await createElectronUpdaterBackend({
    platform: 'darwin',
    arch: 'arm64',
    loadUpdater: async () => ({
      autoDownload: true,
      autoInstallOnAppQuit: true,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: null,
      setFeedURL(opts: Record<string, unknown>) {
        staleFeedProvider = String(opts.provider);
      },
      async checkForUpdates() {
        if (staleFeedProvider === 'generic') {
          return { isUpdateAvailable: true, updateInfo: { version: '0.1.40' } };
        }
        // A newer GitHub release is outside this device’s staged rollout.
        return { isUpdateAvailable: false, updateInfo: { version: '0.1.49' } };
      },
      async downloadUpdate() {
        if (staleFeedProvider === 'generic') throw new Error('HttpError: 502 Bad Gateway');
        staleGithubDownloads += 1;
        return ['/tmp/wrong.zip'];
      },
      quitAndInstall() {},
      on() {},
      off() {},
    }),
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  ok(staleBackend);
  await staleBackend.check(
    {
      sourceMode: 'official',
      channel: 'stable',
      githubRepo: 'FiftySea-Labs/tidehand',
      officialMirrorUrl: 'https://ota.tidehand.app/desktop',
    },
    '0.1.38',
  );
  await rejects(
    () =>
      staleBackend.download!(
        {
          sourceMode: 'official',
          channel: 'stable',
          githubRepo: 'FiftySea-Labs/tidehand',
          officialMirrorUrl: 'https://ota.tidehand.app/desktop',
        },
        () => {},
      ),
    (err: unknown) => err instanceof Error && err.message === 'UPDATE_SERVER_ERROR',
  );
  equal(staleGithubDownloads, 0);
});

test('CR regressions: quit handover guard blocks reentrancy, remote restarting blocks installOnQuit, and upgrade notes persist', async () => {
  // 1. Reentrancy guard absorbs repeated Cmd+Q while installOnQuit is in flight, and never re-intercepts on fallback.
  const guard = createQuitUpdateHandoverGuard();
  let resolveInstall: ((v: { started: boolean }) => void) | undefined;
  let installCalls = 0;
  let preventCalls = 0;
  let fallbackCalls = 0;

  const target = {
    canInstallOnQuit: () => installCalls === 0,
    installOnQuit: () => {
      installCalls += 1;
      return new Promise<{ started: boolean }>((resolve) => {
        resolveInstall = resolve;
      });
    },
  };

  equal(
    guard.intercept({
      updater: target,
      preventQuit: () => {
        preventCalls += 1;
      },
      onFallbackNormalQuit: () => {
        fallbackCalls += 1;
      },
    }),
    true,
  );
  // Second Cmd+Q during shutdown is absorbed without starting a second install or falling through.
  equal(
    guard.intercept({
      updater: target,
      preventQuit: () => {
        preventCalls += 1;
      },
      onFallbackNormalQuit: () => {
        fallbackCalls += 1;
      },
    }),
    true,
  );
  equal(installCalls, 1);
  equal(preventCalls, 2);

  // If handover returns started=false, fallback fires once and subsequent before-quit passes through cleanly.
  resolveInstall?.({ started: false });
  await Promise.resolve();
  await Promise.resolve();
  equal(fallbackCalls, 1);
  equal(
    guard.intercept({
      updater: { canInstallOnQuit: () => true, installOnQuit: async () => ({ started: true }) },
      preventQuit: () => {
        preventCalls += 1;
      },
      onFallbackNormalQuit: () => {
        fallbackCalls += 1;
      },
    }),
    false,
  );

  // 2. Active remote restarting phase blocks local installOnQuit race.
  const remoteRestartService = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    getPendingRestart: () => ({
      mode: 'now',
      targetVersion: '0.1.40',
      phase: 'restarting',
      requestedAt: Date.now(),
      waitingReasons: [],
    }),
    openExternalUrl: async () => {},
    backend: {
      nativeInstallSupported: true,
      async check() {
        return { available: true, downloaded: true, release: { version: '0.1.40' } };
      },
      quitAndInstall() {},
    },
  });
  await remoteRestartService.checkForUpdates();
  equal(remoteRestartService.canInstallOnQuit(), false);
  remoteRestartService.dispose();

  // 3. writeUpdateInstallRecord persists release notes into reconciled succeededUpgrade.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-upgrade-notes-'));
  try {
    writeUpdateInstallRecord(dir, '0.1.37', '0.1.38', Date.now(), '## Highlights\n- Instant updates');
    const reconciled = reconcilePreviousUpdateInstall(dir, '0.1.38');
    equal(reconciled.succeededUpgrade?.fromVersion, '0.1.37');
    equal(reconciled.succeededUpgrade?.targetVersion, '0.1.38');
    equal(reconciled.succeededUpgrade?.notes, '## Highlights\n- Instant updates');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skippedVersion suppresses installOnQuit and maybeInstallOnIdle', async () => {
  const store = createMemoryStore();
  let installed = false;
  const skippedService = createUpdateService({
    store,
    currentVersion: '0.1.38',
    isPackaged: true,
    getActiveRunCount: () => 0,
    getSystemIdle: () => ({ state: 'idle', idleSeconds: 900 }),
    openExternalUrl: async () => {},
    backend: {
      nativeInstallSupported: true,
      async check() {
        return { available: true, downloaded: true, release: { version: '0.1.40' } };
      },
      quitAndInstall() {
        installed = true;
      },
    },
  });
  await skippedService.handlers['updates.setPreferences']({
    autoInstallOnIdle: true,
    installOnQuit: true,
  });
  await skippedService.checkForUpdates();
  equal(skippedService.canInstallOnQuit(), true);

  await skippedService.handlers['updates.skipVersion']({ version: '0.1.40' });
  equal(skippedService.canInstallOnQuit(), false);
  const idleOutcome = await skippedService.maybeInstallOnIdle();
  equal(idleOutcome.triggered, false);
  equal(idleOutcome.blockReason, 'version_skipped');
  equal(installed, false);
  skippedService.dispose();
});

test('idle install preserves the quiet period after a tray observation and run settlement', async () => {
  let now = 100_000;
  let runs = 1;
  const service = createUpdateService({
    store: createMemoryStore(),
    currentVersion: '0.1.45',
    isPackaged: true,
    now: () => now,
    getActiveRunCount: () => runs,
    getSystemIdle: () => ({ state: 'idle', idleSeconds: 800 }),
    openExternalUrl: async () => {},
    backend: { nativeInstallSupported: true, check: async () => ({ available: false }), quitAndInstall() {} },
  });
  await service.handlers['updates.setPreferences']!({ autoInstallOnIdle: true });
  service.applyNativeEvent('downloaded', { version: '0.1.46' });
  equal(service.getDownloadedVersion(), '0.1.46');
  runs = 0;
  now += 5_000;
  equal((await service.maybeInstallOnIdle()).blockReason, 'recent_busy');
  now += 55_000;
  service.noteRunActivity();
  now += 5_000;
  equal((await service.maybeInstallOnIdle()).blockReason, 'recent_busy');
  now += 55_000;
  equal((await service.maybeInstallOnIdle()).triggered, true);
  service.dispose();
});

test('native busy events prevent baseline startup and interrupt ongoing work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  for (const status of ['downloading', 'superseding', 'installing'] as const) {
    for (const early of [true, false]) {
      const signals: AbortSignal[] = [];
      const service = createUpdateService({
        store: createMemoryStore(),
        currentVersion: '0.1.45',
        isPackaged: true,
        getActiveRunCount: () => 0,
        backend: {
          nativeInstallSupported: true,
          check: async () => ({ available: false }),
          quitAndInstall() {},
        },
        prewarmBaseline: async (signal) => signals.push(signal),
        openExternalUrl: async () => {},
      });
      if (early) service.applyNativeEvent(status);
      service.startBackgroundPolling();
      t.mock.timers.tick(15_000);
      await service.checkForUpdates();
      if (early) equal(service.getState().status, status);
      t.mock.timers.tick(45_000);
      if (!early) service.applyNativeEvent(status);
      deepEqual(
        signals.map((signal) => signal.aborted),
        early ? [] : [true],
      );
      service.dispose();
    }
  }
});

test('channel switches fence stale check results, progress, errors and quit installs', async () => {
  for (const phase of ['check', 'download', 'error']) {
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const release = { version: '0.1.46-beta.1' };
    const service = createUpdateService({
      store: createMemoryStore(),
      currentVersion: '0.1.45',
      isPackaged: true,
      getActiveRunCount: () => 0,
      openExternalUrl: async () => {},
      backend: {
        nativeInstallSupported: true,
        async check() {
          await pending;
          return { available: true, downloaded: true, release };
        },
        async download(_config, progress) {
          await pending;
          progress?.({ percent: 80, transferredBytes: 80, totalBytes: 100, bytesPerSecond: 1 });
          if (phase === 'error') throw new Error('late failure');
          return { release };
        },
        quitAndInstall() {},
      },
    });
    await service.handlers['updates.setPreferences']!({ channel: 'beta' });
    const work = phase === 'check' ? service.checkForUpdates() : service.downloadAvailableUpdate();
    await service.handlers['updates.setPreferences']!({ channel: 'stable' });
    resume();
    await work;
    const state = service.getState();
    equal(state.status, 'idle');
    equal(state.downloadProgress, undefined);
    equal(state.downloadedRelease, undefined);
    equal(service.canInstallOnQuit(), false);
    service.dispose();
  }
});
