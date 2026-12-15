import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { Data, Execution, Run } from '../../shared/host';
import { createFlows } from '../domains/flows';
import { openWorkspace } from '../storage/sqlite';
import { createCodex } from './codex';
import { parseSemver, resolveCodexTurnEffort } from './codex-effort';
import { dispatch } from './dispatch';
import { TABLE } from './routes';
import type { ChildProcesses } from './process';
import type { Connection, Model, RuntimeInput } from './types';

function createFakeCodexServer(options: {
  serverVersion: string;
  completeImmediately?: boolean;
  onTurnStart?: (params: Data) => void;
}) {
  const startCalls: Data[] = [];
  const processes = {
    start: () => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: () => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.pid = 51515;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => {
        if (proc.exitCode === null) {
          proc.exitCode = 0;
          setImmediate(() => proc.emit('close', 0, null));
        }
        return true;
      };

      const send = (frame: Data) => {
        proc.stdout.write(`${JSON.stringify(frame)}\n`);
      };

      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += String(chunk);
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string; params?: Data };
          if (req.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                serverInfo: { name: 'codex-app-server', version: options.serverVersion },
              },
            });
          } else if (req.method === 'account/read') {
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: { account: { type: 'chatgpt', accountId: 'acct-1', email: 'dev@example.com' } },
            });
          } else if (req.method === 'thread/start') {
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                thread: { id: 'thr-1', ephemeral: true },
                activePermissionProfile: { id: 'tidehand-restricted' },
              },
            });
          } else if (req.method === 'turn/start') {
            const params = req.params ?? {};
            startCalls.push(params);
            options.onTurnStart?.(params);
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: { turn: { id: 'turn-1' } },
            });
            if (options.completeImmediately !== false) {
              setImmediate(() => {
                send({
                  jsonrpc: '2.0',
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-1', delta: 'ok' },
                });
                send({
                  jsonrpc: '2.0',
                  method: 'turn/completed',
                  params: { threadId: 'thr-1', turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } },
                });
              });
            }
          } else if (req.method === 'turn/interrupt') {
            send({ jsonrpc: '2.0', id: req.id, result: {} });
          }
        }
      });

      return proc as unknown as ChildProcessWithoutNullStreams;
    },
  } as unknown as ChildProcesses;

  return { processes, startCalls };
}

