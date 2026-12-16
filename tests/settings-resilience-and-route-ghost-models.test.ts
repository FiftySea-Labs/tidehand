import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSettingsOverviewService } from '../src/main/core/settings-overview';
import { createActions } from '../src/main/desktop/actions';
import { isScopeExportAllowed } from '../src/main/diagnostics/allowlist';
import { createModels } from '../src/main/models';
import type { RuntimeManager } from '../src/main/models/runtimes/manager';
import { createRuntimeUpdateService } from '../src/main/models/runtimes/update-service';
import type { Secrets } from '../src/main/models/types';
import type { MacosNativePermissionsAddon } from '../src/main/platform/system-permissions/macos-native-bridge';
import { createSystemPermissionsService } from '../src/main/platform/system-permissions/service';
import { openWorkspace } from '../src/main/storage/sqlite';
import { stabilizeQueryData } from '../src/renderer/app/query-stabilizer';
import type { SettingsOverviewSnapshot } from '../src/shared/settings-overview';

function makeSecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async isAvailable() {
      return true;
    },
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
    async remove(id: string) {
      map.delete(id);
    },
  };
}

function makeStubRuntimeManager(): RuntimeManager {
  return {
    status: () => ({ phase: 'idle' }),
    invalidate: () => {},
    readActiveManaged: async () => undefined,
    prepare: async () => ({ path: '', version: '0.0.0', source: 'managed' }),
    installDynamic: async () => ({ path: '', version: '0.0.0', source: 'managed' }),
    restorePinned: async () => ({ path: '', version: '0.0.0', source: 'managed' }),
  } as unknown as RuntimeManager;
}

