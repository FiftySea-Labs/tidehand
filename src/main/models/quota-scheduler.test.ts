import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_ACTION_CONTRACTS } from '@tidehand/remote-protocol';
import { HostError, type Run } from '../../shared/host';
import { queryUsageQuotas } from '../usage/analytics';
import { createUsageService } from '../usage';
import { openWorkspace } from '../storage/sqlite';
import { refreshAccountQuota } from './account-quota';
import { createQuotaRefreshScheduler } from './quota-scheduler';
import { readQuota, readQuotaSnapshot, TABLE, writeQuota } from './routes';
import type { Connection, Runtime } from './types';

function makeTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-quota-sched-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  return {
    dir,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeConnection(overrides: Partial<Connection> & Pick<Connection, 'id' | 'name' | 'kind'>): Connection {
  return {
    version: 1,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

test('readQuotaSnapshot preserves stale snapshots for UI while readQuota keeps strict routing TTL', () => {
  const { store, cleanup } = makeTempWorkspace();
  try {
    const now = Date.now();
    const codex = makeConnection({ id: 'c-codex', name: 'OpenAI · Codex', kind: 'codex', authMode: 'local' });
    const agy = makeConnection({ id: 'c-agy', name: 'Google · Antigravity', kind: 'antigravity', authMode: 'local' });
    const agyApi = makeConnection({
      id: 'c-agy-api',
      name: 'Antigravity API',
      kind: 'antigravity',
      authMode: 'api-key',
    });
    const deepseek = makeConnection({
      id: 'c-ds',
      name: 'DeepSeek',
      kind: 'pi',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
    });
    store.put(TABLE.connection, codex);
    store.put(TABLE.connection, agy);
    store.put(TABLE.connection, agyApi);
    store.put(TABLE.connection, deepseek);

    // 1. Stale Codex snapshot (30 minutes old) with one active window and one already-reset window.
    writeQuota(store, codex, {
      observedAt: now - 30 * 60_000,
      blocked: true,
      credits: false,
      windows: [
        { remaining: 0, minutes: 300, resetsAt: now - 5 * 60_000 },
        { remaining: 64, minutes: 10_080, resetsAt: now + 3 * 86_400_000 },
      ],
    });
    assert.equal(readQuota(store, codex, now), undefined, 'Routing readQuota must expire stale snapshot after 5m');
    const codexSnap = readQuotaSnapshot(store, codex, now);
    assert.equal(codexSnap.stale, true);
    assert.equal(codexSnap.quota?.observedAt, now - 30 * 60_000);
    assert.equal(codexSnap.quota?.blocked, false, 'Reset exhausted window must clear stale blocked flag');
    assert.equal(codexSnap.quota?.windows.length, 1);
    assert.equal(codexSnap.quota?.windows[0]?.remaining, 64);

    // 2. Fresh Antigravity snapshot (10m old, inside 15m TTL) stays non-stale.
    writeQuota(store, agy, {
      observedAt: now - 10 * 60_000,
      blocked: false,
      credits: false,
      windows: [{ remaining: 92, minutes: 300, label: 'Gemini 5h', resetsAt: now + 2 * 3_600_000 }],
    });
    const agySnap = readQuotaSnapshot(store, agy, now);
    assert.equal(agySnap.stale, false);
    assert.equal(agySnap.quota?.windows[0]?.remaining, 92);

    // 3. Antigravity API-key mode remains strictly disabled.
    const agyApiSnap = readQuotaSnapshot(store, agyApi, now);
    assert.equal(agyApiSnap.quota, undefined);
    assert.equal(agyApiSnap.stale, false);

    // 4. DeepSeek with no snapshot yet reports stale=true and windows=[].
    const dsSnap = readQuotaSnapshot(store, deepseek, now);
    assert.equal(dsSnap.quota, undefined);
    assert.equal(dsSnap.stale, true);

    // 5. queryUsageQuotas reflects stale & observedAt accurately.
    const views = queryUsageQuotas(store, undefined, now);
    const byId = new Map(views.map((v) => [v.connectionId, v]));
    assert.equal(byId.get('c-codex')?.stale, true);
    assert.equal(byId.get('c-codex')?.windows.length, 1);
    assert.equal(byId.get('c-agy')?.stale, false);
    assert.equal(byId.get('c-ds')?.stale, true);
    assert.equal(byId.get('c-ds')?.windows.length, 0);
    assert.equal(byId.has('c-agy-api'), false);
  } finally {
    cleanup();
  }
});

test('usage.quotas supports refreshIfStale, suppresses passive backoff errors, and keeps tray summary fresh-only', async () => {
  const { store, cleanup } = makeTempWorkspace();
  try {
    const now = Date.now();
    const freshConn = makeConnection({ id: 'c-fresh', name: 'Codex Fresh', kind: 'codex', authMode: 'local' });
    const staleConn = makeConnection({
      id: 'c-stale',
      name: 'DeepSeek',
      kind: 'pi',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
    });
    store.put(TABLE.connection, freshConn);
    store.put(TABLE.connection, staleConn);

    writeQuota(store, freshConn, {
      observedAt: now - 60_000,
      blocked: false,
      credits: false,
      windows: [{ remaining: 80, minutes: 300, resetsAt: now + 3_600_000 }],
    });
    writeQuota(store, staleConn, {
      observedAt: now - 40 * 60_000,
      blocked: false,
      credits: true,
      windows: [{ remaining: 5 }],
    });

    const refreshed: Array<{ id: string; force: boolean }> = [];
    let probeShouldFail = false;
    const failingRuntime: Runtime = {
      tools: false,
      async run() {
        throw new Error('unused');
      },
      async quota() {
        if (probeShouldFail) throw new HostError('MODEL_RATE_LIMITED');
        return {
          observedAt: Date.now(),
          blocked: false,
          credits: true,
          windows: [],
          balances: [{ currency: 'CNY', amount: 42.5, toppedUp: 32.5, granted: 10 }],
        };
      },
    };

    const usage = createUsageService(store, {
      refreshConnectionQuota: async (connectionId, force = true) => {
        refreshed.push({ id: connectionId, force });
        const conn = store.get<Connection>(TABLE.connection, connectionId)!;
        await refreshAccountQuota(store, conn, failingRuntime, { force });
      },
    });

    // Tray summary ignores stale DeepSeek 5% window and reports fresh Codex 80%.
    assert.equal(usage.getTraySummary().lowestQuotaRemainingPercent, 80);

    // 1. refreshIfStale refreshes ONLY staleConn (force=false), skipping freshConn.
    const afterStale = (await usage.handlers['usage.quotas']!({ refreshIfStale: true })) as Array<{
      connectionId: string;
      stale?: boolean;
      windows: Array<{ remaining: number }>;
      balances?: Array<{ currency: string; amount: number; toppedUp?: number; granted?: number }>;
    }>;
    assert.deepEqual(refreshed, [{ id: 'c-stale', force: false }]);
    const dsView = afterStale.find((c) => c.connectionId === 'c-stale');
    assert.equal(dsView?.stale, false);
    assert.deepEqual(dsView?.windows, []);
    assert.deepEqual(dsView?.balances, [{ currency: 'CNY', amount: 42.5, toppedUp: 32.5, granted: 10 }]);

    // Fresh balance-only snapshot must NOT trigger redundant refreshIfStale probes and keeps tray summary unaffected.
    refreshed.length = 0;
    await usage.handlers['usage.quotas']!({ refreshIfStale: true });
    assert.deepEqual(refreshed, []);
    assert.equal(usage.getTraySummary().lowestQuotaRemainingPercent, 80);

    // 2. Put a new connection into failure backoff, then verify passive refreshIfStale suppresses backoff error
    // while explicit forceRefresh surfaces the upstream error code.
    const xai = makeConnection({
      id: 'c-xai',
      name: 'xAI',
      kind: 'pi',
      presetId: 'xai-api',
      authMode: 'oauth',
      baseUrl: 'https://api.x.ai/v1',
    });
    store.put(TABLE.connection, xai);
    probeShouldFail = true;
    // First failure puts c-xai into backoff window.
    const firstTry = (await usage.handlers['usage.quotas']!({ refreshIfStale: true })) as Array<{
      connectionId: string;
      refreshError?: string;
    }>;
    assert.equal(firstTry.find((c) => c.connectionId === 'c-xai')?.refreshError, 'MODEL_RATE_LIMITED');

    // Second passive refreshIfStale hits backoff and must NOT attach a hard refreshError.
    const secondPassive = (await usage.handlers['usage.quotas']!({ refreshIfStale: true })) as Array<{
      connectionId: string;
      refreshError?: string;
    }>;
    assert.equal(secondPassive.find((c) => c.connectionId === 'c-xai')?.refreshError, undefined);

    // Explicit manual forceRefresh bypasses backoff and reports the error code.
    const forced = (await usage.handlers['usage.quotas']!({ forceRefresh: true })) as Array<{
      connectionId: string;
      refreshError?: string;
    }>;
    assert.equal(forced.find((c) => c.connectionId === 'c-xai')?.refreshError, 'MODEL_RATE_LIMITED');
    usage.close();
  } finally {
    cleanup();
  }
});

test('QuotaRefreshScheduler warms up on start, excludes Antigravity from periodic timer, and debounces post-run refreshes', async () => {
  const { store, cleanup } = makeTempWorkspace();
  try {
    const now = Date.now();
    const agy = makeConnection({ id: 'c-agy', name: 'Google · Antigravity', kind: 'antigravity', authMode: 'local' });
    const deepseek = makeConnection({
      id: 'c-ds',
      name: 'DeepSeek',
      kind: 'pi',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
    });
    const codex = makeConnection({ id: 'c-codex', name: 'OpenAI · Codex', kind: 'codex', authMode: 'local' });
    const failedAuth = makeConnection({
      id: 'c-xai-failed',
      name: 'xAI Failed',
      kind: 'pi',
      presetId: 'xai-api',
      authMode: 'oauth',
      authStatus: 'failed',
      baseUrl: 'https://api.x.ai/v1',
    });
    store.put(TABLE.connection, agy);
    store.put(TABLE.connection, deepseek);
    store.put(TABLE.connection, codex);
    store.put(TABLE.connection, failedAuth);

    // Seed fresh Codex quota so post-run Codex skip is exercised.
    writeQuota(store, codex, {
      observedAt: now,
      blocked: false,
      credits: false,
      windows: [{ remaining: 95, minutes: 300, resetsAt: now + 3_600_000 }],
    });

    const calls: Array<{ id: string; force: boolean }> = [];
    const scheduler = createQuotaRefreshScheduler({
      store,
      startupDelayMs: 20,
      periodicIntervalMs: 55,
      postRunDebounceMs: 25,
      refreshConnectionQuota: async (connectionId, force = false) => {
        calls.push({ id: connectionId, force });
      },
    });

    scheduler.start();
    // Wait for startup warm-up to run once (includes authenticated Antigravity and DeepSeek,
    // skips fresh Codex and authStatus='failed' connections).
    await new Promise((resolve) => setTimeout(resolve, 40));
    const startupIds = calls.map((c) => c.id).sort();
    assert.deepEqual(startupIds, ['c-agy', 'c-ds']);
    assert.ok(calls.every((c) => c.force === false));

    calls.length = 0;
    // Wait for periodic keep-fresh tick: must include DeepSeek and EXCLUDE Antigravity.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(
      calls.some((c) => c.id === 'c-ds'),
      'Periodic tick should refresh stale lightweight HTTP providers',
    );
    assert.equal(
      calls.some((c) => c.id === 'c-agy'),
      false,
      'Periodic background timer must NEVER probe Antigravity CLI',
    );

    // Stop periodic timer before verifying post-run debounce behavior cleanly.
    scheduler.close();

    const postRunCalls: string[] = [];
    const postRunScheduler = createQuotaRefreshScheduler({
      store,
      postRunDebounceMs: 25,
      refreshConnectionQuota: async (connectionId) => {
        postRunCalls.push(connectionId);
      },
    });

    const dsRun = {
      id: 'run-ds-1',
      actualModel: { connectionId: 'c-ds', harness: 'pi', modelId: 'deepseek-chat' },
    } as unknown as Run;
    const codexRun = {
      id: 'run-codex-1',
      actualModel: { connectionId: 'c-codex', harness: 'codex', modelId: 'gpt-6.2-sol' },
    } as unknown as Run;

    // Rapid consecutive settled runs for the same connection coalesce into a single debounced probe.
    postRunScheduler.onRunSettled(dsRun);
    postRunScheduler.onRunSettled(dsRun);
    // Fresh Codex run is skipped because Codex updates live via onQuota.
    postRunScheduler.onRunSettled(codexRun);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(postRunCalls, ['c-ds']);
    postRunScheduler.close();
  } finally {
    cleanup();
  }
});

test('remote action contract grants extended 35s timeout for usage.quotas', () => {
  assert.equal(REMOTE_ACTION_CONTRACTS['usage.quotas'].timeoutMs, 35_000);
});

test('legacy DeepSeek synthetic 100% cached snapshot is sanitized and refreshed into monetary balances', async () => {
  const { store, cleanup } = makeTempWorkspace();
  try {
    const now = Date.now();
    const deepseek = makeConnection({
      id: 'c-ds-legacy',
      name: 'DeepSeek',
      kind: 'pi',
      presetId: 'deepseek',
      authStatus: 'unverified',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    store.put(TABLE.connection, deepseek);

    // Seed a fresh legacy snapshot written by older versions (`windows: [{ remaining: 100 }]`, no `balances`).
    writeQuota(store, deepseek, {
      observedAt: now - 30_000,
      blocked: false,
      credits: true,
      windows: [{ remaining: 100 }],
    });

    const snap = readQuotaSnapshot(store, deepseek, now);
    assert.equal(
      snap.stale,
      true,
      'Legacy synthetic 100% DeepSeek snapshot must be marked stale for immediate refresh',
    );
    assert.deepEqual(snap.quota?.windows, [], 'Legacy synthetic 100% window must be stripped from UI snapshot');

    const routingQuota = readQuota(store, deepseek, now);
    assert.deepEqual(routingQuota?.windows, [], 'Legacy synthetic 100% window must be stripped from routing quota');

    const runtime: Runtime = {
      tools: false,
      async run() {
        throw new Error('unused');
      },
      async quota() {
        return {
          observedAt: Date.now(),
          blocked: false,
          credits: true,
          windows: [],
          balances: [{ currency: 'CNY', amount: 88.2, toppedUp: 88.2, granted: 0 }],
        };
      },
    };
    let refreshCount = 0;
    await refreshAccountQuota(
      store,
      deepseek,
      {
        ...runtime,
        async quota(conn) {
          refreshCount++;
          return runtime.quota!(conn);
        },
      },
      { force: false },
    );
    assert.equal(refreshCount, 1, 'refreshAccountQuota must not skip stripped legacy snapshot even within TTL');

    const upgraded = readQuotaSnapshot(store, deepseek, Date.now());
    assert.equal(upgraded.stale, false);
    assert.deepEqual(upgraded.quota?.windows, []);
    assert.deepEqual(upgraded.quota?.balances, [{ currency: 'CNY', amount: 88.2, toppedUp: 88.2, granted: 0 }]);

    // Valid empty balance_infos responses (`windows: []`, no `balances`) must still respect autoTtlMs throttling.
    const emptyDeepSeek = makeConnection({
      id: 'c-ds-empty-infos',
      name: 'DeepSeek Empty',
      kind: 'pi',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    store.put(TABLE.connection, emptyDeepSeek);
    let emptyProbeCalls = 0;
    const emptyRuntime: Runtime = {
      tools: false,
      async run() {
        throw new Error('unused');
      },
      async quota() {
        emptyProbeCalls++;
        return { observedAt: Date.now(), blocked: false, credits: true, windows: [] };
      },
    };
    await refreshAccountQuota(store, emptyDeepSeek, emptyRuntime, { force: false });
    await refreshAccountQuota(store, emptyDeepSeek, emptyRuntime, { force: false });
    await refreshAccountQuota(store, emptyDeepSeek, emptyRuntime, { force: false });
    assert.equal(emptyProbeCalls, 1, 'Valid empty balance_infos snapshot must stay throttled by autoTtlMs');
  } finally {
    cleanup();
  }
});
