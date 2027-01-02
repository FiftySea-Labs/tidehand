import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HOST_UPDATE_CAPABILITY,
  type RemoteHostRestartingEventPayload,
  type RemoteHostUpdateState,
  type RemoteMessage,
} from '@tidehand/remote-protocol';
import { HostError, type Data } from '../../shared/host';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { createRemoteAuditStore } from '../remote/audit';
import { createRemoteEventBus } from '../remote/event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { openWorkspace } from '../storage/sqlite';
import { createHostUpdatesBridge } from '../core/host/updates-bridge';
import { createHostUpdateService, resolveHostUpdateSupport } from './host-update-drain';
import { reconcilePreviousUpdateInstall, writeUpdateInstallRecord } from './update-install-guard';
import { createUpdateService, type UpdateBackend } from './updater';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeBackend(opts: {
  nextVersion?: string;
  onQuitAndInstall?: () => void;
  downloadPromise?: () => Promise<void>;
  nativeInstallSupported?: boolean;
}): UpdateBackend {
  return {
    nativeInstallSupported: opts.nativeInstallSupported ?? true,
    async check() {
      if (!opts.nextVersion) return { available: false };
      return {
        available: true,
        downloaded: false,
        release: {
          version: opts.nextVersion,
          releaseUrl: `https://github.com/FiftySea-Labs/tidehand/releases/tag/v${opts.nextVersion}`,
          notes: 'Release notes',
        },
      };
    },
    async download(_cfg, onProgress) {
      onProgress?.({ percent: 25, transferredBytes: 250, totalBytes: 1000, bytesPerSecond: 100 });
      if (opts.downloadPromise) {
        await opts.downloadPromise();
      }
      onProgress?.({ percent: 100, transferredBytes: 1000, totalBytes: 1000, bytesPerSecond: 200 });
      return {
        release: {
          version: opts.nextVersion ?? '0.2.0',
          releaseUrl: `https://github.com/FiftySea-Labs/tidehand/releases/tag/v${opts.nextVersion ?? '0.2.0'}`,
        },
      };
    },
    quitAndInstall() {
      opts.onQuitAndInstall?.();
    },
  };
}