test('models.list omits models of soft-deleted connections while preserving removed connection metadata for historical routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-route-ghost-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  try {
    const models = createModels(store, makeSecrets(), {
      dataRoot: dir,
      runtimes: {
        pi: {
          tools: true,
          async catalog() {
            return [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat', tools: true }];
          },
          async run() {
            return { text: 'OK' };
          },
        },
      },
    });

    const first = (await models.handlers['models.saveConnection']({
      kind: 'pi',
      presetId: 'deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
      apiKey: 'sk-old',
      configuredModels: true,
      models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
    })) as { id: string; version: number };

    const route = (await models.handlers['models.saveRoute']({
      kind: 'modelRoute',
      name: 'DeepSeek Route',
      strategy: 'order',
      autoFallback: true,
      candidates: [{ connectionId: first.id, modelId: 'deepseek-chat', enabled: true }],
    })) as { id: string; version: number };

    // Delete the routed DeepSeek connection (ignoring warning) and re-add a new DeepSeek connection.
    await models.handlers['models.disconnect']({
      id: first.id,
      connectionId: first.id,
      expectedVersion: first.version,
      remove: true,
    });

    const second = (await models.handlers['models.saveConnection']({
      kind: 'pi',
      presetId: 'deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
      apiKey: 'sk-new',
      configuredModels: true,
      models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
    })) as { id: string; version: number };

    const directory = models.handlers['models.list']({}) as {
      connections: Array<{ id: string; name: string; removed?: boolean }>;
      models: Array<{ id: string; connectionId: string; modelKey: string }>;
    };

    // Historical connection entry remains present with `removed: true` so route views can show its name.
    const removedConn = directory.connections.find((c) => c.id === first.id);
    assert.equal(removedConn?.removed, true);
    assert.equal(removedConn?.name, 'DeepSeek');

    // Only the newly created active connection's model is advertised in `models`.
    const deepseekModels = directory.models.filter((m) => m.id === 'deepseek-chat');
    assert.equal(deepseekModels.length, 1);
    assert.equal(deepseekModels[0]?.connectionId, second.id);

    // Updating the route with the active connection's candidate succeeds cleanly without MODEL_CONNECTION_MISSING.
    const updatedRoute = (await models.handlers['models.saveRoute']({
      id: route.id,
      expectedVersion: route.version,
      kind: 'modelRoute',
      name: 'DeepSeek Route',
      strategy: 'order',
      autoFallback: true,
      candidates: [{ connectionId: second.id, modelId: 'deepseek-chat', enabled: true }],
    })) as { id: string; candidates: Array<{ connectionId: string; modelId?: string }> };

    assert.equal(updatedRoute.candidates.length, 1);
    assert.equal(updatedRoute.candidates[0]?.connectionId, second.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stabilizeQueryData distinguishes same modelId across distinct connections and handles duplicate keys safely', () => {
  const prev = {
    models: [
      { id: 'deepseek-chat', connectionId: 'conn-1', modelKey: 'conn-1/deepseek-chat', name: 'Old DS' },
      { id: 'deepseek-chat', connectionId: 'conn-2', modelKey: 'conn-2/deepseek-chat', name: 'New DS' },
    ],
  };
  const next = {
    models: [
      { id: 'deepseek-chat', connectionId: 'conn-1', modelKey: 'conn-1/deepseek-chat', name: 'Old DS' },
      { id: 'deepseek-chat', connectionId: 'conn-2', modelKey: 'conn-2/deepseek-chat', name: 'New DS' },
    ],
  };

  const stabilized = stabilizeQueryData(prev, next);
  assert.equal(stabilized, prev);
  assert.equal(stabilized.models[0], prev.models[0]);
  assert.equal(stabilized.models[1], prev.models[1]);

  // Changing only conn-2 preserves conn-1 identity without aliasing.
  const nextUpdated = {
    models: [
      { id: 'deepseek-chat', connectionId: 'conn-1', modelKey: 'conn-1/deepseek-chat', name: 'Old DS' },
      { id: 'deepseek-chat', connectionId: 'conn-2', modelKey: 'conn-2/deepseek-chat', name: 'New DS v2' },
    ],
  };
  const updated = stabilizeQueryData(prev, nextUpdated);
  assert.equal(updated.models[0], prev.models[0]);
  assert.notEqual(updated.models[1], prev.models[1]);
  assert.equal(updated.models[1]?.name, 'New DS v2');

  // Multi-account pooled providers share the exact same `modelKey` across connections;
  // `(connectionId, id)` keeps each row's object identity stable across insertions/reorders.
  const pooledPrev = [
    { id: 'gpt-5.4', connectionId: 'codex-1', modelKey: 'openai/gpt-5.4', name: 'GPT-5.4' },
    { id: 'gpt-5.4', connectionId: 'codex-2', modelKey: 'openai/gpt-5.4', name: 'GPT-5.4' },
  ];
  const pooledNext = [
    { id: 'gpt-5.3', connectionId: 'codex-0', modelKey: 'openai/gpt-5.3', name: 'GPT-5.3' },
    { id: 'gpt-5.4', connectionId: 'codex-2', modelKey: 'openai/gpt-5.4', name: 'GPT-5.4' },
    { id: 'gpt-5.4', connectionId: 'codex-1', modelKey: 'openai/gpt-5.4', name: 'GPT-5.4' },
  ];
  const pooledRes = stabilizeQueryData(pooledPrev, pooledNext);
  assert.equal(pooledRes[1], pooledPrev[1]);
  assert.equal(pooledRes[2], pooledPrev[0]);

  // Ambiguous duplicate keys across `prev` or `next` never alias two result entries onto one object reference.
  const dupPrev = [
    { id: 'dup', label: 'A' },
    { id: 'dup', label: 'B' },
  ];
  const dupNext = [
    { id: 'dup', label: 'A' },
    { id: 'dup', label: 'B' },
  ];
  const dupResult = stabilizeQueryData(dupPrev, dupNext);
  assert.equal(dupResult, dupPrev);
  assert.equal(dupResult[0]?.label, 'A');
  assert.equal(dupResult[1]?.label, 'B');

  const nextDupPrev = [{ id: 'a', label: 'A' }];
  const nextDupNext = [
    { id: 'a', label: 'A' },
    { id: 'a', label: 'A' },
  ];
  const nextDupResult = stabilizeQueryData(nextDupPrev, nextDupNext);
  assert.equal(nextDupResult.length, 2);
  assert.notEqual(nextDupResult[0], nextDupResult[1]);
});

test('RuntimeUpdateService coalesces concurrent non-forced local probes onto a single probe per runtime ID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-runtime-coalesce-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  try {
    const probeCounts = new Map<string, number>();
    const svc = createRuntimeUpdateService({
      store,
      dataRoot: dir,
      managed: makeStubRuntimeManager(),
      startScheduler: false,
      probeLocalTool: async (id) => {
        probeCounts.set(id, (probeCounts.get(id) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { path: `/usr/local/bin/${id}`, version: '1.2.3', source: 'local' };
      },
    });

    const [a, b, c] = await Promise.all([
      svc.inventory({ ids: ['codex', 'claude'], checkUpdates: false }),
      svc.inventory({ ids: ['codex', 'claude'], checkUpdates: false }),
      svc.inventory({ ids: ['codex', 'claude'], checkUpdates: false }),
    ]);

    assert.equal(probeCounts.get('codex'), 1);
    assert.equal(probeCounts.get('claude'), 1);
    assert.equal(a.tools.length, 2);
    assert.equal(b.tools.length, 2);
    assert.equal(c.tools.length, 2);
    svc.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeUpdateService guards force-probe cache against stale writes and releases inflight map after errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-runtime-epoch-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  try {
    let releaseSlow!: () => void;
    let call = 0;
    const svc = createRuntimeUpdateService({
      store,
      dataRoot: dir,
      managed: makeStubRuntimeManager(),
      startScheduler: false,
      probeLocalTool: async (id) => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          return { path: `/usr/local/bin/${id}`, version: '1.0.0', source: 'local' };
        }
        if (call === 2) {
          return { path: `/usr/local/bin/${id}`, version: '2.0.0', source: 'local' };
        }
        if (call === 3) {
          throw new Error('transient probe error');
        }
        return { path: `/usr/local/bin/${id}`, version: '3.0.0', source: 'local' };
      },
    });

    // 1. Slow non-forced probe starts, then a newer force:true probe completes first.
    const slowPromise = svc.inventory({ ids: ['codex'], checkUpdates: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const forced = await svc.inventory({ ids: ['codex'], checkUpdates: false, force: true });
    assert.equal(forced.tools[0]?.installedVersion, '2.0.0');

    // Once the older slow probe settles, cache must still retain 2.0.0 (never regressed to 1.0.0).
    releaseSlow();
    await slowPromise;
    const afterSlow = await svc.inventory({ ids: ['codex'], checkUpdates: false });
    assert.equal(afterSlow.tools[0]?.installedVersion, '2.0.0');

    // 2. A failing forced probe releases inflightLocalProbes so a subsequent forced retry succeeds.
    await assert.rejects(() => svc.inventory({ ids: ['codex'], checkUpdates: false, force: true }), /transient probe/);
    const recovered = await svc.inventory({ ids: ['codex'], checkUpdates: false, force: true });
    assert.equal(recovered.tools[0]?.installedVersion, '3.0.0');
    svc.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.getOverview bounds hung async domain readers and returns remaining domains cleanly', async () => {
  const warnings: Array<{ domain: string; message: string }> = [];
  const svc = createSettingsOverviewService({
    domainTimeoutMs: 50,
    getModelsDirectory: () => ({
      connections: [{ id: 'c1', name: 'DeepSeek', kind: 'pi', enabled: true, hasCredential: true }],
      models: [{ id: 'deepseek-chat', connectionId: 'c1', available: true }],
      routes: [],
    }),
    getRuntimesInventory: () => new Promise(() => {}),
    getSystemPermissions: () => new Promise(() => {}),
    getBots: () => [{ id: 'b1', name: 'Assistant', archived: false }],
    onWarn: (domain, error) => {
      warnings.push({ domain, message: error instanceof Error ? error.message : String(error) });
    },
  });

  const startedAt = Date.now();
  const snap = (await svc.handlers['settings.getOverview']({ includeUsage7d: false })) as SettingsOverviewSnapshot;
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1_000, `Expected overview to time out quickly, took ${elapsedMs}ms`);
  assert.equal(snap.models.activeConnectionsCount, 1);
  assert.equal(snap.workspace.activeBotsCount, 1);
  assert.deepEqual(warnings.map((w) => w.domain).sort(), ['runtimes', 'systemPermissions']);
  assert.ok(warnings.every((w) => w.message.includes('timed out')));
});

test('systemPermissions bounds stalled and sync-throwing native getNotificationStatus in both snapshot and request flows', async () => {
  const timeouts: number[] = [];
  const hangingAddon: MacosNativePermissionsAddon = {
    getNotificationStatus: () => new Promise(() => {}),
    requestNotificationAccess: async () => 'denied',
    getEventStoreStatus: () => 'not-determined',
    requestEventStoreAccess: async () => 'denied',
    getContactsStatus: () => 'not-determined',
    requestContactsAccess: async () => 'denied',
    getAutomationStatus: () => 'not-determined',
    requestAutomationAccess: async () => 'denied',
    getFullDiskAccessStatus: () => 'granted',
    getScreenRecordingStatus: () => 'granted',
    requestScreenRecordingAccess: () => true,
    getAccessibilityStatus: () => 'granted',
    promptAccessibilityAccess: () => true,
  };

  const service = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: hangingAddon,
    notificationStatusTimeoutMs: 40,
    onNotificationProbeTimeout: (ms) => timeouts.push(ms),
    localNetworkProbe: { probe: async () => 'granted' },
    probeMicPermission: () => 'granted',
    openExternalUrl: async () => {},
  });

  const startedAt = Date.now();
  const snap = await service.getSnapshot();
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1_000, `Expected permission snapshot to return quickly, took ${elapsedMs}ms`);
  const notif = snap.items.find((item) => item.id === 'notifications');
  assert.equal(notif?.status, 'unsupported');
  assert.equal(timeouts.length, 1);

  // requestPermission('notifications') also uses bounded status probe and never hangs.
  const reqStartedAt = Date.now();
  const reqResult = await service.requestPermission('notifications');
  assert.ok(Date.now() - reqStartedAt < 1_000);
  assert.equal(reqResult.status, 'not-determined');
  assert.equal(timeouts.length, 2);

  // Synchronous throw from native bridge is caught cleanly without rejecting getSnapshot().
  const throwingService = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: {
      ...hangingAddon,
      getNotificationStatus: () => {
        throw new Error('native bridge sync fault');
      },
    },
    notificationStatusTimeoutMs: 40,
    localNetworkProbe: { probe: async () => 'granted' },
    probeMicPermission: () => 'granted',
  });
  const throwSnap = await throwingService.getSnapshot();
  assert.equal(throwSnap.items.find((item) => item.id === 'notifications')?.status, 'unsupported');
});

