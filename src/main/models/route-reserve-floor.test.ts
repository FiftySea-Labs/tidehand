import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type ModelSelection } from '../../shared/host';
import {
  RECOMMENDED_ROUTE_RESERVE_PERCENT,
  ROUTE_RESERVE_PERCENTS,
  sanitizeRouteReservePercent,
} from '../../shared/model-routing';
import { classifyImFailure } from '../channels/offline-error-helpers';
import { openWorkspace } from '../storage/sqlite';
import { buildDispatchExhaustedError } from './dispatch-handoff';
import { modelRoutes } from './provider-pools';
import { routeSettings } from './route-settings';
import { candidateSummary, resolve, TABLE, writeQuota } from './routes';
import { evaluateQuotaReserve, quotaMetrics } from './strategy';
import type { Connection, Model, Route } from './types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedConnectionAndModel(
  store: ReturnType<typeof openWorkspace>,
  params: {
    id: string;
    name: string;
    kind: Connection['kind'];
    authMode: Connection['authMode'];
    modelId: string;
    modelKey: string;
    presetId?: string;
    baseUrl?: string;
    allowCredits?: boolean;
    accountFingerprint?: string;
    createdAt?: number;
  },
): { connection: Connection; model: Model } {
  const connection: Connection = {
    id: params.id,
    version: 1,
    name: params.name,
    kind: params.kind,
    authMode: params.authMode,
    poolMode: 'pooled',
    acceptTasks: true,
    enabled: true,
    identityEpoch: 1,
    createdAt: params.createdAt ?? 1,
    ...(params.presetId ? { presetId: params.presetId } : {}),
    ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
    ...(params.allowCredits !== undefined ? { allowCredits: params.allowCredits } : {}),
    ...(params.accountFingerprint ? { accountFingerprint: params.accountFingerprint } : {}),
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  const model: Model = {
    id: `${params.id}:${params.modelId}`,
    connectionId: params.id,
    identityEpoch: 1,
    modelId: params.modelId,
    modelKey: params.modelKey,
    name: params.modelId,
    source: 'catalog',
    available: true,
    verified: true,
    configured: true,
    tools: true,
    efforts: [],
    contextWindow: 128_000,
  };
  store.put<Connection>(TABLE.connection, connection);
  store.put<Model>(TABLE.model, model);
  return { connection, model };
}

test('sanitizeRouteReservePercent normalizes valid presets, clears 0/null/undefined, and rejects out-of-range values', () => {
  assert.deepEqual([...ROUTE_RESERVE_PERCENTS], [10, 15, 20, 25, 30]);
  assert.equal(RECOMMENDED_ROUTE_RESERVE_PERCENT, 10);
  assert.equal(sanitizeRouteReservePercent(undefined), undefined);
  assert.equal(sanitizeRouteReservePercent(null), undefined);
  assert.equal(sanitizeRouteReservePercent(0), undefined);
  assert.equal(sanitizeRouteReservePercent(1), 1);
  assert.equal(sanitizeRouteReservePercent(10), 10);
  assert.equal(sanitizeRouteReservePercent(99), 99);
  assert.equal(sanitizeRouteReservePercent(-1), undefined);
  assert.equal(sanitizeRouteReservePercent(100), undefined);
  assert.equal(sanitizeRouteReservePercent(10.5), undefined);
  assert.equal(sanitizeRouteReservePercent('10'), undefined);
  assert.equal(sanitizeRouteReservePercent(Number.NaN), undefined);
});

test('route-settings validates, persists, retains, and clears reservePercent on custom routes and automatic account pools', () => {
  const dir = makeTempDir('th-reserve-settings-');
  try {
    const store = openWorkspace(dir);
    seedConnectionAndModel(store, {
      id: 'codex-1',
      name: 'Codex One',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      accountFingerprint: 'acct-1',
      createdAt: 1,
    });
    seedConnectionAndModel(store, {
      id: 'codex-2',
      name: 'Codex Two',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      accountFingerprint: 'acct-2',
      createdAt: 2,
    });

    const handlers = routeSettings(store, {
      validateModel: () => {},
      defaultSelection: () => undefined,
      impact: () => [],
    });

    // Reject invalid reserve values.
    for (const invalid of [-5, 100, 12.5, '15', true]) {
      assert.throws(
        () =>
          handlers['models.saveRoute']({
            kind: 'modelRoute',
            name: 'Invalid reserve',
            strategy: 'order',
            reservePercent: invalid,
            candidates: [{ connectionId: 'codex-1', modelId: 'gpt-5', enabled: true }],
          }),
        (err: unknown) => err instanceof HostError && err.code === 'MODEL_ROUTE_RESERVE_INVALID',
      );
    }

    // Save with reservePercent = 15.
    const created = handlers['models.saveRoute']({
      kind: 'modelRoute',
      name: 'Reserved route',
      strategy: 'order',
      reservePercent: 15,
      candidates: [
        { connectionId: 'codex-1', modelId: 'gpt-5', enabled: true },
        { connectionId: 'codex-2', modelId: 'gpt-5', enabled: true },
      ],
    }) as Route;
    assert.equal(created.reservePercent, 15);

    // Omitting reservePercent retains existing value.
    const retained = handlers['models.saveRoute']({
      id: created.id,
      expectedVersion: created.version,
      name: 'Reserved route updated',
    }) as Route;
    assert.equal(retained.reservePercent, 15);

    // Setting 0 clears reservePercent.
    const clearedByZero = handlers['models.saveRoute']({
      id: retained.id,
      expectedVersion: retained.version,
      reservePercent: 0,
    }) as Route;
    assert.equal(clearedByZero.reservePercent, undefined);

    // Re-set to 25 and clear with null.
    const setAgain = handlers['models.saveRoute']({
      id: clearedByZero.id,
      expectedVersion: clearedByZero.version,
      reservePercent: 25,
    }) as Route;
    assert.equal(setAgain.reservePercent, 25);
    const clearedByNull = handlers['models.saveRoute']({
      id: setAgain.id,
      expectedVersion: setAgain.version,
      reservePercent: null,
    }) as Route;
    assert.equal(clearedByNull.reservePercent, undefined);

    // Automatic accountPool preserves reservePercent when synthesized by modelRoutes().
    const autoAccountPool = modelRoutes(store).find((route) => route.automatic && route.accountPool);
    assert.ok(autoAccountPool, 'expected synthesized automatic account pool');
    const savedPool = handlers['models.saveRoute']({
      id: autoAccountPool.id,
      expectedVersion: autoAccountPool.version,
      reservePercent: 20,
    }) as Route;
    assert.equal(savedPool.reservePercent, 20);
    const reloadedPool = modelRoutes(store).find((route) => route.id === autoAccountPool.id);
    assert.equal(reloadedPool?.reservePercent, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateQuotaReserve and quotaMetrics evaluate active model-scoped windows without affecting PAYG sources', () => {
  const now = 2_000_000_000_000;
  // PAYG / no quota windows is never blocked by reserve.
  assert.deepEqual(evaluateQuotaReserve(undefined, now, 'gpt-5', 20), { belowReserve: false });
  assert.deepEqual(evaluateQuotaReserve({ windows: [], credits: false, observedAt: now }, now, 'gpt-5', 20), {
    belowReserve: false,
  });

  // Model-scoped windows: gemini window at 5% does not trigger reserve for claude model.
  const multiPoolQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 5, resetsAt: now + 60_000, pool: 'gemini' as const },
      { remaining: 40, resetsAt: now + 120_000, pool: 'claude_gpt' as const },
    ],
  };
  assert.equal(evaluateQuotaReserve(multiPoolQuota, now, 'claude-sonnet-4', 10).belowReserve, false);
  const geminiReserve = evaluateQuotaReserve(multiPoolQuota, now, 'gemini-2.5-pro', 10);
  assert.equal(geminiReserve.belowReserve, true);
  assert.equal(geminiReserve.retryAt, now + 60_000);

  // Multiple breaching active windows take the maximum resetsAt; expired windows are ignored.
  const dualWindowQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 8, resetsAt: now + 30_000, minutes: 300 },
      { remaining: 10, resetsAt: now + 90_000, minutes: 10_080 },
      { remaining: 0, resetsAt: now - 1_000, minutes: 60 },
    ],
  };
  const metrics = quotaMetrics(dualWindowQuota, now, 'gpt-5', 10);
  assert.equal(metrics.blocked, false);
  assert.equal(metrics.belowReserve, true);
  assert.equal(metrics.reserveRetryAt, now + 90_000);
});

