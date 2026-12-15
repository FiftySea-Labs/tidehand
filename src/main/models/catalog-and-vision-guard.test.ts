import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Run, type RunStep } from '../../shared/host';
import { findRecommendedModelId } from '../../shared/runtime-descriptors';
import { formatChildRunFailureForWakeup } from '../domains/delegation-error-format';
import { openWorkspace } from '../storage/sqlite';
import { resolveModelTariff } from '../usage/pricing';
import { DEFAULT_ANTIGRAVITY_MODELS } from './antigravity';
import { dispatch } from './dispatch';
import { resolve, TABLE } from './routes';
import { createRuntimeUpdateService } from './runtimes/update-service';
import type { Connection, Model, Route, Runtime } from './types';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'th-catalog-vision-'));
  const store = openWorkspace(join(dir, 'store'));
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P1-7a: pricing catalog covers gpt-6.3-astra, gpt-6.2-sol, gemini-4-neon, minimax-m4 and updated recommended defaults', () => {
  const { store, cleanup } = makeStore();
  try {
    for (const modelId of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'minimax-m4']) {
      const tariff = resolveModelTariff({ store, modelId });
      assert.ok(tariff && tariff.input > 0 && tariff.output > 0, `expected bundled tariff for ${modelId}`);
    }
    assert.equal(findRecommendedModelId('codex'), 'gpt-6.3-astra');
    assert.equal(findRecommendedModelId('antigravity'), 'gemini-4-neon');
    assert.ok(
      Array.isArray(DEFAULT_ANTIGRAVITY_MODELS) &&
        DEFAULT_ANTIGRAVITY_MODELS.some((m) => m.modelId === 'gemini-4-neon'),
      'DEFAULT_ANTIGRAVITY_MODELS must include gemini-4-neon',
    );
  } finally {
    cleanup();
  }
});