test('diagnostics allowlist preserves r:section-error-boundary and settings-overview, and actions watchdog skips dialogs & long-running actions', async () => {
  assert.equal(isScopeExportAllowed('r:section-error-boundary'), true);
  assert.equal(isScopeExportAllowed('settings-overview'), true);
  assert.equal(isScopeExportAllowed('r:console'), false);

  const warns: Array<{ msg: string; data?: Record<string, unknown>; ctx?: Record<string, unknown> }> = [];
  let releasePending!: () => void;
  let releaseDialog!: () => void;
  let releaseLong!: () => void;
  const invoke = createActions(
    {
      'test.fast': () => ({ ok: true }),
      'test.hang': () =>
        new Promise((resolve) => {
          releasePending = () => resolve({ done: true });
        }),
      'files.select': () =>
        new Promise((resolve) => {
          releaseDialog = () => resolve(['/tmp/picked.txt']);
        }),
      'models.updateRuntime': () =>
        new Promise((resolve) => {
          releaseLong = () => resolve({ updated: true });
        }),
    },
    {
      stuckActionMs: 40,
      longRunningStuckActionMs: 250,
      logger: {
        warn: (msg, data, ctx) => {
          warns.push({
            msg,
            data: data as Record<string, unknown> | undefined,
            ctx: ctx as Record<string, unknown> | undefined,
          });
        },
        error: () => {},
        trace: () => {},
      },
    },
  );

  // Fast action emits no stuck warning.
  const fastRes = await invoke('test.fast', {});
  assert.equal(fastRes.ok, true);
  assert.equal(warns.length, 0);

  // Interactive native dialog & long-running runtime download do not false-alarm at standard stuckActionMs.
  const dialogPromise = invoke('files.select', {});
  const longPromise = invoke('models.updateRuntime', {});
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(
    warns.some((w) => w.ctx?.errRef === 'ipc/STUCK_PENDING'),
    false,
    `Expected no false-positive ipc/STUCK_PENDING for dialogs/long-running actions, saw: ${JSON.stringify(warns)}`,
  );
  releaseDialog();
  releaseLong();
  await Promise.all([dialogPromise, longPromise]);

  // Normal hung action emits an `ipc/STUCK_PENDING` warning before it settles.
  const hangPromise = invoke('test.hang', {});
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.ok(
    warns.some((w) => w.msg.includes('IPC action still pending: test.hang') && w.ctx?.errRef === 'ipc/STUCK_PENDING'),
    `Expected ipc/STUCK_PENDING warning, saw: ${JSON.stringify(warns)}`,
  );

  releasePending();
  const hangRes = await hangPromise;
  assert.equal(hangRes.ok, true);
});