test('resolve() skips below-reserve subscription candidates to eligible or PAYG fallback and prevents paid credit bypass', () => {
  const dir = makeTempDir('th-reserve-resolve-');
  try {
    const store = openWorkspace(dir);
    const now = Date.now();
    const resetAt = now + 30 * 60_000;

    const { connection: sub1 } = seedConnectionAndModel(store, {
      id: 'sub-1',
      name: 'Sub One',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      allowCredits: true,
      createdAt: 1,
    });
    const { connection: payg } = seedConnectionAndModel(store, {
      id: 'payg-1',
      name: 'OpenAI API',
      kind: 'pi',
      authMode: 'api-key',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      createdAt: 2,
    });

    // Sub One is at 8% (<= 10% reserve) and even has credits enabled, yet reserve must hold.
    writeQuota(store, sub1, {
      observedAt: now,
      credits: true,
      windows: [{ remaining: 8, resetsAt: resetAt, minutes: 300 }],
    });
    // Also verify spent (0%) + allowCredits=true does not bypass reserve.
    store.put<Route>(TABLE.route, {
      id: 'route-sub-payg',
      version: 1,
      name: 'Sub then PAYG',
      kind: 'modelRoute',
      strategy: 'order',
      reservePercent: 10,
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: sub1.id, modelId: 'gpt-5', enabled: true },
        { connectionId: payg.id, modelId: 'gpt-5', enabled: true },
      ],
    });

    const selection: ModelSelection = { kind: 'modelRoute', routeId: 'route-sub-payg' };
    const result = resolve(store, selection, { allowFreshRoute: true });
    assert.equal(result.picked, JSON.stringify([payg.id, 'gpt-5']));
    const subCandidate = result.candidates.find((c) => c.connectionId === sub1.id);
    assert.equal(subCandidate?.status, 'ineligible');
    assert.equal(subCandidate?.reason, 'MODEL_QUOTA_BELOW_RESERVE');
    assert.equal(subCandidate?.reservePercent, 10);
    assert.equal(subCandidate?.retryAt, resetAt);
    assert.equal(candidateSummary(subCandidate!).reservePercent, 10);

    // Paid credits (0% + credits=true + allowCredits=true) still stop at reserve floor.
    writeQuota(store, sub1, {
      observedAt: now + 1,
      credits: true,
      windows: [{ remaining: 0, resetsAt: resetAt, minutes: 300 }],
    });
    const creditRes = resolve(store, selection, { allowFreshRoute: true });
    assert.equal(creditRes.picked, JSON.stringify([payg.id, 'gpt-5']));
    const creditCandidate = creditRes.candidates.find((c) => c.connectionId === sub1.id);
    assert.equal(creditCandidate?.reason, 'MODEL_QUOTA_BELOW_RESERVE');

    // Direct selection ignores route reserve floor and remains eligible when > 0%.
    writeQuota(store, sub1, {
      observedAt: now + 2,
      credits: false,
      windows: [{ remaining: 8, resetsAt: resetAt, minutes: 300 }],
    });
    const directRes = resolve(store, { kind: 'direct', connectionId: sub1.id, modelId: 'gpt-5' });
    assert.equal(directRes.candidates[0]?.status, 'eligible');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nested providerRoute + accountPool enforces Math.max(route.reservePercent, accountPool.reservePercent)', () => {
  const dir = makeTempDir('th-reserve-nested-');
  try {
    const store = openWorkspace(dir);
    const now = Date.now();
    const resetAt = now + 45 * 60_000;

    const { connection: acct1 } = seedConnectionAndModel(store, {
      id: 'codex-a',
      name: 'Codex A',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      accountFingerprint: 'fp-a',
      createdAt: 1,
    });
    const { connection: acct2 } = seedConnectionAndModel(store, {
      id: 'codex-b',
      name: 'Codex B',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      accountFingerprint: 'fp-b',
      createdAt: 2,
    });

    writeQuota(store, acct1, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 18, resetsAt: resetAt, minutes: 300 }],
    });
    writeQuota(store, acct2, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 50, resetsAt: resetAt, minutes: 300 }],
    });

    const pool = modelRoutes(store).find((route) => route.automatic && route.accountPool)!;
    const outerPool = modelRoutes(store).find((route) => route.automatic && !route.accountPool)!;
    assert.ok(pool && outerPool);

    // Account pool reserve (20%) is stricter than outer provider route reserve (10%).
    store.put<Route>(TABLE.route, { ...pool, version: 1, reservePercent: 20 });
    store.put<Route>(TABLE.route, { ...outerPool, version: 1, reservePercent: 10 });

    const res1 = resolve(
      store,
      { kind: 'providerRoute', routeId: outerPool.id, modelKey: 'openai/gpt-5' },
      { allowFreshRoute: true },
    );
    const candA1 = res1.candidates.find((c) => c.connectionId === acct1.id);
    assert.equal(candA1?.reason, 'MODEL_QUOTA_BELOW_RESERVE');
    assert.equal(candA1?.reservePercent, 20);
    assert.equal(res1.picked, JSON.stringify([acct2.id, null]));

    // Flip: outer provider route reserve (25%) is stricter than account pool reserve (10%).
    store.put<Route>(TABLE.route, { ...pool, version: 2, reservePercent: 10 });
    store.put<Route>(TABLE.route, { ...outerPool, version: 2, reservePercent: 25 });

    const res2 = resolve(
      store,
      { kind: 'providerRoute', routeId: outerPool.id, modelKey: 'openai/gpt-5' },
      { allowFreshRoute: true },
    );
    const candA2 = res2.candidates.find((c) => c.connectionId === acct1.id);
    assert.equal(candA2?.reason, 'MODEL_QUOTA_BELOW_RESERVE');
    assert.equal(candA2?.reservePercent, 25);
    assert.equal(res2.picked, JSON.stringify([acct2.id, null]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all-candidates-below-reserve emits MODEL_QUOTA_BELOW_RESERVE with localized en/zh-CN copy and IM classification', () => {
  const dir = makeTempDir('th-reserve-exhausted-');
  try {
    const store = openWorkspace(dir);
    const now = Date.now();
    const resetAt = now + 20 * 60_000;

    const { connection: sub1 } = seedConnectionAndModel(store, {
      id: 'sub-only',
      name: 'Claude Pro',
      kind: 'claude',
      authMode: 'subscription',
      modelId: 'claude-sonnet-4',
      modelKey: 'anthropic/claude-sonnet-4',
    });
    writeQuota(store, sub1, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 9, resetsAt: resetAt, minutes: 300 }],
    });
    store.put<Route>(TABLE.route, {
      id: 'route-reserve-all',
      version: 1,
      name: 'Strict reserve',
      kind: 'modelRoute',
      strategy: 'order',
      reservePercent: 10,
      enabled: true,
      autoFallback: true,
      candidates: [{ connectionId: sub1.id, modelId: 'claude-sonnet-4', enabled: true }],
    });

    const selection: ModelSelection = { kind: 'modelRoute', routeId: 'route-reserve-all' };
    const snapshot = resolve(store, selection, { allowFreshRoute: true });
    assert.equal(snapshot.picked, undefined);

    const err = buildDispatchExhaustedError({
      selection,
      snapshot,
      terminalCode: undefined,
      lastErrorDetails: undefined,
      lastFailedCandidate: undefined,
      switchOffer: undefined,
      candidateSummary,
      makeSwitchOffer: () => undefined,
    });
    assert.equal(err.code, 'MODEL_QUOTA_BELOW_RESERVE');
    assert.equal(err.details?.reservePercent, 10);
    assert.equal(err.details?.retryAt, resetAt);

    // Verify en & zh-CN error formatting (with and without explicit reservePercent, plus invalid reserve).
    const enWithPct = formatHostError(err, 'en');
    assert.match(enWithPct.message, /10%/);
    assert.doesNotMatch(enWithPct.message, /out of quota/i);
    const zhWithPct = formatHostError(err, 'zh-CN');
    assert.match(zhWithPct.message, /10%/);

    const enNoPct = formatHostError('MODEL_QUOTA_BELOW_RESERVE', 'en');
    assert.match(enNoPct.message, /quota reserve/i);
    const enInvalid = formatHostError('MODEL_ROUTE_RESERVE_INVALID', 'en');
    assert.match(enInvalid.message, /1 to 99/);
    const zhInvalid = formatHostError('MODEL_ROUTE_RESERVE_INVALID', 'zh-CN');
    assert.match(zhInvalid.message, /1 到 99/);

    // Verify IM offline failure classifier maps MODEL_QUOTA_BELOW_RESERVE to rate_limited.
    assert.equal(classifyImFailure(err), 'rate_limited');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('0% exhausted with credits=true classifies allowCredits=false as MODEL_CREDITS_DISABLED while allowCredits=true still enforces reserve floor', () => {
  const dir = makeTempDir('th-reserve-credits-order-');
  try {
    const store = openWorkspace(dir);
    const now = Date.now();
    const resetAt = now + 25 * 60_000;

    const { connection: creditsDisabled } = seedConnectionAndModel(store, {
      id: 'sub-no-credits',
      name: 'Sub No Credits',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      allowCredits: false,
      createdAt: 1,
    });
    const { connection: creditsEnabled } = seedConnectionAndModel(store, {
      id: 'sub-with-credits',
      name: 'Sub With Credits',
      kind: 'codex',
      authMode: 'subscription',
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      allowCredits: true,
      createdAt: 2,
    });

    writeQuota(store, creditsDisabled, {
      observedAt: now,
      credits: true,
      windows: [{ remaining: 0, resetsAt: resetAt, minutes: 300 }],
    });
    writeQuota(store, creditsEnabled, {
      observedAt: now,
      credits: true,
      windows: [{ remaining: 0, resetsAt: resetAt, minutes: 300 }],
    });

    store.put<Route>(TABLE.route, {
      id: 'route-credits-disabled',
      version: 1,
      name: 'Reserve + credits disabled',
      kind: 'modelRoute',
      strategy: 'order',
      reservePercent: 10,
      enabled: true,
      autoFallback: true,
      candidates: [{ connectionId: creditsDisabled.id, modelId: 'gpt-5', enabled: true }],
    });
    store.put<Route>(TABLE.route, {
      id: 'route-credits-enabled',
      version: 1,
      name: 'Reserve + credits enabled',
      kind: 'modelRoute',
      strategy: 'order',
      reservePercent: 10,
      enabled: true,
      autoFallback: true,
      candidates: [{ connectionId: creditsEnabled.id, modelId: 'gpt-5', enabled: true }],
    });

    // Case 1: 0% + credits=true + allowCredits=false -> MODEL_CREDITS_DISABLED (not MODEL_QUOTA_BELOW_RESERVE).
    const disabledSel: ModelSelection = { kind: 'modelRoute', routeId: 'route-credits-disabled' };
    const disabledSnap = resolve(store, disabledSel, { allowFreshRoute: true });
    assert.equal(disabledSnap.picked, undefined);
    assert.equal(disabledSnap.candidates[0]?.reason, 'MODEL_CREDITS_DISABLED');
    assert.equal(disabledSnap.candidates[0]?.retryAt, resetAt);
    assert.equal(disabledSnap.candidates[0]?.reservePercent, undefined);

    // Case 2: 0% + credits=true + allowCredits=true with reservePercent=10 -> MODEL_QUOTA_BELOW_RESERVE.
    const enabledSel: ModelSelection = { kind: 'modelRoute', routeId: 'route-credits-enabled' };
    const enabledSnap = resolve(store, enabledSel, { allowFreshRoute: true });
    assert.equal(enabledSnap.picked, undefined);
    assert.equal(enabledSnap.candidates[0]?.reason, 'MODEL_QUOTA_BELOW_RESERVE');
    assert.equal(enabledSnap.candidates[0]?.reservePercent, 10);
    assert.equal(enabledSnap.candidates[0]?.retryAt, resetAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