function makeCodexConnection(): Connection {
  return {
    id: 'conn-codex-1',
    version: 1,
    name: 'Codex Test',
    kind: 'codex',
    enabled: true,
    identityEpoch: 1,
    authMode: 'subscription',
    profileId: '00000000-0000-4000-8000-000000000001',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
}

test('Codex CLI < 0.177.0 clamps persistent effort to ultra while >= 0.177.0 preserves persistent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-codex-effort-'));
  try {
    const oldServer = createFakeCodexServer({ serverVersion: '0.176.5' });
    const oldCodex = createCodex(oldServer.processes, root, undefined, async () => '/usr/bin/codex');
    await oldCodex.run({
      connection: makeCodexConnection(),
      modelId: 'gpt-5.4',
      effort: 'persistent',
      credentials: {},
      probe: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(oldServer.startCalls[0]?.effort, 'ultra', 'Codex CLI 0.176.5 must clamp persistent effort to ultra');

    const newServer = createFakeCodexServer({ serverVersion: '0.177.0' });
    const newCodex = createCodex(newServer.processes, root, undefined, async () => '/usr/bin/codex');
    await newCodex.run({
      connection: makeCodexConnection(),
      modelId: 'gpt-5.4',
      effort: 'persistent',
      credentials: {},
      probe: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(newServer.startCalls[0]?.effort, 'persistent', 'Codex CLI 0.177.0 must preserve persistent effort');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex persistent effort relaxes idle timeout to 24h while normal effort times out at 3m', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-codex-timeout-'));
  try {
    // Normal effort ('high') must time out after 3 minutes (180_000ms)
    let resolveNormalTurnStarted!: () => void;
    const normalTurnStarted = new Promise<void>((r) => {
      resolveNormalTurnStarted = r;
    });
    const normalServer = createFakeCodexServer({
      serverVersion: '0.177.0',
      completeImmediately: false,
      onTurnStart: () => resolveNormalTurnStarted(),
    });
    const normalCodex = createCodex(normalServer.processes, root, undefined, async () => '/usr/bin/codex');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let normalError: unknown;
    const normalRun = normalCodex
      .run({
        connection: makeCodexConnection(),
        modelId: 'gpt-5.4',
        effort: 'high',
        credentials: {},
        probe: true,
        messages: [{ role: 'user', content: 'think' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      })
      .catch((err) => {
        normalError = err;
      });

    // Wait deterministically until turn/start has been received and completion() idle timer is armed.
    await normalTurnStarted;
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(180_000);
    await normalRun;
    assert.ok(normalError && typeof normalError === 'object', 'normal effort must time out at 3m');
    assert.equal((normalError as { code?: string }).code, 'MODEL_PROTOCOL_TIMEOUT');
    assert.equal((normalError as { details?: Data }).details?.timeoutMs, 180_000);

    // Persistent effort on 0.177.0 must NOT time out at 3m and must carry 24h idle timeout
    let resolvePersistentTurnStarted!: () => void;
    const persistentTurnStarted = new Promise<void>((r) => {
      resolvePersistentTurnStarted = r;
    });
    const persistentServer = createFakeCodexServer({
      serverVersion: '0.177.0',
      completeImmediately: false,
      onTurnStart: () => resolvePersistentTurnStarted(),
    });
    const persistentCodex = createCodex(persistentServer.processes, root, undefined, async () => '/usr/bin/codex');
    let persistentError: unknown;
    let persistentSettled = false;
    const ac = new AbortController();
    const persistentRun = persistentCodex
      .run({
        connection: makeCodexConnection(),
        modelId: 'gpt-5.4',
        effort: 'persistent',
        credentials: {},
        probe: true,
        messages: [{ role: 'user', content: 'deep think' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: ac.signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      })
      .then(() => {
        persistentSettled = true;
      })
      .catch((err) => {
        persistentSettled = true;
        persistentError = err;
      });

    await persistentTurnStarted;
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    // Advance 10 minutes — normal 3m timeout would have fired, 24h must still be alive
    t.mock.timers.tick(10 * 60_000);
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(persistentSettled, false, 'persistent effort must not time out at 3m / 10m');

    // Advance remaining up to 24h -> must time out with 24h timeoutMs
    t.mock.timers.tick(24 * 60 * 60_000);
    await persistentRun;
    assert.equal((persistentError as { code?: string })?.code, 'MODEL_PROTOCOL_TIMEOUT');
    assert.equal((persistentError as { details?: Data })?.details?.timeoutMs, 24 * 60 * 60_000);
    t.mock.timers.reset();
  } finally {
    t.mock.timers.reset();
    rmSync(root, { recursive: true, force: true });
  }
});

test('M1: parseSemver and resolveCodexTurnEffort handle v-prefix and prerelease versions properly', () => {
  assert.deepEqual(parseSemver('v0.176.5'), { major: 0, minor: 176, patch: 5 });
  assert.deepEqual(parseSemver('codex-cli/v0.176.5'), { major: 0, minor: 176, patch: 5 });
  assert.deepEqual(parseSemver('0.177.0-rc.1'), { major: 0, minor: 177, patch: 0, prerelease: 'rc.1' });

  assert.equal(resolveCodexTurnEffort('persistent', 'v0.176.5'), 'ultra', 'v0.176.5 must clamp persistent to ultra');
  assert.equal(
    resolveCodexTurnEffort('persistent', '0.177.0-rc.1'),
    'ultra',
    'prerelease 0.177.0-rc.1 is < 0.177.0 per semver and must clamp persistent to ultra',
  );
  assert.equal(
    resolveCodexTurnEffort('persistent', 'v0.177.0-beta.2'),
    'ultra',
    'v0.177.0-beta.2 must clamp persistent to ultra',
  );
  assert.equal(resolveCodexTurnEffort('persistent', 'v0.177.0'), 'persistent');
  assert.equal(resolveCodexTurnEffort('persistent', '0.178.0-rc.1'), 'persistent');
});

test('M1: flows.save and dispatch clamp persistent effort for Flows and scheduled runs while preserving it for interactive BOT runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-m1-persistent-clamp-'));
  const store = openWorkspace(dir);
  try {
    // 1. flows.save clamps selection.effort = 'persistent' -> 'xhigh'
    const flows = createFlows(store, {
      start: () => ({ id: 'run-x' }),
    } as unknown as Parameters<typeof createFlows>[1]);
    const savedFlow = flows.handlers['flows.save']!({
      name: 'Automated Flow',
      goal: 'Summarize repo',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Summarize', required: true }],
      output: 'Summary',
      selection: { kind: 'direct', connectionId: 'conn-codex-1', modelId: 'gpt-5.4', effort: 'persistent' },
    }) as { selection?: { effort?: string } };
    assert.equal(savedFlow.selection?.effort, 'xhigh', 'flows.save must clamp persistent effort down to xhigh');

    // 2. dispatch clamps persistent for flow & schedule runs, preserves persistent for interactive bot_message
    const conn: Connection = {
      id: 'conn-codex-1',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'subscription',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const model: Model = {
      id: 'm-codex-1',
      connectionId: 'conn-codex-1',
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'persistent'],
    };
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    const runWith = async (
      executorKind: 'bot' | 'flow',
      trigger: Run['request']['trigger'],
    ): Promise<string | undefined> => {
      let seenEffort: string | undefined;
      await dispatch(
        store,
        { get: async () => undefined, set: async () => {}, remove: async () => {} },
        {
          codex: {
            tools: true,
            run: async (input: RuntimeInput) => {
              seenEffort = input.effort;
              input.sent();
              input.accepted();
              return { text: 'ok' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: {
            id: `run-${executorKind}-${trigger}`,
            status: 'running',
            lastSeq: 0,
            createdAt: Date.now(),
            text: '',
            request: {
              requestId: `req-${executorKind}-${trigger}`,
              trigger,
              executor: { kind: executorKind, id: `${executorKind}-1` },
              target: executorKind === 'flow' ? { flowId: 'flow-1' } : { sessionId: 'sess-1' },
              input: {},
            },
          },
          prepared: {
            messages: [{ role: 'user', content: 'hi' }],
            selection: { kind: 'direct', connectionId: 'conn-codex-1', modelId: 'gpt-5.4', effort: 'persistent' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => 'att-1',
          phase: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        } satisfies Execution,
      );
      return seenEffort;
    };

    assert.equal(await runWith('flow', 'flow_manual'), 'xhigh', 'dispatch must clamp persistent effort for Flow runs');
    assert.equal(await runWith('bot', 'schedule'), 'xhigh', 'dispatch must clamp persistent effort for scheduled runs');
    assert.equal(
      await runWith('bot', 'bot_message'),
      'persistent',
      'dispatch must preserve persistent effort for interactive BOT chat runs',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