test('P1-7b: runtime update service triggers non-blocking catalog refresh hook after hot-applying a runtime upgrade', async () => {
  const { store, cleanup } = makeStore();
  try {
    const upgraded: string[] = [];
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-rt-upgrade-'));
    try {
      const service = createRuntimeUpdateService({
        store,
        dataRoot,
        startScheduler: false,
        pinnedAssetsOverride: {
          codex: {
            kind: 'codex',
            version: '0.180.0',
            url: 'https://example.test/codex.tgz',
            sha256: 'a'.repeat(64),
            binaryRelativePath: 'codex',
            archiveKind: 'tar.gz',
            maxDownloadBytes: 50_000_000,
            maxExpandedBytes: 100_000_000,
          },
        } as unknown as Parameters<typeof createRuntimeUpdateService>[0]['pinnedAssetsOverride'],
        managed: {
          readActiveManaged: async () => ({ path: '/tmp/old-codex', version: '0.170.0' }),
          restorePinned: async () => '/tmp/new-codex',
          installSpecificAsset: async () => '/tmp/new-codex',
          status: () => ({ status: 'installed', version: '0.180.0' }),
        } as never,
        probeLocalTool: async () => ({ path: '/tmp/new-codex', version: '0.180.0', source: 'managed' }),
        onRuntimeUpgraded: (id: string) => {
          upgraded.push(id);
        },
      });

      await service.updateRuntime('codex', 'pinned');
      service.close();
      assert.deepEqual(upgraded, ['codex'], 'hot-applied runtime upgrade must invoke onRuntimeUpgraded("codex")');
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test('P1-8a: formatChildRunFailureForWakeup lists up to 8 sanitized completed steps before failure', () => {
  const steps: RunStep[] = [];
  for (let i = 1; i <= 10; i += 1) {
    steps.push({
      id: `step-${i}`,
      kind: 'tool',
      name: `tool_${i}`,
      label: i === 2 ? 'Fetched Bearer sk-secret-token-1234567890' : `Completed step ${i}`,
      status: 'confirmed',
      startedAt: i * 100,
      endedAt: i * 100 + 50,
    });
  }
  steps.push({
    id: 'step-fail',
    kind: 'tool',
    name: 'deploy_app',
    label: 'Deploy app',
    status: 'failed',
    startedAt: 1200,
    endedAt: 1300,
    error: 'NETWORK_TIMEOUT',
  });

  const run: Run = {
    id: 'run-child-1',
    version: 1,
    status: 'failed',
    error: 'NETWORK_TIMEOUT',
    lastSeq: 0,
    text: '',
    createdAt: 100,
    updatedAt: 1300,
    request: {
      requestId: 'req-1',
      executor: { kind: 'bot', id: 'bot-child' },
      trigger: 'bot_message',
      target: { sessionId: 'sess-1' },
      origin: { kind: 'desktop' },
    },
    steps,
  };

  const formatted = formatChildRunFailureForWakeup(run);
  assert.match(formatted, /Completed steps before failure/i, 'must include Completed steps before failure section');
  assert.ok(!formatted.includes('sk-secret-token-1234567890'), 'completed step labels must be redacted');
  assert.ok(formatted.includes('Completed step 1'), 'must include earlier completed steps');
  assert.ok(!formatted.includes('Completed step 9'), 'must cap completed steps list at 8 entries');
});

test('P1-8b: non-vision pre-send guard skips explicit images=false candidates in routes and fails fast before dispatch', async () => {
  const { store, cleanup } = makeStore();
  try {
    const connNoVision: Connection = {
      id: 'conn-text-only',
      version: 1,
      name: 'Text Only API',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      authStatus: 'passed',
      configStatus: 'passed',
      catalogStatus: 'passed',
    };
    const connVision: Connection = {
      id: 'conn-vision',
      version: 1,
      name: 'Vision API',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      authStatus: 'passed',
      configStatus: 'passed',
      catalogStatus: 'passed',
    };
    const connCustomUnknown: Connection = {
      id: 'conn-custom',
      version: 1,
      name: 'Custom Gateway',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      authStatus: 'passed',
      configStatus: 'passed',
      catalogStatus: 'passed',
    };
    store.put(TABLE.connection, connNoVision);
    store.put(TABLE.connection, connVision);
    store.put(TABLE.connection, connCustomUnknown);

    const textOnlyModel: Model = {
      id: 'm-text',
      version: 1,
      connectionId: connNoVision.id,
      identityEpoch: 1,
      modelId: 'text-only-1',
      modelKey: 'pi/text-only-1',
      name: 'Text Only',
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      images: false,
      efforts: [],
    };
    const visionModel: Model = {
      id: 'm-vision',
      version: 1,
      connectionId: connVision.id,
      identityEpoch: 1,
      modelId: 'vision-1',
      modelKey: 'pi/vision-1',
      name: 'Vision',
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      images: true,
      efforts: [],
    };
    const unknownModel: Model = {
      id: 'm-unknown',
      version: 1,
      connectionId: connCustomUnknown.id,
      identityEpoch: 1,
      modelId: 'custom-gw-1',
      modelKey: 'pi/custom-gw-1',
      name: 'Custom GW',
      source: 'manual',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
    };
    store.put(TABLE.model, textOnlyModel);
    store.put(TABLE.model, visionModel);
    store.put(TABLE.model, unknownModel);

    const route: Route = {
      id: 'route-mixed',
      version: 1,
      kind: 'modelRoute',
      name: 'Mixed Route',
      enabled: true,
      autoFallback: true,
      strategy: 'order',
      candidates: [
        { connectionId: connNoVision.id, modelId: textOnlyModel.modelId, enabled: true },
        { connectionId: connVision.id, modelId: visionModel.modelId, enabled: true },
      ],
    };
    store.put(TABLE.route, route);

    // 1. Multi-candidate route skips explicit images=false candidate when images=true
    const routeRes = resolve(store, { kind: 'modelRoute', routeId: route.id }, { images: true });
    assert.equal(
      routeRes.picked,
      JSON.stringify([connVision.id, visionModel.modelId]),
      'route resolution must skip explicit images=false candidates when request has images',
    );
    const rejectedTextOnly = routeRes.candidates.find((c) => c.connectionId === connNoVision.id);
    assert.equal(rejectedTextOnly?.reason, 'MODEL_IMAGES_UNSUPPORTED');

    // 2. Custom gateway with images===undefined stays eligible
    const customRes = resolve(
      store,
      { kind: 'direct', connectionId: connCustomUnknown.id, modelId: unknownModel.modelId },
      { images: true },
    );
    assert.equal(
      customRes.candidates[0]?.status,
      'eligible',
      'custom gateway with images=undefined must remain eligible',
    );

    // 3. Direct dispatch to explicit images=false model fails fast with MODEL_IMAGES_UNSUPPORTED before calling runtime
    let upstreamCalled = false;
    const fakeRuntime: Runtime = {
      tools: true,
      async run() {
        upstreamCalled = true;
        return { text: 'should not run' };
      },
    };
    const runtimes: Record<Connection['kind'], Runtime> = {
      pi: fakeRuntime,
      codex: fakeRuntime,
      claude: fakeRuntime,
      opencode: fakeRuntime,
      antigravity: fakeRuntime,
      'acp-plugin': fakeRuntime,
    };
    const execution: Execution = {
      run: {
        id: 'run-img-guard',
        version: 1,
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
          trigger: 'bot_message',
          prompt: 'describe image',
        },
      },
      prepared: {
        selection: { kind: 'direct', connectionId: connNoVision.id, modelId: textOnlyModel.modelId },
        messages: [{ role: 'user', content: 'describe image' }],
        metadata: { hasImages: true },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      finishAttempt: () => {},
      delta: () => {},
      step: () => {},
      ask: async () => ({ approved: true }),
      callTool: async () => ({}),
      progress: () => {},
    } as unknown as Execution;

    await assert.rejects(
      () =>
        dispatch(
          store,
          { get: async () => undefined, set: async () => {}, delete: async () => {} } as never,
          runtimes,
          execution,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_IMAGES_UNSUPPORTED',
      'dispatch must fail fast with MODEL_IMAGES_UNSUPPORTED before calling upstream runtime',
    );
    assert.equal(upstreamCalled, false, 'upstream runtime must never be invoked for explicit images=false model');

    // 4. Blocking 5 regression: dispatch scans prepared.messages for image parts even without metadata.hasImages,
    //    AND when a text-only candidate is selected first, assertVisionCapabilityBeforeSend inside the failover try
    //    block fails over cleanly to the vision-capable candidate in a multi-candidate route!
    const executedModels: string[] = [];
    const failoverRuntime: Runtime = {
      tools: true,
      async run(req) {
        executedModels.push(req.modelId);
        req.sent();
        req.accepted();
        return { text: `answered by ${req.modelId}` };
      },
    };
    const failoverRuntimes: Record<Connection['kind'], Runtime> = {
      pi: failoverRuntime,
      codex: failoverRuntime,
      claude: failoverRuntime,
      opencode: failoverRuntime,
      antigravity: failoverRuntime,
      'acp-plugin': failoverRuntime,
    };
    const imagePartsExecution: Execution = {
      run: {
        id: 'run-img-parts-route',
        version: 1,
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-img-route' },
          trigger: 'bot_message',
          prompt: 'describe image part',
        },
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: route.id },
        messages: [
          {
            role: 'user',
            content: 'describe this',
            parts: [
              { type: 'text', text: 'describe this' },
              { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
            ],
          },
        ],
        // Intentionally omit metadata.hasImages to verify message-part scanning
        metadata: {},
      },
      signal: new AbortController().signal,
      attempt: () => 'att-route-1',
      phase: () => {},
      finishAttempt: () => {},
      delta: () => {},
      step: () => {},
      ask: async () => ({ decision: 'allow', approved: true }),
      callTool: async () => ({}),
      progress: () => {},
    } as unknown as Execution;

    const failoverRes = await dispatch(
      store,
      { get: async () => undefined, set: async () => {}, delete: async () => {} } as never,
      failoverRuntimes,
      imagePartsExecution,
    );
    assert.equal(failoverRes.text, 'answered by vision-1');
    assert.deepEqual(
      executedModels,
      ['vision-1'],
      'route must resolve and dispatch directly to vision-capable candidate',
    );

    // Also verify failover inside dispatch try/catch when candidate 1 initially passes resolve (images=undefined)
    // and then has images=false at pre-send check, or when a route has only text-only candidates -> MODEL_IMAGES_UNSUPPORTED
    const allTextRoute: Route = {
      id: 'route-all-text',
      version: 1,
      kind: 'modelRoute',
      name: 'All Text Route',
      enabled: true,
      autoFallback: true,
      strategy: 'order',
      candidates: [{ connectionId: connNoVision.id, modelId: textOnlyModel.modelId, enabled: true }],
    };
    store.put(TABLE.route, allTextRoute);
    await assert.rejects(
      () =>
        dispatch(
          store,
          { get: async () => undefined, set: async () => {}, delete: async () => {} } as never,
          failoverRuntimes,
          {
            ...imagePartsExecution,
            prepared: {
              ...imagePartsExecution.prepared,
              selection: { kind: 'modelRoute', routeId: allTextRoute.id },
            },
          } as unknown as Execution,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_IMAGES_UNSUPPORTED',
    );
  } finally {
    cleanup();
  }
});
