import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileUsageQuotasRequest, MobileUsageQuotasResult } from '../bots/controlAndInsightsStore';
import { createDemoRpcHandle } from '../demo/demoEngine';
import {
  createMobileQuotaController,
  MOBILE_QUOTA_FOREGROUND_REFRESH_MS,
  type MobileQuotaStateSnapshot,
} from './quotaRefreshState';

function makeOwnerQuotas(
  overrides?: Partial<Extract<MobileUsageQuotasResult, { scope: 'owner' }>['connections'][number]>,
): MobileUsageQuotasResult {
  return {
    scope: 'owner',
    connections: [
      {
        connectionId: 'c-codex',
        connectionName: 'OpenAI · Codex',
        harness: 'codex',
        reportsQuota: true,
        observedAt: 1_000_000,
        stale: true,
        windows: [{ label: '5h', remaining: 82 }],
        ...overrides,
      },
    ],
  };
}

test('createMobileQuotaController performs cache -> ifStale two-phase load and settles refreshing cleanly', async () => {
  const requests: MobileUsageQuotasRequest[] = [];
  const snapshots: MobileQuotaStateSnapshot[] = [];
  let clock = 1_000_000;

  const controller = createMobileQuotaController({
    now: () => clock,
    fetchQuotas: async (req) => {
      requests.push(req);
      if (typeof req === 'object' && req.refreshIfStale) {
        return makeOwnerQuotas({ stale: false, observedAt: clock, windows: [{ label: '5h', remaining: 75 }] });
      }
      return makeOwnerQuotas({ stale: true, observedAt: clock - 600_000, windows: [{ label: '5h', remaining: 82 }] });
    },
    formatError: () => 'err',
    onChange: (snap) => snapshots.push(snap),
  });

  await controller.load('cache');

  assert.deepEqual(requests, [{ forceRefresh: false }, { refreshIfStale: true }]);
  assert.equal(controller.getState().refreshing, false);
  const owner = controller.getState().quotas;
  assert.equal(owner?.scope, 'owner');
  if (owner?.scope === 'owner') {
    assert.equal(owner.connections[0]?.windows[0]?.remaining, 75);
    assert.equal(owner.connections[0]?.stale, false);
  }
  assert.ok(snapshots.some((s) => s.refreshing === true));
  assert.equal(snapshots[snapshots.length - 1]?.refreshing, false);
});

test('all-fresh cache stamps lastAutoRefreshAt so immediate foreground resume does not falsely re-probe', async () => {
  const requests: MobileUsageQuotasRequest[] = [];
  let clock = 2_000_000;

  const controller = createMobileQuotaController({
    now: () => clock,
    fetchQuotas: async (req) => {
      requests.push(req);
      return makeOwnerQuotas({ stale: false, observedAt: clock });
    },
    formatError: () => 'err',
    onChange: () => {},
  });

  await controller.load('cache');
  assert.deepEqual(requests, [{ forceRefresh: false }]);

  // Immediate iOS Control Center / Face ID resume (5s later) must NOT trigger ifStale.
  clock += 5_000;
  await controller.onForegroundResume();
  assert.equal(requests.length, 1);

  // After full 5m window elapses, foreground resume triggers ifStale once.
  clock += MOBILE_QUOTA_FOREGROUND_REFRESH_MS;
  await controller.onForegroundResume();
  assert.deepEqual(requests, [{ forceRefresh: false }, { refreshIfStale: true }]);
});

test('non-owner member scope skips foreground resume quota probing', async () => {
  const requests: MobileUsageQuotasRequest[] = [];
  let clock = 3_000_000;

  const controller = createMobileQuotaController({
    now: () => clock,
    fetchQuotas: async (req) => {
      requests.push(req);
      return {
        scope: 'member',
        principalId: 'alice',
        displayName: 'Alice',
        dailyTokensUsed: 500,
        dailyTokenLimit: 5000,
        monthlyUsdSpent: 0.2,
        monthlyUsdSoftCap: null,
        monthlyUsdHardCap: null,
      };
    },
    formatError: () => 'err',
    onChange: () => {},
  });

  await controller.load('cache');
  clock += MOBILE_QUOTA_FOREGROUND_REFRESH_MS + 10_000;
  await controller.onForegroundResume();
  assert.deepEqual(requests, [{ forceRefresh: false }]);
  assert.equal(controller.getState().refreshing, false);
});

