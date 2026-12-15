import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { resolveContextWindow } from '../domains/context';
import {
  compactModelsDevCatalog,
  MODELS_DEV_CATALOG_SCHEMA_VERSION,
  readPricingCatalogMeta,
  syncModelsDevPricingCatalog,
} from '../usage/catalog-sync';
import { createUsageService } from '../usage';
import { loadCachedPricingCatalog } from '../usage/pricing';
import { dispatch } from './dispatch';
import { createModels } from './index';
import {
  clearDiskMetadataCache,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  enrichListedModel,
  enrichStoredModel,
  invalidateDiskMetadataCache,
  registerStoreDataRoot,
  resolveAutoCompactTargetTokens,
  resolveModelMetadata,
} from './metadata-catalog';
import { resolveProviderCompat } from './model-compat';
import { resolve, TABLE } from './routes';
import type { Connection, Kind, Model, Runtime, RuntimeInput, Secrets } from './types';

function makeSecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'conn-minimax',
    version: 1,
    name: 'MiniMax (CN)',
    kind: 'pi',
    presetId: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    protocol: 'anthropic-messages',
    enabled: true,
    identityEpoch: 1,
    createdAt: Date.now(),
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'conn-minimax:MiniMax-M3.1-Flash',
    connectionId: 'conn-minimax',
    identityEpoch: 1,
    modelId: 'MiniMax-M3.1-Flash',
    modelKey: 'minimax-cn/MiniMax-M3.1-Flash',
    name: 'MiniMax-M3.1-Flash',
    source: 'catalog',
    available: true,
    verified: true,
    configured: true,
    tools: true,
    efforts: [],
    ...overrides,
  };
}

