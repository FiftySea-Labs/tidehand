import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpSessionPool, discoverAcpCatalog, executeAcpTurn } from '../../src/main/models/acp';
import { ChildProcesses } from '../../src/main/models/process';
import type { Connection, RuntimeInput } from '../../src/main/models/types';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP_AGENT = resolve(__dirname, '../fakes/fake-acp-agent.mjs');

function makeConnection(): Connection {
  return {
    id: 'conn-fake-acp',
    name: 'Fake ACP',
    kind: 'acp',
    identityEpoch: 1,
    config: {},
  } as Connection;
}

function makeRuntimeInput(
  workspaceDir: string,
  overrides: Partial<RuntimeInput> = {},
): {
  input: RuntimeInput;
  deltas: string[];
  thoughts: string[];
  asks: Array<Record<string, unknown>>;
} {
  const deltas: string[] = [];
  const thoughts: string[] = [];
  const asks: Array<Record<string, unknown>> = [];
  const controller = new AbortController();

  const input: RuntimeInput = {
    connection: makeConnection(),
    modelId: 'fake-acp-1',
    sessionMode: 'new_owned',
    messages: [{ role: 'user', text: 'hello acp' }],
    tools: [],
    signal: controller.signal,
    executionProfile: {
      workspacePath: workspaceDir,
      permissionPolicy: 'ask',
      allowShell: false,
      allowNetwork: false,
    },
    sent: () => {},
    accepted: () => {},
    delta: (chunk) => deltas.push(chunk),
    reasoningDelta: (chunk) => thoughts.push(chunk),
    callTool: async () => ({}),
    ask: async (details) => {
      asks.push(details);
      return { decision: 'allow' };
    },
    ...overrides,
  };

  return { input, deltas, thoughts, asks };
}

test('ACP resilience: discovers catalog models and splits leading <think> thoughts from answer deltas', async (t) => {
  const processes = new ChildProcesses();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-ws-'));
  t.after(() => {
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  const models = await discoverAcpCatalog({
    processes,
    command: process.execPath,
    args: [FAKE_ACP_AGENT, '--scenario=stream_and_thought'],
    cwd: ws,
    modelKeyPrefix: 'fake',
  });
  assert.equal(models.length, 2);
  assert.equal(models[0]?.modelId, 'fake-acp-1');
  assert.equal(models[0]?.modelKey, 'fake/fake-acp-1');
  assert.deepEqual(models[0]?.efforts, ['low', 'medium', 'high']);

  const { input, deltas, thoughts } = makeRuntimeInput(ws);
  const output = await executeAcpTurn(processes, input, {
    profileId: 'fake-acp',
    extractLeadingThoughts: true,
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=stream_and_thought'],
      cwd: ws,
      env: process.env,
    }),
  });

  assert.equal(thoughts.join(''), 'planning step');
  assert.match(deltas.join(''), /Final answer from ACP pid=\d+ turn=1/);
  assert.equal(output.handle, 'sess-fake-1');
  assert.equal(output.usage?.totalTokens, 165);
});

test('ACP resilience: permission gate blocks sensitive credential paths without prompting and allows explicit native allowlist', async (t) => {
  const processes = new ChildProcesses();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-perm-'));
  t.after(() => {
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  // 1. Sensitive credential path (~/.ssh/id_ed25519) must be fail-closed rejected automatically.
  const sensitiveRun = makeRuntimeInput(ws);
  await executeAcpTurn(processes, sensitiveRun.input, {
    profileId: 'fake-acp-sensitive',
    allowedNativeTools: [/^read_file$/i],
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=permission_sensitive_path'],
      cwd: ws,
      env: process.env,
    }),
  });
  assert.equal(sensitiveRun.deltas.join(''), 'permission:reject_once');
  assert.equal(sensitiveRun.asks.length, 0);

  // 2. Explicitly allowlisted native tool inside workspace is approved cleanly.
  const allowedRun = makeRuntimeInput(ws);
  await executeAcpTurn(processes, allowedRun.input, {
    profileId: 'fake-acp-native',
    allowedNativeTools: [/^web_search$/i],
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=permission_native_tool'],
      cwd: ws,
      env: process.env,
    }),
  });
  assert.equal(allowedRun.deltas.join(''), 'permission:allow_once');
});

test('ACP resilience: mid-stream AbortSignal cancels cleanly and subprocess crash surfaces error without hanging', async (t) => {
  const processes = new ChildProcesses();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-err-'));
  t.after(() => {
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  // 1. Cancel mid-stream via AbortController
  const cancelController = new AbortController();
  const cancelRun = makeRuntimeInput(ws, {
    signal: cancelController.signal,
    delta: (chunk) => {
      cancelRun.deltas.push(chunk);
      if (chunk.includes('partial-before-cancel')) {
        cancelController.abort();
      }
    },
  });

  await assert.rejects(() =>
    executeAcpTurn(processes, cancelRun.input, {
      profileId: 'fake-acp-cancel',
      prepareSpawn: async () => ({
        command: process.execPath,
        args: [FAKE_ACP_AGENT, '--scenario=cancel_mid_stream'],
        cwd: ws,
        env: process.env,
      }),
    }),
  );
  assert.equal(cancelRun.deltas.join(''), 'partial-before-cancel');

  // 2. Non-zero exit mid-turn surfaces structured failure quickly
  const crashRun = makeRuntimeInput(ws);
  await assert.rejects(() =>
    executeAcpTurn(processes, crashRun.input, {
      profileId: 'fake-acp-crash',
      prepareSpawn: async () => ({
        command: process.execPath,
        args: [FAKE_ACP_AGENT, '--scenario=crash_mid_turn'],
        cwd: ws,
        env: process.env,
      }),
    }),
  );
  assert.equal(crashRun.deltas.join(''), 'partial-before-crash');
});

test('ACP resilience: warm AcpSessionPool reuses the exact subprocess PID across sequential turns', async (t) => {
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-pool-'));
  t.after(() => {
    pool.close();
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  const profile = {
    profileId: 'fake-acp-warm',
    poolable: true,
    extractLeadingThoughts: true,
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=stream_and_thought'],
      cwd: ws,
      env: process.env,
    }),
  };

  const turn1 = makeRuntimeInput(ws, { sessionMode: 'new_owned' });
  const out1 = await executeAcpTurn(processes, turn1.input, profile, pool);
  const pid1 = /pid=(\d+)/.exec(turn1.deltas.join(''))?.[1];
  assert.ok(pid1, `Expected PID in turn1 output: ${turn1.deltas.join('')}`);
  assert.equal(out1.handle, 'sess-fake-1');

  const turn2 = makeRuntimeInput(ws, { sessionMode: 'resume_owned', handle: out1.handle });
  await executeAcpTurn(processes, turn2.input, profile, pool);
  const pid2 = /pid=(\d+)/.exec(turn2.deltas.join(''))?.[1];
  assert.equal(pid2, pid1, 'Warm ACP session pool must reuse the same subprocess PID on resumed turn');
  assert.match(turn2.deltas.join(''), /turn=2/);
});