test('passive cache read never preempts an in-flight force probe and offline->reconnect recovers cleanly', async () => {
  let resolveForce: ((val: MobileUsageQuotasResult) => void) | undefined;
  const requests: MobileUsageQuotasRequest[] = [];
  let clock = 4_000_000;

  const controller = createMobileQuotaController({
    now: () => clock,
    fetchQuotas: (req) => {
      requests.push(req);
      if (typeof req === 'object' && req.forceRefresh) {
        return new Promise((resolve) => {
          resolveForce = resolve;
        });
      }
      return Promise.resolve(makeOwnerQuotas({ stale: false, observedAt: clock }));
    },
    formatError: () => 'err',
    onChange: () => {},
  });

  const forcePromise = controller.load('force');
  assert.equal(controller.getState().refreshing, true);
  assert.equal(controller.isActiveProbeInFlight(), true);

  // Passive cache call while force probe is in-flight is ignored instead of preempting or stalling refreshing.
  await controller.load('cache');
  assert.equal(requests.length, 1);

  resolveForce!(makeOwnerQuotas({ stale: false, observedAt: clock, windows: [{ label: '5h', remaining: 91 }] }));
  await forcePromise;
  assert.equal(controller.getState().refreshing, false);
  assert.equal(controller.isActiveProbeInFlight(), false);

  // Offline preserves cached quotas; reconnect resets throttle and reloads cache immediately.
  controller.onOffline();
  assert.ok(controller.getState().quotas);
  await controller.onReconnect();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { forceRefresh: false });
});

test('fresh balance-only owner quotas skip redundant refreshIfStale on cache load and brief foreground resume', async () => {
  const requests: MobileUsageQuotasRequest[] = [];
  let clock = 5_000_000;
  const freshBalanceQuotas: MobileUsageQuotasResult = {
    scope: 'owner',
    connections: [
      {
        connectionId: 'c-ds',
        connectionName: 'DeepSeek',
        harness: 'pi',
        reportsQuota: true,
        observedAt: clock - 10_000,
        stale: false,
        credits: true,
        blocked: false,
        windows: [],
        balances: [{ currency: 'CNY', amount: 42.5, toppedUp: 32.5, granted: 10 }],
      },
    ],
  };

  const controller = createMobileQuotaController({
    now: () => clock,
    fetchQuotas: async (req) => {
      requests.push(req);
      return freshBalanceQuotas;
    },
    formatError: () => 'err',
    onChange: () => {},
  });

  await controller.load('cache');
  assert.deepEqual(requests, [{ forceRefresh: false }]);
  assert.equal(controller.getState().refreshing, false);

  // Brief foreground resume (e.g. Control Center / Face ID) must stay throttled.
  clock += 30_000;
  await controller.onForegroundResume();
  assert.deepEqual(requests, [{ forceRefresh: false }]);
});

test('demoEngine returns populated usage.quotas and updates observedAt on forceRefresh', async () => {
  const handle = createDemoRpcHandle('zh-CN');
  const initial = await handle.rpc.invoke<MobileUsageQuotasResult>('usage.quotas', { forceRefresh: false });
  assert.equal(initial.scope, 'owner');
  if (initial.scope === 'owner') {
    assert.ok(initial.connections.length >= 2);
    const prevObservedAt = initial.connections[0]!.observedAt ?? 0;
    const refreshed = await handle.rpc.invoke<MobileUsageQuotasResult>('usage.quotas', { forceRefresh: true });
    assert.equal(refreshed.scope, 'owner');
    if (refreshed.scope === 'owner') {
      assert.ok((refreshed.connections[0]!.observedAt ?? 0) >= prevObservedAt);
      assert.equal(refreshed.connections[0]!.stale, false);
    }
  }
});
