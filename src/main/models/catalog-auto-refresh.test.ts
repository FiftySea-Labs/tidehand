import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { runBoundedCatalogRefreshBatch } from './catalog-sync';
import { createModels } from './index';
import { MAGPIE_PRESET_ID } from './magpie';
import { resolve, TABLE } from './routes';
import { defaultSelection } from './settings';
import type { Connection, Kind, ListedModel, Runtime, Secrets } from './types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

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

function makeStubRuntimes(piCatalog: Runtime['catalog']): Partial<Record<Kind, Runtime>> {
  return {
    pi: {
      tools: true,
      catalog: piCatalog,
      async run() {
        return { text: 'OK' };
      },
    },
  };
}

describe('Provider catalog auto-refresh, honest verification status, and default fallback', () => {
  it('persists live models on models.testConnection and makes non-Magpie connections immediately selectable & routable', async () => {
    const dir = makeTempDir('th-catalog-test-conn-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => [
          { modelId: 'qwen3:32b', name: 'Qwen 3 32B', tools: true },
          { modelId: 'deepseek-r1:14b', name: 'DeepSeek R1 14B', efforts: ['medium', 'high'], tools: true },
        ]),
      });

      // Save a non-Magpie custom/local connection with configuredModels=false and 0 models.
      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocol: 'openai-chat',
      })) as { id: string; catalogStatus: string };
      assert.equal(saved.catalogStatus, 'unverified');
      assert.equal(defaultSelection(store), undefined);

      // Clicking "Test" must persist fetched models immediately and activate automatic default selection.
      const testRes = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(testRes.ok, true);
      assert.equal(testRes.modelCount, 2);

      const listed = (await models.handlers['models.list']({})) as {
        connections: Array<{ id: string; authStatus: string; catalogStatus: string; models: Array<{ id: string }> }>;
        models: Array<{ id: string; connectionId: string }>;
        selection?: { kind: string; connectionId: string; modelId: string };
      };
      const conn = listed.connections.find((c) => c.id === saved.id)!;
      assert.equal(conn.authStatus, 'passed');
      assert.equal(conn.catalogStatus, 'passed');
      assert.equal(conn.models.length, 2);
      assert.equal(listed.models.length, 2);

      // Live-discovered models on non-Magpie connections must be eligible (never MODEL_UNVERIFIED).
      const routeResult = resolve(store, { kind: 'direct', connectionId: saved.id, modelId: 'qwen3:32b' });
      assert.equal(routeResult.candidates[0]?.status, 'eligible');
      assert.deepEqual(listed.selection, {
        kind: 'direct',
        connectionId: saved.id,
        modelId: 'deepseek-r1:14b',
      });

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never marks catalogStatus as passed when upstream returns 0 models (e.g. empty Magpie)', async () => {
    const dir = makeTempDir('th-catalog-empty-honest-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      let liveModels: ListedModel[] = [];
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => liveModels),
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Magpie',
        presetId: MAGPIE_PRESET_ID,
        baseUrl: 'http://127.0.0.1:3425/v1',
        protocol: 'openai-chat',
      })) as { id: string };

      const emptyTest = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(emptyTest.ok, true);
      assert.equal(emptyTest.modelCount, 0);

      let storedConn = store.get<Connection>(TABLE.connection, saved.id)!;
      assert.equal(storedConn.authStatus, 'passed');
      assert.equal(storedConn.catalogStatus, 'unverified', 'empty testConnection must not mark catalogStatus passed');

      // Manual refresh returning 0 models also keeps catalogStatus unverified.
      const refreshedEmpty = (await models.handlers['models.refreshCatalog']({ connectionId: saved.id })) as unknown[];
      assert.equal(refreshedEmpty.length, 0);
      storedConn = store.get<Connection>(TABLE.connection, saved.id)!;
      assert.equal(storedConn.catalogStatus, 'unverified');

      // Once user enables models in Magpie and clicks Test again, catalog syncs and passes immediately.
      liveModels = [{ modelId: 'one/gpt-5', name: 'GPT-5', supplierLabel: 'One', tools: true }];
      const populatedTest = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(populatedTest.ok, true);
      assert.equal(populatedTest.modelCount, 1);

      storedConn = store.get<Connection>(TABLE.connection, saved.id)!;
      assert.equal(storedConn.catalogStatus, 'passed');
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: saved.id,
        modelId: 'one/gpt-5',
      });

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists live models on model-less models.test', async () => {
    const dir = makeTempDir('th-catalog-models-test-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => [{ modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }]),
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Custom API',
        baseUrl: 'https://api.example.invalid/v1',
        protocol: 'openai-chat',
        apiKey: 'sk-test-123',
      })) as { id: string };

      const res = (await models.handlers['models.test']({ connectionId: saved.id })) as { ok: boolean };
      assert.equal(res.ok, true);
      const listed = (await models.handlers['models.list']({})) as {
        connections: Array<{ id: string; catalogStatus: string; authStatus: string; models: Array<{ id: string }> }>;
      };
      const conn = listed.connections.find((item) => item.id === saved.id)!;
      assert.equal(conn.authStatus, 'passed');
      assert.equal(conn.catalogStatus, 'passed');
      assert.deepEqual(
        conn.models.map((m) => m.id),
        ['claude-sonnet-4-6'],
      );

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates models and preserves verification when switching only executionHarness, while still guarding destination changes', async () => {
    const dir = makeTempDir('th-catalog-harness-switch-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => [
          { modelId: 'one/deepseek-v4', name: 'DeepSeek V4', tools: true },
          { modelId: 'group/daily', name: 'Daily', tools: true },
        ]),
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Magpie',
        presetId: MAGPIE_PRESET_ID,
        baseUrl: 'http://127.0.0.1:3425/v1',
        protocol: 'openai-chat',
        apiKey: 'gw-secret-key',
      })) as { id: string; version: number; identityEpoch: number };

      await models.handlers['models.testConnection']({ connectionId: saved.id });
      await models.handlers['models.saveManualModel']({
        connectionId: saved.id,
        modelId: 'manual/pinned',
        name: 'Pinned',
      });
      await models.handlers['models.editModel']({
        connectionId: saved.id,
        modelId: 'group/daily',
        hidden: true,
      });

      // Switch executionHarness pi -> claude WITHOUT re-entering apiKey: must succeed, increment identityEpoch, and preserve all models & overrides.
      const toClaude = (await models.handlers['models.saveConnection']({
        id: saved.id,
        expectedVersion: saved.version,
        kind: 'pi',
        name: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        protocol: 'openai-chat',
        executionHarness: 'claude',
      })) as { version: number; identityEpoch: number; catalogStatus: string; authStatus: string };

      assert.equal(toClaude.identityEpoch, saved.identityEpoch + 1);
      assert.equal(toClaude.catalogStatus, 'passed');
      assert.equal(toClaude.authStatus, 'passed');

      const listed = (await models.handlers['models.list']({})) as {
        models: Array<{ id: string; hidden?: boolean; source?: string }>;
      };
      assert.deepEqual(listed.models.map((m) => m.id).sort(), ['group/daily', 'manual/pinned', 'one/deepseek-v4']);
      assert.equal(listed.models.find((m) => m.id === 'group/daily')?.hidden, true);
      assert.equal(listed.models.find((m) => m.id === 'manual/pinned')?.source, 'manual');

      // Switch back claude -> pi: models remain intact.
      const backToPi = (await models.handlers['models.saveConnection']({
        id: saved.id,
        expectedVersion: toClaude.version,
        kind: 'pi',
        name: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        protocol: 'openai-chat',
        executionHarness: 'pi',
      })) as { version: number; identityEpoch: number };
      assert.equal(backToPi.identityEpoch, toClaude.identityEpoch + 1);
      const afterBack = (await models.handlers['models.list']({})) as { models: Array<{ id: string }> };
      assert.equal(afterBack.models.length, 3);

      // Changing actual endpoint baseUrl without re-entering apiKey MUST still throw MODEL_CONFIRM_CREDENTIALS.
      await assert.rejects(
        async () =>
          await models.handlers['models.saveConnection']({
            id: saved.id,
            expectedVersion: backToPi.version,
            kind: 'pi',
            name: 'Magpie',
            baseUrl: 'http://127.0.0.1:9999/v1',
            protocol: 'openai-chat',
            executionHarness: 'pi',
          }),
        { code: 'MODEL_CONFIRM_CREDENTIALS' },
      );

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-refreshes catalog on models.commitLocalImport even when scanned config lists no models', async () => {
    const dir = makeTempDir('th-catalog-local-import-');
    try {
      const fakeHome = join(dir, 'home');
      mkdirSync(join(fakeHome, '.claude'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.claude', 'settings.json'),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://gateway.example.invalid',
            ANTHROPIC_API_KEY: 'sk-ant-imported-1234',
          },
        }),
      );

      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      let catalogCalls = 0;
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        localScanContext: () => ({ home: fakeHome, env: {} }),
        runtimes: makeStubRuntimes(async () => {
          catalogCalls += 1;
          return [{ modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', tools: true }];
        }),
      });

      const preview = (await models.handlers['models.previewLocalImport']({})) as {
        id: string;
        rows: Array<{ id: number; modelCount: number }>;
      };
      assert.equal(preview.rows.length, 1);
      assert.equal(preview.rows[0]?.modelCount, 0);

      const committed = (await models.handlers['models.commitLocalImport']({
        id: preview.id,
        rows: [preview.rows[0]!.id],
      })) as Array<{ ok: boolean }>;
      assert.deepEqual(committed, [{ id: preview.rows[0]!.id, ok: true }]);
      assert.equal(catalogCalls, 1, 'commitLocalImport must automatically trigger live catalog refresh');

      const listed = (await models.handlers['models.list']({})) as {
        connections: Array<{ id: string; catalogStatus: string; models: Array<{ id: string }> }>;
        selection?: { kind: string; connectionId: string; modelId: string };
      };
      assert.equal(listed.connections[0]?.catalogStatus, 'passed');
      assert.deepEqual(
        listed.connections[0]?.models.map((m) => m.id),
        ['claude-sonnet-4-6'],
      );
      assert.deepEqual(listed.selection, {
        kind: 'direct',
        connectionId: listed.connections[0]!.id,
        modelId: 'claude-sonnet-4-6',
      });

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back from removed or disconnected saved defaults while preserving explicit null clears and paused defaults', async () => {
    const dir = makeTempDir('th-catalog-default-fallback-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async (conn) => [
          { modelId: `${conn.name.toLowerCase()}-model`, name: `${conn.name} Model`, tools: true },
        ]),
      });

      const first = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'First',
        baseUrl: 'http://127.0.0.1:4101/v1',
        protocol: 'openai-chat',
      })) as { id: string; version: number };
      await models.handlers['models.testConnection']({ connectionId: first.id });
      await models.handlers['models.setDefault']({
        selection: { kind: 'direct', connectionId: first.id, modelId: 'first-model' },
      });

      const second = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Second',
        baseUrl: 'http://127.0.0.1:4102/v1',
        protocol: 'openai-chat',
      })) as { id: string; version: number };
      await models.handlers['models.testConnection']({ connectionId: second.id });

      // Pausing the explicit default connection preserves the saved selection (so MODEL_CONNECTION_DISABLED still surfaces).
      const paused = (await models.handlers['models.setEnabled']({
        id: first.id,
        expectedVersion: first.version,
        enabled: false,
      })) as { version: number };
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: first.id,
        modelId: 'first-model',
      });

      // Removing the connection smoothly falls back to the remaining active connection.
      await models.handlers['models.disconnect']({
        connectionId: first.id,
        expectedVersion: paused.version,
        remove: true,
      });
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: second.id,
        modelId: 'second-model',
      });

      // Explicit clear via setDefault(null) still stays empty.
      await models.handlers['models.setDefault']({ selection: null });
      assert.equal(defaultSelection(store), undefined);

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes manually added models on 0-model non-Magpie connections immediately routable and auto-selectable', async () => {
    const dir = makeTempDir('th-catalog-manual-model-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => []),
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Ollama Empty',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocol: 'openai-chat',
      })) as { id: string };

      const tested = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(tested.ok, true);
      assert.equal(tested.modelCount, 0);

      // User follows empty-catalog guidance and manually adds a model ID.
      await models.handlers['models.saveManualModel']({
        connectionId: saved.id,
        modelId: 'llama3.3:70b',
        name: 'Llama 3.3 70B',
      });

      const routeRes = resolve(store, { kind: 'direct', connectionId: saved.id, modelId: 'llama3.3:70b' });
      assert.equal(routeRes.candidates[0]?.status, 'eligible');
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: saved.id,
        modelId: 'llama3.3:70b',
      });

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves accountFingerprint on harness-only executionHarness switches for OAuth pi connections', async () => {
    const dir = makeTempDir('th-catalog-harness-fp-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntimes(async () => [{ modelId: 'gpt-5.4', name: 'GPT-5.4', tools: true }]),
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'OAuth Provider',
        baseUrl: 'https://api.example.invalid/v1',
        protocol: 'openai-chat',
      })) as { id: string; version: number };
      const seeded = store.get<Connection>(TABLE.connection, saved.id)!;
      store.put<Connection>(TABLE.connection, {
        ...seeded,
        authMode: 'oauth',
        accountFingerprint: 'fp-oauth-original',
        authStatus: 'passed',
        catalogStatus: 'passed',
      });

      await models.handlers['models.saveConnection']({
        id: saved.id,
        expectedVersion: saved.version,
        kind: 'pi',
        name: 'OAuth Provider',
        baseUrl: 'https://api.example.invalid/v1',
        protocol: 'openai-chat',
        executionHarness: 'claude',
      });

      const updated = store.get<Connection>(TABLE.connection, saved.id)!;
      assert.equal(updated.accountFingerprint, 'fp-oauth-original');
      assert.equal(updated.authStatus, 'passed');

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses inspectAccount on models.testConnection for standalone codex (authMode undefined) to forward envVars and persist fingerprint', async () => {
    const dir = makeTempDir('th-catalog-codex-standalone-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      let inspectCalls = 0;
      let catalogCalls = 0;
      let seenEnv: Record<string, string> | undefined;

      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: {
          codex: {
            tools: true,
            async inspectAccount(_conn, creds) {
              inspectCalls += 1;
              seenEnv = creds?.envVars;
              return {
                fingerprint: 'fp-codex-standalone',
                models: [{ modelId: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', tools: true }],
              };
            },
            async catalog() {
              catalogCalls += 1;
              return [{ modelId: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', tools: true }];
            },
            async run() {
              return { text: 'OK' };
            },
          },
        },
      });

      const saved = (await models.handlers['models.saveConnection']({
        kind: 'codex',
        name: 'Codex Standalone',
        envVars: [{ key: 'CORP_TAG', value: 'v1' }],
      })) as { id: string };

      const res = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(res.ok, true);
      assert.equal(res.modelCount, 1);
      assert.equal(inspectCalls, 1);
      assert.equal(catalogCalls, 0);
      assert.deepEqual({ ...seenEnv }, { CORP_TAG: 'v1' });
      assert.equal(store.get<Connection>(TABLE.connection, saved.id)?.accountFingerprint, 'fp-codex-standalone');

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves passive auth-expired defaults and never silently downgrades paid defaults onto anonymous free tier', async () => {
    const dir = makeTempDir('th-catalog-auth-expired-free-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: {
          ...makeStubRuntimes(async () => [{ modelId: 'gpt-5.4', name: 'GPT-5.4', tools: true }]),
          opencode: {
            tools: true,
            async catalog() {
              return [{ modelId: 'opencode-free-1', name: 'Free Model', tools: true }];
            },
            async run() {
              return { text: 'OK' };
            },
          },
        },
      });

      const paid = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Paid Account',
        baseUrl: 'https://api.example.invalid/v1',
        protocol: 'openai-chat',
        apiKey: 'sk-paid-key',
      })) as { id: string; version: number };
      await models.handlers['models.testConnection']({ connectionId: paid.id });
      await models.handlers['models.setDefault']({
        selection: { kind: 'direct', connectionId: paid.id, modelId: 'gpt-5.4' },
      });

      // Connect anonymous zero-key OpenCode Free as a secondary fallback provider.
      await models.handlers['models.connectFreeOpenCode']({});

      // Passive auth expiry (disconnected=true, authStatus='failed') must NOT silently switch away.
      const currentPaid = store.get<Connection>(TABLE.connection, paid.id)!;
      store.put<Connection>(TABLE.connection, {
        ...currentPaid,
        disconnected: true,
        authStatus: 'failed',
        error: 'MODEL_AUTH_REQUIRED',
      });
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: paid.id,
        modelId: 'gpt-5.4',
      });

      // Even if the paid connection is removed, fallback must NOT silently route to anonymous zero-key free tier.
      store.put<Connection>(TABLE.connection, {
        ...currentPaid,
        removed: true,
        disconnected: true,
        enabled: false,
      });
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: paid.id,
        modelId: 'gpt-5.4',
      });

      await models.close?.();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds batch import catalog refresh concurrency and total wall-clock budget', async () => {
    // 1. Verify worker concurrency never exceeds configured limit when tasks complete within budget.
    let active = 0;
    let maxActive = 0;
    let completed = 0;
    await runBoundedCatalogRefreshBatch(
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        completed += 1;
      },
      ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
      { concurrency: 3, perItemTimeoutMs: 2_000, totalBudgetMs: 5_000 },
    );
    assert.equal(completed, 6);
    assert.ok(maxActive <= 3, `expected max concurrency <= 3, got ${maxActive}`);

    // 2. Verify shared total wall-clock budget stops scheduling remaining slow items.
    let started = 0;
    const t0 = Date.now();
    await runBoundedCatalogRefreshBatch(
      async () => {
        started += 1;
        await new Promise((r) => setTimeout(r, 120));
      },
      ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10'],
      { concurrency: 2, perItemTimeoutMs: 200, totalBudgetMs: 100 },
    );
    const elapsed = Date.now() - t0;
    assert.ok(started <= 4, `expected total budget to stop scheduling remaining items, started=${started}`);
    assert.ok(elapsed < 500, `expected batch to respect budget, elapsed=${elapsed}ms`);
  });
});