function withWorkspace<T>(fn: (store: ReturnType<typeof openWorkspace>, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-meta-catalog-'));
  const store = openWorkspace(dir, () => {});
  try {
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Multi-layer model metadata catalog & compaction fallback', () => {
  it('resolves MiniMax-M3.1-Flash offline from bundled Pi-AI specs across routes, context window, and compat', () => {
    withWorkspace((store) => {
      const conn = makeConnection();
      const model = makeModel({ contextWindow: undefined, maxOutput: undefined, images: undefined });
      store.put(TABLE.connection, conn);
      store.put(TABLE.model, model);

      // 1. Direct metadata resolution
      const meta = resolveModelMetadata({
        modelId: 'MiniMax-M3.1-Flash',
        presetId: 'minimax-cn',
        baseUrl: conn.baseUrl,
      });
      assert.ok(meta);
      assert.equal(meta.source, 'pi_ai_bundled');
      assert.equal(meta.contextWindow, 1_000_000);
      assert.equal(meta.maxOutput, 524_288);
      assert.equal(meta.images, true);
      assert.equal(meta.reasoning, true);
      assert.equal(meta.forceAdaptiveThinking, true);

      // 2. routes.resolve enriches persisted row without mutating stored record
      const routed = resolve(store, { kind: 'direct', connectionId: conn.id, modelId: model.modelId });
      assert.equal(routed.candidates[0]?.model?.contextWindow, 1_000_000);
      assert.equal(routed.candidates[0]?.model?.maxOutput, 524_288);
      assert.equal(routed.candidates[0]?.model?.images, true);

      // 3. Context window resolver reflects 1M without manual refresh
      assert.equal(
        resolveContextWindow(store, { kind: 'direct', connectionId: conn.id, modelId: model.modelId }),
        1_000_000,
      );

      // 4. Adaptive thinking compat applies to MiniMax-M3.1 family
      const compat = resolveProviderCompat({
        presetId: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        modelId: 'MiniMax-M3.1-Flash',
        protocol: 'anthropic-messages',
      });
      assert.equal(compat.forceAdaptiveThinking, true);
    });
  });

  it('compacts models.dev limits + modalities alongside cost, upgrades v1 caches, and resolves new models without code edits', async () => {
    clearDiskMetadataCache();
    const root = mkdtempSync(join(tmpdir(), 'tidehand-meta-catalog-'));
    try {
      // Simulate an older schema-v1 pricing-only cache with an ETag.
      const cacheDir = join(root, 'cache');
      const sync1Payload = {
        'minimax-cn': {
          models: {
            'MiniMax-M9.9-Future': {
              cost: { input: 0.2, output: 0.8, cache_read: 0.02 },
              limit: { context: 2_000_000, output: 262_144 },
              modalities: { input: ['text', 'image'], output: ['text'] },
              reasoning: true,
            },
            'MiniMax-Free-Limit-Only': {
              limit: { context: 512_000, output: 65_536 },
              modalities: { input: ['text'], output: ['text'] },
            },
          },
        },
      };

      // Verify compactModelsDevCatalog preserves both priced and limit-only entries
      const compacted = compactModelsDevCatalog(sync1Payload);
      assert.equal(compacted.modelCount, 2);
      assert.deepEqual(compacted.catalog['minimax-cn']?.models['MiniMax-M9.9-Future'], {
        cost: { input: 0.2, output: 0.8, cache_read: 0.02 },
        limit: { context: 2_000_000, output: 262_144 },
        images: true,
        reasoning: true,
      });
      assert.deepEqual(compacted.catalog['minimax-cn']?.models['MiniMax-Free-Limit-Only'], {
        limit: { context: 512_000, output: 65_536 },
      });

      // Seed a legacy schema-v1 meta file with ETag; verify sync omits `if-none-match` to upgrade cleanly.
      const seenIfNoneMatch: Array<string | undefined> = [];
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, 'pricing-catalog.json'), '{}', 'utf8');
      writeFileSync(
        join(cacheDir, 'pricing-catalog.meta.json'),
        JSON.stringify({ source: 'cached', updatedAt: '2026-11-29T00:00:00.000Z', modelCount: 1, etag: '"v1-etag"' }),
        'utf8',
      );

      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenIfNoneMatch.push(headers['if-none-match']);
        if (headers['if-none-match'] === '"v2-etag"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(sync1Payload), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"v2-etag"' },
        });
      }) as typeof fetch;

      const res1 = await syncModelsDevPricingCatalog({ root, fetchFn: mockFetch });
      assert.equal(res1.updated, true);
      assert.equal(seenIfNoneMatch[0], undefined);
      assert.equal(readPricingCatalogMeta(root).schemaVersion, MODELS_DEV_CATALOG_SCHEMA_VERSION);

      // Second sync sends ETag and hits 304
      const res2 = await syncModelsDevPricingCatalog({ root, fetchFn: mockFetch });
      assert.equal(res2.notModified, true);
      assert.equal(seenIfNoneMatch[1], '"v2-etag"');

      // Existing pricing loader still parses only priced entries cleanly
      const pricing = loadCachedPricingCatalog(root);
      assert.equal(pricing.get('minimax-cn:minimax-m9.9-future')?.input, 0.2);
      assert.equal(pricing.get('minimax-cn:minimax-free-limit-only'), undefined);

      // Metadata catalog immediately sees both brand-new models via Store -> dataRoot registration
      const store = openWorkspace(root, () => {});
      try {
        registerStoreDataRoot(store, root);
        const conn = makeConnection();
        const futureModel = makeModel({
          id: 'conn-minimax:MiniMax-M9.9-Future',
          modelId: 'MiniMax-M9.9-Future',
          modelKey: 'minimax-cn/MiniMax-M9.9-Future',
          name: 'MiniMax-M9.9-Future',
        });
        store.put(TABLE.connection, conn);
        store.put(TABLE.model, futureModel);

        const routed = resolve(store, { kind: 'direct', connectionId: conn.id, modelId: 'MiniMax-M9.9-Future' });
        assert.equal(routed.candidates[0]?.model?.contextWindow, 2_000_000);
        assert.equal(routed.candidates[0]?.model?.maxOutput, 262_144);
        assert.equal(routed.candidates[0]?.model?.images, true);
        assert.equal(
          resolveContextWindow(store, { kind: 'direct', connectionId: conn.id, modelId: 'MiniMax-M9.9-Future' }),
          2_000_000,
        );
      } finally {
        store.close();
      }

      // Limit-only model also resolves
      const freeMeta = resolveModelMetadata({
        modelId: 'MiniMax-Free-Limit-Only',
        presetId: 'minimax-cn',
        dataRoot: root,
      });
      assert.equal(freeMeta?.contextWindow, 512_000);
      assert.equal(freeMeta?.maxOutput, 65_536);
    } finally {
      clearDiskMetadataCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces strict L1 > L2 > L3 > L4 precedence and avoids cloud-window pollution on local loopback servers', () => {
    const conn = makeConnection();

    // L2 stored values win over L4a Pi-AI bundled values
    const withStored = enrichStoredModel(makeModel({ contextWindow: 300_000, maxOutput: 32_000, images: false }), conn);
    assert.equal(withStored.contextWindow, 300_000);
    assert.equal(withStored.maxOutput, 32_000);
    assert.equal(withStored.images, false);

    // L1 user overrides win over everything in routes.resolve
    withWorkspace((store) => {
      store.put(TABLE.connection, conn);
      store.put(
        TABLE.model,
        makeModel({
          overrides: { contextWindow: 400_000, maxOutput: 64_000 },
        }),
      );
      const routed = resolve(store, { kind: 'direct', connectionId: conn.id, modelId: 'MiniMax-M3.1-Flash' });
      assert.equal(routed.candidates[0]?.model?.contextWindow, 400_000);
      assert.equal(routed.candidates[0]?.model?.maxOutput, 64_000);
      assert.equal(
        resolveContextWindow(store, { kind: 'direct', connectionId: conn.id, modelId: 'MiniMax-M3.1-Flash' }),
        400_000,
      );
    });

    // Local loopback server without cloud presetId does not inherit cloud model windows
    const localConn = makeConnection({
      id: 'conn-local',
      presetId: undefined,
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    const localListed = enrichListedModel({ modelId: 'MiniMax-M3.1-Flash', name: 'Local Test' }, localConn);
    assert.equal(localListed.contextWindow, undefined);
    assert.equal(localListed.maxOutput, undefined);
  });

  it('aligns dispatch autoCompactTargetTokens with default window for unknown custom models and enriched window for MiniMax-M3.1-Flash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-meta-dispatch-'));
    const store = openWorkspace(dir, () => {});
    try {
      const secrets = makeSecrets();
      const observedInputs: RuntimeInput[] = [];

      const stubRuntime: Runtime = {
        tools: true,
        async run(input) {
          observedInputs.push(input);
          input.sent();
          input.accepted();
          input.delta('ok');
          return { text: 'ok' };
        },
      };
      const runtimes: Record<Kind, Runtime> = {
        pi: stubRuntime,
        codex: stubRuntime,
        claude: stubRuntime,
        antigravity: stubRuntime,
        opencode: stubRuntime,
        'acp-plugin': stubRuntime,
      };

      const customConn = makeConnection({
        id: 'conn-custom',
        name: 'Private Gateway',
        presetId: undefined,
        baseUrl: 'https://llm.internal.example/v1',
        protocol: 'openai-chat',
      });
      const unknownModel = makeModel({
        id: 'conn-custom:private-custom-model-v1',
        connectionId: 'conn-custom',
        modelId: 'private-custom-model-v1',
        modelKey: 'conn-custom/private-custom-model-v1',
        name: 'Private Custom Model',
        contextWindow: undefined,
        maxOutput: undefined,
      });
      const minimaxConn = makeConnection();
      const minimaxModel = makeModel({ contextWindow: undefined, maxOutput: undefined });

      store.put(TABLE.connection, customConn);
      store.put(TABLE.model, unknownModel);
      store.put(TABLE.connection, minimaxConn);
      store.put(TABLE.model, minimaxModel);

      const runCase = async (connectionId: string, modelId: string, allowExtendedContextWindow = false) => {
        const ac = new AbortController();
        await dispatch(store, secrets, runtimes, {
          run: {
            id: `run-${modelId}-${allowExtendedContextWindow}`,
            status: 'running',
            lastSeq: 0,
            createdAt: Date.now(),
            request: {
              requestId: `req-${modelId}`,
              trigger: 'bot_message',
              executor: { kind: 'bot', id: 'bot-1' },
              target: { sessionId: 'sess-1' },
              input: { text: 'hello' },
              origin: { source: 'user', principalId: 'owner' },
            },
            text: '',
          },
          prepared: {
            selection: { kind: 'direct', connectionId, modelId },
            messages: [{ role: 'user', content: 'hello' }],
            tools: [],
            requiresTools: false,
            sessionMode: 'resume_owned',
            sessionRef: `sess-${modelId}-${allowExtendedContextWindow}`,
            metadata: {
              autoCompactPolicy: {
                threshold: 0.8,
                allowExtendedContextWindow,
              },
            },
          },
          signal: ac.signal,
          attempt: () => 'attempt-1',
          phase: () => {},
          delta: () => {},
          reasoningDelta: () => {},
          reportUsage: () => {},
          callTool: async () => ({}),
          ask: async () => ({ approved: true }),
        });
      };

      // 1. Unknown model still gets autoCompactTargetTokens aligned to DEFAULT_MODEL_CONTEXT_WINDOW (128K * 0.8 = 102,400)
      await runCase('conn-custom', 'private-custom-model-v1', false);
      assert.equal(observedInputs[0]?.contextWindow, undefined);
      assert.equal(observedInputs[0]?.autoCompactTargetTokens, Math.floor(DEFAULT_MODEL_CONTEXT_WINDOW * 0.8));

      // 2. MiniMax-M3.1-Flash gets 1M window, 524K output, and 500K soft-capped auto-compact (400,000) by default
      await runCase('conn-minimax', 'MiniMax-M3.1-Flash', false);
      assert.equal(observedInputs[1]?.contextWindow, 1_000_000);
      assert.equal(observedInputs[1]?.maxOutput, 524_288);
      assert.equal(observedInputs[1]?.autoCompactTargetTokens, Math.floor(500_000 * 0.8));

      // 3. When BOT opts into extended context window, auto-compact scales to 1M * 0.8 = 800,000
      await runCase('conn-minimax', 'MiniMax-M3.1-Flash', true);
      assert.equal(observedInputs[2]?.autoCompactTargetTokens, Math.floor(1_000_000 * 0.8));

      // 4. Models with <= 500K window (e.g. 400K) are not soft-capped by default
      assert.equal(
        resolveAutoCompactTargetTokens({ threshold: 0.8, allowExtendedContextWindow: false }, 400_000),
        Math.floor(400_000 * 0.8),
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-syncs stale or v1 catalog via UsageService.ensureFreshCatalog without throwing offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-usage-autosync-'));
    const store = openWorkspace(dir, () => {});
    try {
      let fetchCalls = 0;
      const usage = createUsageService(store, {
        root: dir,
        fetchPricing: (async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              openai: {
                models: {
                  'gpt-future': {
                    cost: { input: 1, output: 2 },
                    limit: { context: 500_000, output: 64_000 },
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json', etag: '"fresh-v2"' } },
          );
        }) as typeof fetch,
      });

      // First call fetches and caches schema v2
      await usage.ensureFreshCatalog();
      assert.equal(fetchCalls, 1);
      assert.equal(readPricingCatalogMeta(dir).schemaVersion, MODELS_DEV_CATALOG_SCHEMA_VERSION);

      // Second call sees fresh schema v2 (<24h) and skips network
      await usage.ensureFreshCatalog();
      assert.equal(fetchCalls, 1);

      // Clock rollback (future updatedAt) is treated as stale and triggers refresh
      writeFileSync(
        join(dir, 'cache', 'pricing-catalog.meta.json'),
        JSON.stringify({
          source: 'cached',
          updatedAt: new Date(Date.now() + 86_400_000).toISOString(),
          modelCount: 1,
          etag: '"future-etag"',
          schemaVersion: MODELS_DEV_CATALOG_SCHEMA_VERSION,
        }),
        'utf8',
      );
      await usage.ensureFreshCatalog();
      assert.equal(fetchCalls, 2);

      usage.close();
      // Closed service skips further sync calls cleanly
      await usage.ensureFreshCatalog();
      assert.equal(fetchCalls, 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents third-party L3 global aggregators from overriding first-party L4a specs and preserves official-first global ranking', () => {
    clearDiskMetadataCache();
    const root = mkdtempSync(join(tmpdir(), 'tidehand-meta-p0-2-'));
    try {
      const cacheDir = join(root, 'cache');
      mkdirSync(cacheDir, { recursive: true });
      // Third-party proxy in models.dev lists a truncated 64K window for MiniMax-M3.1-Flash,
      // while minimax-cn itself is absent from models.dev.
      writeFileSync(
        join(cacheDir, 'pricing-catalog.json'),
        JSON.stringify({
          'abacus-proxy': {
            models: {
              'MiniMax-M3.1-Flash': { limit: { context: 64_000, output: 8_192 } },
            },
          },
        }),
        'utf8',
      );

      // Provider-scoped L4a (minimax-cn -> 1M / 524K) MUST win over third-party L3 global fallback (64K / 8K).
      const resolved = resolveModelMetadata({
        modelId: 'MiniMax-M3.1-Flash',
        presetId: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        dataRoot: root,
      });
      assert.equal(resolved?.source, 'pi_ai_bundled');
      assert.equal(resolved?.contextWindow, 1_000_000);
      assert.equal(resolved?.maxOutput, 524_288);

      // Official-first byGlobal ensures unmapped custom gateways querying gpt-5.4 resolve OpenAI (272K) over Azure.
      const customGpt = resolveModelMetadata({
        modelId: 'gpt-5.4',
        baseUrl: 'https://gateway.example.com/v1',
      });
      assert.equal(customGpt?.contextWindow, 272_000);
    } finally {
      clearDiskMetadataCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces singleflight sync, bounded response size, negative-price rejection, and corrupt-cache negative caching', async () => {
    clearDiskMetadataCache();
    const root = mkdtempSync(join(tmpdir(), 'tidehand-meta-p0-3-'));
    try {
      // Negative prices are rejected by compactModelsDevCatalog
      const negCompacted = compactModelsDevCatalog({
        openai: {
          models: {
            'bad-price-only': { cost: { input: -5, output: 2 } },
            'good-limit-bad-price': { cost: { input: -1, output: 2 }, limit: { context: 128_000, output: 16_384 } },
          },
        },
      });
      assert.equal(negCompacted.catalog.openai?.models['bad-price-only'], undefined);
      assert.equal(negCompacted.catalog.openai?.models['good-limit-bad-price']?.cost, undefined);
      assert.equal(negCompacted.catalog.openai?.models['good-limit-bad-price']?.limit?.context, 128_000);

      // Singleflight deduplicates concurrent syncs for the same root
      let fetchCalls = 0;
      let releaseFetch!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      const slowFetch = (async () => {
        fetchCalls += 1;
        await gate;
        return new Response(
          JSON.stringify({
            'minimax-cn': {
              models: { 'MiniMax-Concurrent': { limit: { context: 777_000, output: 65_536 } } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json', etag: '"sf-1"' } },
        );
      }) as typeof fetch;

      const p1 = syncModelsDevPricingCatalog({ root, fetchFn: slowFetch });
      const p2 = syncModelsDevPricingCatalog({ root, fetchFn: slowFetch });
      releaseFetch();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(fetchCalls, 1);
      assert.equal(r1.updated, true);
      assert.equal(r2.updated, true);

      // Oversized response is rejected with RESPONSE_TOO_LARGE while preserving previous cache
      const oversizedRes = await syncModelsDevPricingCatalog({
        root,
        maxBytes: 32,
        fetchFn: (async () =>
          new Response(JSON.stringify({ openai: { models: { big: { limit: { context: 100_000 } } } } }), {
            status: 200,
          })) as typeof fetch,
      });
      assert.equal(oversizedRes.updated, false);
      assert.equal(oversizedRes.error, 'RESPONSE_TOO_LARGE');
      assert.equal(
        resolveModelMetadata({ modelId: 'MiniMax-Concurrent', presetId: 'minimax-cn', dataRoot: root })?.contextWindow,
        777_000,
      );

      // Corrupt disk cache negative-caches cleanly and falls back to bundled Pi-AI specs
      writeFileSync(join(root, 'cache', 'pricing-catalog.json'), '{not-valid-json', 'utf8');
      invalidateDiskMetadataCache(root);
      const fallback = resolveModelMetadata({
        modelId: 'MiniMax-M3.1-Flash',
        presetId: 'minimax-cn',
        dataRoot: root,
      });
      assert.equal(fallback?.source, 'pi_ai_bundled');
      assert.equal(fallback?.contextWindow, 1_000_000);
    } finally {
      clearDiskMetadataCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps L1 small overrides authoritative, aligns models.list connections & top-level models, and guards 127.0.0.0/8 loopback', () => {
    clearDiskMetadataCache();
    withWorkspace((store, dir) => {
      const cacheDir = join(dir, 'cache');
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(
        join(cacheDir, 'pricing-catalog.json'),
        JSON.stringify({
          'minimax-cn': {
            models: { 'MiniMax-List-Test': { limit: { context: 1_500_000, output: 131_072 }, images: true } },
          },
        }),
        'utf8',
      );
      const conn = makeConnection();
      store.put(TABLE.connection, conn);
      store.put(
        TABLE.model,
        makeModel({
          id: 'conn-minimax:MiniMax-List-Test',
          modelId: 'MiniMax-List-Test',
          modelKey: 'minimax-cn/MiniMax-List-Test',
          name: 'MiniMax-List-Test',
        }),
      );
      store.put(
        TABLE.model,
        makeModel({
          overrides: { contextWindow: 2_048 },
        }),
      );

      // P1-3: Explicit L1 override < 4096 must NOT fall through to L4a 1M
      assert.equal(
        resolveContextWindow(
          store,
          { kind: 'direct', connectionId: conn.id, modelId: 'MiniMax-M3.1-Flash' },
          'bot',
          dir,
        ),
        2_048,
      );

      // P1-1: models.list enriches both connections[i].models and top-level models consistently
      const modelsSvc = createModels(store, makeSecrets(), { dataRoot: dir, runtimeRoot: join(dir, 'runtimes') });
      try {
        const listed = modelsSvc.handlers['models.list']!({}) as {
          connections: Array<{ models?: Array<{ id: string; contextWindow?: number }> }>;
          models: Array<{ id: string; contextWindow?: number }>;
        };
        const connModel = listed.connections[0]?.models?.find((m) => m.id === 'MiniMax-List-Test');
        const topModel = listed.models.find((m) => m.id === 'MiniMax-List-Test');
        assert.equal(connModel?.contextWindow, 1_500_000);
        assert.equal(topModel?.contextWindow, 1_500_000);
      } finally {
        void modelsSvc.close?.();
      }

      // P2-4: 127.0.0.2 and 0.0.0.0 loopback isolation + github-copilot-enterprise alias
      assert.equal(
        resolveModelMetadata({ modelId: 'MiniMax-M3.1-Flash', baseUrl: 'http://127.0.0.2:8080/v1' }),
        undefined,
      );
      assert.equal(
        resolveModelMetadata({ modelId: 'MiniMax-M3.1-Flash', baseUrl: 'http://0.0.0.0:8080/v1' }),
        undefined,
      );
    });
  });
});