test('AC-RHU-1 & AC-RHU-2: hostUpdates.* enforces Owner-only ACL, capability gate, audit logging, and Owner-only event bus isolation', async () => {
  const dir = makeTempDir('tidehand-rhu-acl-');
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const audit = createRemoteAuditStore(store);
    const eventBus = createRemoteEventBus({ store, aclStore });

    const familyPrincipal = aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
    });

    const updater = createUpdateService({
      store,
      currentVersion: '0.1.24',
      isPackaged: true,
      getActiveRunCount: () => 0,
      openExternalUrl: async () => {},
      backend: makeFakeBackend({ nextVersion: '0.1.25' }),
    });
    const hostUpdates = createHostUpdateService({
      updater,
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      isMacCodeSigned: () => true,
      isMacApplicationsFolderOk: () => true,
      onStateBroadcast: (state) => eventBus.emitHostUpdateState(state),
      onRestartingBroadcast: (payload) => eventBus.emitHostRestarting(payload),
    });

    const gateway = createRemoteGateway({
      store,
      aclStore,
      audit,
      eventBus,
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
      hostVersion: '0.1.24',
      isEnabled: () => true,
      invokeHostAction: async (action, input) => {
        const handler = hostUpdates.handlers[action];
        if (!handler) return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
        try {
          return { ok: true, value: await handler((input ?? {}) as Data) };
        } catch (error) {
          if (error instanceof HostError) {
            return { ok: false, error: { code: error.code, details: error.details } };
          }
          return { ok: false, error: { code: 'APPLICATION_ERROR' } };
        }
      },
      stagingRoot: dir,
    });

    const ownerEvents: RemoteMessage[] = [];
    const familyEvents: RemoteMessage[] = [];
    const legacyOwnerEvents: RemoteMessage[] = [];

    store.put('remote_devices', {
      id: 'dev-owner',
      version: 1,
      name: 'Owner iPhone',
      principalId: OWNER_PRINCIPAL_ID,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.put('remote_devices', {
      id: 'dev-family',
      version: 1,
      name: 'Guest iPhone',
      principalId: familyPrincipal.id,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.put('remote_devices', {
      id: 'dev-legacy',
      version: 1,
      name: 'Old Owner iPhone',
      principalId: OWNER_PRINCIPAL_ID,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const ownerSink = (m: RemoteMessage) => ownerEvents.push(m);
    eventBus.registerSink('dev-owner', ownerSink);
    eventBus.setDeviceCapabilities('dev-owner', new Set([HOST_UPDATE_CAPABILITY]));
    eventBus.subscribe('dev-owner', ownerSink, ['host:status']);

    const familySink = (m: RemoteMessage) => familyEvents.push(m);
    eventBus.registerSink('dev-family', familySink);
    eventBus.setDeviceCapabilities('dev-family', new Set([HOST_UPDATE_CAPABILITY]));
    eventBus.subscribe('dev-family', familySink, ['host:status']);

    const legacySink = (m: RemoteMessage) => legacyOwnerEvents.push(m);
    eventBus.registerSink('dev-legacy', legacySink);
    eventBus.setDeviceCapabilities('dev-legacy', new Set(['settings-overview-v1']));
    eventBus.subscribe('dev-legacy', legacySink, ['host:status']);

    const ownerDevice: RemoteDeviceContext = {
      deviceId: 'dev-owner',
      deviceName: 'Owner iPhone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      transportMode: 'relay',
      capabilities: new Set([HOST_UPDATE_CAPABILITY]),
    };
    const familyDevice: RemoteDeviceContext = {
      deviceId: 'dev-family',
      deviceName: 'Guest iPhone',
      platform: 'ios',
      principalId: familyPrincipal.id,
      transportMode: 'relay',
      capabilities: new Set([HOST_UPDATE_CAPABILITY]),
    };
    const legacyOwnerDevice: RemoteDeviceContext = {
      deviceId: 'dev-legacy',
      deviceName: 'Old Owner iPhone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      transportMode: 'lan',
      capabilities: new Set(['settings-overview-v1']),
    };

    // 1. Legacy client without host-update-v1 capability is rejected cleanly.
    const legacyRes = await gateway.dispatchInvoke(legacyOwnerDevice, 'hostUpdates.getState', {});
    assert.equal(legacyRes.ok, false);
    assert.equal(legacyRes.error?.code, 'REMOTE_ACTION_NOT_ALLOWED');

    // 2. Non-owner principal is rejected with ACL_FORBIDDEN on every hostUpdates.* action.
    for (const action of [
      'hostUpdates.getState',
      'hostUpdates.check',
      'hostUpdates.download',
      'hostUpdates.install',
      'hostUpdates.cancelPendingRestart',
    ]) {
      const denied = await gateway.dispatchInvoke(familyDevice, action, {
        expectedVersion: '0.1.25',
        mode: 'when_idle',
      });
      assert.equal(denied.ok, false, `non-owner must be denied ${action}`);
      assert.equal(denied.error?.code, 'ACL_FORBIDDEN');
    }

    // 3. Owner principal succeeds, emits Owner-only push events, and records audit entries.
    const checkRes = await gateway.dispatchInvoke(ownerDevice, 'hostUpdates.check', {});
    assert.equal(checkRes.ok, true);
    const snap = checkRes.value as RemoteHostUpdateState;
    assert.equal(snap.availableRelease?.version, '0.1.25');

    assert.ok(ownerEvents.some((m) => m.kind === 'topic.event' && m.type === 'host.update_state'));
    assert.equal(
      familyEvents.filter((m) => m.kind === 'topic.event' && m.type === 'host.update_state').length,
      0,
      'non-owner must never receive host.update_state events',
    );
    assert.equal(
      legacyOwnerEvents.filter((m) => m.kind === 'topic.event' && m.type === 'host.update_state').length,
      0,
      'legacy clients without host-update-v1 must not receive host.update_state events',
    );

    const auditRows = audit.list({ deviceId: 'dev-owner' });
    assert.ok(auditRows.some((r) => r.event === 'host_update.checked' && r.outcome === 'ok'));

    hostUpdates.dispose();
    updater.dispose();
    eventBus.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-RHU-3, AC-RHU-4, AC-RHU-5: optimistic version lock, graceful drain with scheduler pause/cancel, force gate, and delayed relaunch ACK', async () => {
  const dir = makeTempDir('tidehand-rhu-drain-');
  const store = openWorkspace(dir);
  try {
    let clock = 10_000;
    let activeRuns = 1;
    let activeTerminals = 0;
    let browserTakeover = false;
    let schedulerPaused = false;
    let quitCalled = 0;
    let beforeInstallVersion: string | null = null;
    const restartingEvents: RemoteHostRestartingEventPayload[] = [];

    const updater = createUpdateService({
      store,
      currentVersion: '0.1.24',
      isPackaged: true,
      getActiveRunCount: () => activeRuns,
      getActiveTerminalCount: () => activeTerminals,
      isBrowserTakeoverActive: () => browserTakeover,
      isMacApplicationsFolderOk: () => true,
      beforeInstall: async (v) => {
        beforeInstallVersion = v;
      },
      openExternalUrl: async () => {},
      backend: makeFakeBackend({
        nextVersion: '0.1.25',
        onQuitAndInstall: () => {
          quitCalled += 1;
        },
      }),
      now: () => clock,
    });

    const hostUpdates = createHostUpdateService({
      updater,
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      isMacCodeSigned: () => true,
      isMacApplicationsFolderOk: () => true,
      pauseScheduler: () => {
        schedulerPaused = true;
      },
      resumeScheduler: () => {
        schedulerPaused = false;
      },
      onRestartingBroadcast: (p) => restartingEvents.push(p),
      applyDelayMs: 25,
      drainPollMs: 20,
      drainQuietMs: 0,
      now: () => clock,
    });

    // Check + auto-download (default autoDownload=true) reaches downloaded state.
    await hostUpdates.handlers['hostUpdates.check']!({});
    assert.equal(hostUpdates.getState().status, 'downloaded');

    // 1. Optimistic version lock rejects stale expectedVersion.
    await assert.rejects(
      () =>
        Promise.resolve(
          hostUpdates.handlers['hostUpdates.install']!({
            expectedVersion: '0.1.24',
            mode: 'when_idle',
          }),
        ),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_VERSION_CHANGED',
    );

    // 2. Force mode while busy rejects without confirmForce: true.
    await assert.rejects(
      () =>
        Promise.resolve(
          hostUpdates.handlers['hostUpdates.install']!({
            expectedVersion: '0.1.25',
            mode: 'now',
          }),
        ),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_FORCE_CONFIRM_REQUIRED',
    );

    // 3. when_idle while busy enters draining and pauses scheduler.
    activeTerminals = 1;
    browserTakeover = true;
    const drainRes = (await hostUpdates.handlers['hostUpdates.install']!({
      expectedVersion: '0.1.25',
      mode: 'when_idle',
      _deviceName: 'Owner iPhone',
    })) as { accepted: boolean; phase: string; state: RemoteHostUpdateState };
    assert.equal(drainRes.accepted, true);
    assert.equal(drainRes.phase, 'draining');
    assert.equal(schedulerPaused, true);
    assert.ok(drainRes.state.readiness.reasons.includes('active_runs'));
    assert.ok(drainRes.state.readiness.reasons.includes('active_terminals'));
    assert.ok(drainRes.state.readiness.reasons.includes('browser_takeover'));

    // 4. Cancelling pending drain resumes scheduler cleanly.
    const cancelRes = (await hostUpdates.handlers['hostUpdates.cancelPendingRestart']!({})) as {
      cancelled: boolean;
      state: RemoteHostUpdateState;
    };
    assert.equal(cancelRes.cancelled, true);
    assert.equal(schedulerPaused, false);
    assert.equal(cancelRes.state.pendingRestart, undefined);

    // 5. Start drain again, then clear blockers -> transitions to restarting, broadcasts host.restarting, and installs after delay.
    await hostUpdates.handlers['hostUpdates.install']!({
      expectedVersion: '0.1.25',
      mode: 'when_idle',
      _deviceName: 'Owner iPhone',
    });
    assert.equal(schedulerPaused, true);
    activeRuns = 0;
    activeTerminals = 0;
    browserTakeover = false;
    clock += 5_000;

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(restartingEvents.length, 1);
    assert.equal(restartingEvents[0]?.fromVersion, '0.1.24');
    assert.equal(restartingEvents[0]?.targetVersion, '0.1.25');
    assert.equal(restartingEvents[0]?.requestedByDeviceName, 'Owner iPhone');
    assert.equal(beforeInstallVersion, '0.1.25');
    assert.equal(quitCalled, 1);

    // 6. Once restarting/installing, cancelPendingRestart is rejected.
    assert.throws(
      () => hostUpdates.handlers['hostUpdates.cancelPendingRestart']!({}),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_ALREADY_RESTARTING',
    );

    hostUpdates.dispose();
    updater.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-RHU-6: resolveHostUpdateSupport classifies unsupported host installations and reconcilePreviousUpdateInstall reports succeeded upgrades', () => {
  assert.deepEqual(
    resolveHostUpdateSupport({
      isPackaged: false,
      updaterNativeSupported: false,
      platform: 'darwin',
      execPath: '/Users/dev/electron',
      env: {},
      blockerReasons: [],
    }),
    { nativeSupported: false, unsupportedReason: 'dev_build' },
  );

  assert.deepEqual(
    resolveHostUpdateSupport({
      isPackaged: true,
      updaterNativeSupported: true,
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      env: {},
      isMacCodeSigned: false,
      blockerReasons: [],
    }),
    { nativeSupported: false, unsupportedReason: 'unsigned_build' },
  );

  assert.deepEqual(
    resolveHostUpdateSupport({
      isPackaged: true,
      updaterNativeSupported: true,
      platform: 'darwin',
      execPath: '/opt/homebrew/Caskroom/tidehand/TideHand.app/Contents/MacOS/TideHand',
      env: {},
      isMacCodeSigned: true,
      blockerReasons: [],
    }),
    { nativeSupported: false, unsupportedReason: 'package_manager_managed' },
  );

  assert.deepEqual(
    resolveHostUpdateSupport({
      isPackaged: true,
      updaterNativeSupported: true,
      platform: 'darwin',
      execPath: '/Volumes/TideHand/TideHand.app/Contents/MacOS/TideHand',
      env: {},
      isMacCodeSigned: true,
      isMacApplicationsFolderOk: false,
      blockerReasons: ['move_to_applications_required'],
    }),
    { nativeSupported: true, unsupportedReason: 'move_to_applications_required' },
  );

  // Cold-start reconciliation reports succeededUpgrade when version advances.
  const dir = makeTempDir('tidehand-rhu-guard-');
  try {
    writeUpdateInstallRecord(dir, '0.1.24', '0.1.25', 1_000);
    const outcome = reconcilePreviousUpdateInstall(dir, '0.1.25', 2_000);
    assert.equal(outcome.failedVersion, null);
    assert.deepEqual(outcome.succeededUpgrade, {
      fromVersion: '0.1.24',
      targetVersion: '0.1.25',
      completedAt: 2_000,
    });

    // P1-6 regression: failed 0.1.25 marker is cleared after a later successful upgrade to 0.1.26.
    writeUpdateInstallRecord(dir, '0.1.24', '0.1.25', 3_000);
    const failedOnce = reconcilePreviousUpdateInstall(dir, '0.1.24', 4_000);
    assert.equal(failedOnce.failedVersion, '0.1.25');
    writeUpdateInstallRecord(dir, '0.1.24', '0.1.26', 5_000);
    const upgradedLater = reconcilePreviousUpdateInstall(dir, '0.1.26', 6_000);
    assert.equal(upgradedLater.failedVersion, null);
    assert.equal(upgradedLater.succeededUpgrade?.targetVersion, '0.1.26');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions (P0-1..P0-4, P1-1..P1-3, P2-3): delayed relaunch failure/fallback, confirmForce gate, superseding survival, event-bus fail-closed, and immediate download failure', async () => {
  const dir = makeTempDir('tidehand-rhu-cr-');
  const store = openWorkspace(dir);
  try {
    // 1. P1-1: event-bus fails closed when device capabilities are not set.
    const aclStore = createRemoteAclStore(store);
    const eventBus = createRemoteEventBus({ store, aclStore });
    const uncapEvents: RemoteMessage[] = [];
    const uncapSink = (m: RemoteMessage) => uncapEvents.push(m);
    eventBus.registerSink('dev-nocaps', uncapSink);
    eventBus.subscribe('dev-nocaps', uncapSink, ['host:status']);
    eventBus.emitHostUpdateState({
      currentVersion: '0.1.24',
      platform: 'darwin',
      channel: 'stable',
      status: 'up_to_date',
      nativeSupported: true,
      readiness: {
        safeToRestart: true,
        reasons: [],
        activeRunCount: 0,
        activeFileTransferCount: 0,
        activeRuntimeDownloadCount: 0,
        activeTerminalCount: 0,
        browserTakeoverActive: false,
      },
    });
    assert.equal(uncapEvents.length, 0, 'device without negotiated capabilities must not receive host.update_state');
    eventBus.close();

    // 2. P0-3 + P0-1: mode:'now' without confirmForce downgrades cleanly on busy, never force-kills in 400ms window,
    //    pauses scheduler during 400ms grace delay, and falls back to draining if blocked inside 400ms window.
    let activeRuns = 0;
    let schedulerPaused = false;
    let quitCalled = 0;
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((r) => {
      releaseDownload = r;
    });
    let nextCheckVer = '0.1.25';
    const updater = createUpdateService({
      store,
      currentVersion: '0.1.24',
      isPackaged: true,
      getActiveRunCount: () => activeRuns,
      isMacApplicationsFolderOk: () => true,
      openExternalUrl: async () => {},
      backend: {
        nativeInstallSupported: true,
        async check() {
          return { available: true, downloaded: false, release: { version: nextCheckVer } };
        },
        async download() {
          await downloadGate;
          return { release: { version: nextCheckVer } };
        },
        quitAndInstall() {
          quitCalled += 1;
        },
      },
    });
    // Turn off autoDownload so check stops at `available`.
    updater.handlers['updates.setPreferences']!({ autoDownload: false });
    await updater.checkForUpdates();
    assert.equal(updater.getState().status, 'available');

    const hostUpdates = createHostUpdateService({
      updater,
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      isMacCodeSigned: () => true,
      isMacApplicationsFolderOk: () => true,
      pauseScheduler: () => {
        schedulerPaused = true;
      },
      resumeScheduler: () => {
        schedulerPaused = false;
      },
      applyDelayMs: 30,
      drainPollMs: 20,
      drainQuietMs: 0,
    });

    // Install with mode:'now' (without confirmForce) while idle & status='available'.
    const installRes = (await hostUpdates.handlers['hostUpdates.install']!({
      expectedVersion: '0.1.25',
      mode: 'now',
    })) as { accepted: boolean; phase: string };
    assert.equal(installRes.accepted, true);
    assert.equal(installRes.phase, 'downloading');

    // Host becomes busy during download -> must downgrade to draining (never force-kill!).
    activeRuns = 1;
    releaseDownload();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hostUpdates.getState().pendingRestart?.phase, 'draining');
    assert.equal(hostUpdates.getState().pendingRestart?.mode, 'when_idle');
    assert.equal(hostUpdates.isSchedulerPausedForUpdate(), true);
    assert.equal(schedulerPaused, true);

    // P0-4: manual check while draining is rejected with UPDATE_DRAIN_IN_PROGRESS.
    await assert.rejects(
      () => Promise.resolve(hostUpdates.handlers['hostUpdates.check']!({})),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DRAIN_IN_PROGRESS',
    );

    // P0-4: background superseding does NOT kill draining plan prematurely.
    updater.applyNativeEvent('superseding', { version: '0.1.26' });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(hostUpdates.getState().pendingRestart?.phase, 'draining');
    assert.equal(schedulerPaused, true);
    // Restore downloaded 0.1.25, then clear runs to trigger 400ms relaunch window, then inject a run inside window -> falls back to draining without force-kill!
    updater.applyNativeEvent('downloaded', { version: '0.1.25' });
    activeRuns = 0;
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hostUpdates.getState().pendingRestart?.phase, 'restarting');
    assert.ok(hostUpdates.getState().pendingRestart?.restartingStartedAt);
    activeRuns = 2;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(quitCalled, 0, 'unconfirmed mode:now must NEVER force-kill new active runs inside 400ms delay');
    assert.equal(hostUpdates.getState().pendingRestart?.phase, 'draining');
    assert.equal(schedulerPaused, true);

    hostUpdates.dispose();
    updater.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHostUpdatesBridge avoids mutual recursion between updates.getState and hostUpdates.getState and syncs local when_idle drain', async () => {
  const dir = makeTempDir('tidehand-bridge-recursion-');
  const store = openWorkspace(dir);
  const prevAppImage = process.env.APPIMAGE;
  if (process.platform === 'linux' && !prevAppImage) {
    process.env.APPIMAGE = '/tmp/TideHand-test.AppImage';
  }
  try {
    let activeRuns = 1;
    let schedulerPaused = false;
    const bridge = createHostUpdatesBridge({
      store,
      currentVersion: '0.1.38',
      isPackaged: true,
      getLanguage: () => 'zh-CN',
      getActiveRunCount: () => activeRuns,
      getActiveFileTransferCount: () => 0,
      getActiveRuntimeDownloadCount: () => 0,
      isBrowserTakeoverActive: () => false,
      isRemoteInteractiveActive: () => false,
      updateBackend: makeFakeBackend({ nextVersion: '0.1.40' }),
      pauseScheduler: () => {
        schedulerPaused = true;
      },
      resumeScheduler: () => {
        schedulerPaused = false;
      },
      emitHostUpdateState: () => {},
      emitHostRestarting: () => {},
      onChange: () => {},
    });

    // Neither getter may recurse into the other.
    const initialUpdateState = bridge.updates.getState();
    const initialHostState = bridge.hostUpdates.getState();
    assert.equal(initialUpdateState.currentVersion, '0.1.38');
    assert.equal(initialHostState.currentVersion, '0.1.38');
    assert.equal(initialUpdateState.pendingRestart, undefined);

    bridge.updates.applyNativeEvent('downloaded', { version: '0.1.40', notes: 'Notes' });
    await bridge.updates.handlers['updates.scheduleInstallWhenIdle']!({ expectedVersion: '0.1.40' });
    assert.equal(schedulerPaused, true);
    assert.equal(bridge.updates.getState().pendingRestart?.phase, 'draining');
    assert.equal(bridge.hostUpdates.getState().pendingRestart?.phase, 'draining');

    await bridge.updates.handlers['updates.cancelScheduledInstall']!({});
    assert.equal(schedulerPaused, false);
    assert.equal(bridge.updates.getState().pendingRestart, undefined);
    activeRuns = 0;

    bridge.dispose();
  } finally {
    if (prevAppImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = prevAppImage;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-warm, tray and idle checks avoid readiness reads and download subscribers share snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100_000 });
  const sent: number[] = [];
  const dir = makeTempDir('tidehand-progress-');
  const store = openWorkspace(dir);
  let reads = 0;
  const signals: AbortSignal[] = [];
  const backend = makeFakeBackend({});
  const bridge = createHostUpdatesBridge({
    store,
    currentVersion: '0.1.45',
    isPackaged: true,
    getActiveRunCount: () => {
      reads++;
      return 0;
    },
    getActiveFileTransferCount: () => 0,
    getActiveRuntimeDownloadCount: () => 0,
    isBrowserTakeoverActive: () => false,
    isRemoteInteractiveActive: () => false,
    updateHooks: { prewarmBaseline: async (signal) => signals.push(signal) },
    updateBackend: {
      ...backend,
      async download(_config, progress) {
        assert.equal(signals[0]?.aborted, true);
        const before = reads;
        for (let i = 1; i <= 100; i++) {
          progress?.({ percent: i, transferredBytes: i, totalBytes: 100, bytesPerSecond: 100 });
        }
        assert.equal(reads, before);
        t.mock.timers.tick(250);
        assert.equal(reads, before + 1);
        t.mock.timers.tick(250);
        assert.equal(sent.at(-1), 100);
        progress?.({ percent: 0, transferredBytes: 0, totalBytes: 100, bytesPerSecond: 0, attempt: 2 });
        assert.equal(sent.at(-1), 0);
        progress?.({ percent: 1, transferredBytes: 1, totalBytes: 100, bytesPerSecond: 1, attempt: 2 });
        t.mock.timers.tick(250);
        t.mock.timers.tick(250);
        assert.equal(sent.at(-1), 1);
        return { release: { version: '0.1.46' } };
      },
    },
    pauseScheduler: () => {},
    resumeScheduler: () => {},
    emitHostUpdateState: (state) => {
      if (state.downloadProgress) sent.push(state.downloadProgress.percent);
    },
    emitHostRestarting: () => {},
    onChange: () => {},
  });
  try {
    await bridge.updates.handlers['updates.setPreferences']!({ autoCheck: false, autoInstallOnIdle: false });
    reads = 0;
    bridge.updates.startBackgroundPolling();
    t.mock.timers.tick(60_000);
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, false);
    assert.equal((await bridge.updates.maybeInstallOnIdle()).blockReason, 'disabled');
    assert.equal(bridge.getDownloadedVersion(), undefined);
    assert.equal(reads, 0);
    assert.equal((await bridge.updates.downloadAvailableUpdate()).status, 'downloaded');
    reads = 0;
    assert.equal(bridge.getDownloadedVersion(), '0.1.46');
    t.mock.timers.tick(500);
    assert.equal(reads, 0);
  } finally {
    bridge.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hostUpdates.pauseDownload and resumeDownload enforce Owner ACL, update paused state, and clear pending download drain plans', async () => {
  const dir = makeTempDir('tidehand-host-upd-pause-');
  const store = openWorkspace(dir);
  let releaseDownload: (() => void) | undefined;
  let rejectDownload: ((err: Error) => void) | undefined;
  let downloadAttempts = 0;

  const backend: UpdateBackend = {
    nativeInstallSupported: true,
    async check() {
      return { available: true, release: { version: '0.1.50', notes: 'Resumable host update' } };
    },
    async download(_cfg, onProgress) {
      downloadAttempts += 1;
      onProgress?.({ percent: 50, transferredBytes: 50, totalBytes: 100, bytesPerSecond: 10 });
      if (downloadAttempts === 1) {
        return await new Promise((res, rej) => {
          releaseDownload = () => res({ release: { version: '0.1.50', notes: 'Resumable host update' } });
          rejectDownload = rej;
        });
      }
      return { release: { version: '0.1.50', notes: 'Resumable host update' } };
    },
    pauseDownload() {
      rejectDownload?.(new HostError('UPDATE_DOWNLOAD_CANCELLED'));
      return { transferredBytes: 50, totalBytes: 100, percent: 50, pausedByUser: true, pausedReason: 'user' };
    },
    inspectPausedDownload() {
      return downloadAttempts === 1
        ? { transferredBytes: 50, totalBytes: 100, percent: 50, pausedByUser: true, pausedReason: 'user' }
        : null;
    },
    quitAndInstall() {},
  };

  const updater = createUpdateService({
    store,
    currentVersion: '0.1.49',
    isPackaged: true,
    getActiveRunCount: () => 0,
    openExternalUrl: async () => {},
    backend,
  });
  await updater.handlers['updates.setPreferences']!({ autoDownload: false });
  await updater.checkForUpdates();

  const hostUpdates = createHostUpdateService({
    updater,
    isPackaged: true,
    platform: 'darwin',
    execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
    isMacCodeSigned: () => true,
    isMacApplicationsFolderOk: () => true,
  });
  try {
    // Chain install while not downloaded enters pending downloading phase.
    const installRes = (await hostUpdates.handlers['hostUpdates.install']!({
      expectedVersion: '0.1.50',
      mode: 'when_idle',
    })) as { accepted: boolean; phase: string };
    assert.equal(installRes.accepted, true);
    assert.equal(installRes.phase, 'downloading');

    // Remote Owner pause stops download and clears pending download-then-install plan.
    await hostUpdates.handlers['hostUpdates.pauseDownload']!({});
    await new Promise((r) => setTimeout(r, 15));
    const pausedState = hostUpdates.getState();
    assert.equal(pausedState.status, 'paused');
    assert.equal(pausedState.pendingRestart, undefined);
    assert.equal(pausedState.lastOutcome?.errorCode, 'UPDATE_DOWNLOAD_PAUSED');

    // Remote Owner resume completes the download cleanly.
    await hostUpdates.handlers['hostUpdates.resumeDownload']!({});
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hostUpdates.getState().status, 'downloaded');
    assert.equal(downloadAttempts, 2);
    void releaseDownload;
  } finally {
    hostUpdates.dispose();
    updater.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
