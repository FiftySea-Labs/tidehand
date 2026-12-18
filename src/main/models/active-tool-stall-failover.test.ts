import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Run, type ToolDefinition } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { dispatch } from './dispatch';
import { isActiveToolStallCutoff } from './dispatch-diagnostics';
import { attachStepRelaySnapshot, buildStepRelaySnapshot } from './step-relay';
import { RunError, type Connection } from './types';

function makeStoreWithTwoCandidateRoute(dir: string) {
  const store = openWorkspace(dir);
  const specs = [
    { id: 'conn-primary', name: 'MiniMax (CN)', modelId: 'DeepSeek-Flash', presetId: 'minimax-cn' },
    { id: 'conn-backup', name: 'DeepSeek', modelId: 'deepseek-flash', presetId: 'deepseek' },
  ];
  for (const spec of specs) {
    store.put<Connection>('model_connections', {
      id: spec.id,
      version: 1,
      name: spec.name,
      kind: 'pi',
      presetId: spec.presetId,
      protocol: 'openai-chat',
      baseUrl: `https://${spec.id}.example.invalid/v1`,
      enabled: true,
      acceptTasks: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put('models', {
      id: `${spec.id}/${spec.modelId}`,
      connectionId: spec.id,
      identityEpoch: 1,
      modelId: spec.modelId,
      name: spec.modelId,
      modelKey: `${spec.id}/${spec.modelId}`,
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
    });
  }
  store.put('model_routes', {
    id: 'route-primary-backup',
    version: 1,
    name: 'Primary + Backup',
    kind: 'modelRoute',
    strategy: 'priority',
    autoFallback: true,
    enabled: true,
    windows: [],
    candidates: specs.map((spec) => ({
      connectionId: spec.id,
      modelId: spec.modelId,
      enabled: true,
      weight: 1,
    })),
  });
  store.put('model_settings', { id: 'handoff-policy', policy: 'trust_configured_routes' });
  return store;
}

function makeScheduledRun(id: string): Run {
  return {
    id,
    status: 'running',
    lastSeq: 0,
    createdAt: 1,
    text: '',
    request: {
      requestId: `req-${id}`,
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-news' },
      target: { sessionId: 'sess-news' },
      origin: { scheduleId: 'sch-news' },
      input: { text: 'Morning community digest' },
    },
  };
}

test('isActiveToolStallCutoff detects MODEL_TURN_STALL_TIMEOUT with non-empty activeTools only', () => {
  assert.equal(isActiveToolStallCutoff('MODEL_TURN_STALL_TIMEOUT', { activeTools: ['browser_open'] }), true);
  assert.equal(isActiveToolStallCutoff('MODEL_TURN_STALL_TIMEOUT', { activeTools: [] }), false);
  assert.equal(isActiveToolStallCutoff('MODEL_TURN_STALL_TIMEOUT', { activeTools: ['   '] }), false);
  assert.equal(isActiveToolStallCutoff('MODEL_TURN_STALL_TIMEOUT', undefined), false);
  assert.equal(isActiveToolStallCutoff('MODEL_PROTOCOL_TIMEOUT', { activeTools: ['browser_open'] }), false);
});

test('AC-4: MODEL_TURN_STALL_TIMEOUT with activeTools suppresses midTurnFallback, stepRelay, and switchOffer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-active-tool-stall-'));
  const store = makeStoreWithTwoCandidateRoute(dir);
  const tools: ToolDefinition[] = [
    { name: 'browser_open', description: 'Open URL', inputSchema: { type: 'object', properties: {} } },
    { name: 'list_files', description: 'List files', inputSchema: { type: 'object', properties: {} } },
  ];
  try {
    const attemptedModels: string[] = [];
    const phases: Array<{ phase: string; evidence?: Data }> = [];
    await assert.rejects(
      () =>
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                attemptedModels.push(input.modelId);
                input.sent();
                input.accepted();
                await input.callTool('c-1', 'list_files', {});
                const stallErr = new HostError('MODEL_TURN_STALL_TIMEOUT', {
                  timeoutKind: 'stall',
                  timeoutMs: 2_700_000,
                  lastEventType: 'tool_start:browser_open',
                  msSinceLastEvent: 2_700_005,
                  activeTools: ['browser_open'],
                });
                const relaySnap = buildStepRelaySnapshot([
                  {
                    stepSeq: 1,
                    id: 'c-1',
                    name: 'list_files',
                    logicalName: 'list_files',
                    arguments: {},
                    resultSummary: 'ok',
                    isError: false,
                    mutatingConfirmed: false,
                  },
                ]);
                attachStepRelaySnapshot(stallErr, relaySnap);
                throw stallErr;
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-active-tool-stall'),
            prepared: {
              messages: [{ role: 'user', content: 'Fetch community digest' }],
              selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
              sessionMode: 'new_ephemeral',
              tools,
            },
            signal: new AbortController().signal,
            attempt: () => `att-${attemptedModels.length + 1}`,
            phase: (_att, phase, evidence) => phases.push({ phase, evidence }),
            delta: () => {},
            callTool: async () => ({ files: [] }),
            ask: async () => ({ decision: 'allow' }),
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'MODEL_TURN_STALL_TIMEOUT');
        assert.deepEqual(err.details?.activeTools, ['browser_open']);
        assert.equal(err.details?.switchOffer, undefined);
        return true;
      },
    );
    assert.deepEqual(attemptedModels, ['DeepSeek-Flash']);
    assert.equal(
      phases.some((p) => p.evidence?.midTurnFallback === true || p.evidence?.stepRelay === true),
      false,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4b: MODEL_TURN_STALL_TIMEOUT with activeTools after external mutation fails closed as EXECUTION_UNKNOWN without stepRelay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-active-tool-stall-mut-'));
  const store = makeStoreWithTwoCandidateRoute(dir);
  const tools: ToolDefinition[] = [
    { name: 'run_shell', description: 'Run shell', inputSchema: { type: 'object', properties: {} } },
    { name: 'browser_read', description: 'Read page', inputSchema: { type: 'object', properties: {} } },
  ];
  try {
    const attemptedModels: string[] = [];
    await assert.rejects(
      () =>
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                attemptedModels.push(input.modelId);
                input.sent();
                input.accepted();
                await input.callTool('c-shell', 'run_shell', { command: 'echo hi' });
                const stallErr = new HostError('MODEL_TURN_STALL_TIMEOUT', {
                  timeoutKind: 'stall',
                  timeoutMs: 2_700_000,
                  lastEventType: 'tool_start:browser_read',
                  msSinceLastEvent: 2_700_005,
                  activeTools: ['browser_read'],
                });
                const relaySnap = buildStepRelaySnapshot([
                  {
                    stepSeq: 1,
                    id: 'c-shell',
                    name: 'run_shell',
                    logicalName: 'run_shell',
                    arguments: { command: 'echo hi' },
                    resultSummary: 'hi',
                    isError: false,
                    mutatingConfirmed: true,
                  },
                ]);
                attachStepRelaySnapshot(stallErr, relaySnap);
                throw stallErr;
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-active-tool-stall-mut'),
            prepared: {
              messages: [{ role: 'user', content: 'Track repo updates' }],
              selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
              sessionMode: 'new_ephemeral',
              tools,
            },
            signal: new AbortController().signal,
            attempt: () => `att-${attemptedModels.length + 1}`,
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ stdout: 'hi' }),
            ask: async () => ({ decision: 'allow' }),
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'EXECUTION_UNKNOWN');
        assert.equal(err.details?.code, 'MODEL_TURN_STALL_TIMEOUT');
        assert.deepEqual(err.details?.activeTools, ['browser_read']);
        return true;
      },
    );
    assert.deepEqual(attemptedModels, ['DeepSeek-Flash']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-5: genuine model-side MODEL_TURN_STALL_TIMEOUT (no activeTools) still triggers automatic midTurnFallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-model-side-stall-'));
  const store = makeStoreWithTwoCandidateRoute(dir);
  const tools: ToolDefinition[] = [
    { name: 'list_files', description: 'List files', inputSchema: { type: 'object', properties: {} } },
  ];
  try {
    const attemptedModels: string[] = [];
    const phases: Array<{ phase: string; evidence?: Data }> = [];
    const res = await dispatch(
      store,
      { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
      {
        pi: {
          tools: true,
          run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
            attemptedModels.push(input.modelId);
            input.sent();
            input.accepted();
            if (input.modelId === 'DeepSeek-Flash') {
              await input.callTool('c-1', 'list_files', {});
              throw new RunError('MODEL_TURN_STALL_TIMEOUT', 'failed', false, {
                timeoutKind: 'stall',
                timeoutMs: 2_700_000,
                lastEventType: 'tool_end:list_files',
                msSinceLastEvent: 2_700_005,
              });
            }
            input.delta('Recovered on backup model');
            return { text: 'Recovered on backup model' };
          },
        },
      } as unknown as Parameters<typeof dispatch>[2],
      {
        run: makeScheduledRun('run-model-side-stall'),
        prepared: {
          messages: [{ role: 'user', content: 'Summarize files' }],
          selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
          sessionMode: 'new_ephemeral',
          tools,
        },
        signal: new AbortController().signal,
        attempt: () => `att-${attemptedModels.length + 1}`,
        phase: (_att, phase, evidence) => phases.push({ phase, evidence }),
        delta: () => {},
        callTool: async () => ({ files: ['a.md'] }),
        ask: async () => ({ decision: 'allow' }),
      },
    );
    assert.equal(res.text, 'Recovered on backup model');
    assert.deepEqual(attemptedModels, ['DeepSeek-Flash', 'deepseek-flash']);
    assert.ok(phases.some((p) => p.phase === 'terminal' && p.evidence?.midTurnFallback === true));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
