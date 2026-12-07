import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpSessionPool, discoverAcpCatalog, executeAcpTurn } from '../../src/main/models/acp';
import { ChildProcesses } from '../../src/main/models/process';
import { RunError, type Connection, type RuntimeInput } from '../../src/main/models/types';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP_AGENT = resolve(__dirname, '../fakes/fake-acp-agent.mjs');

function makeConnection(): Connection {
  return {
    id: 'conn-fake-acp',
    version: 1,
    name: 'Fake ACP',
    kind: 'codex',
    enabled: true,
    identityEpoch: 1,
    config: {},
  };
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
      return { region: 'us-west-2' };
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

test('ACP resilience: permission gate blocks in-workspace sensitive credentials and disallowed native tools, allows allowlisted tools, and routes elicitation/create to ask', async (t) => {
  const processes = new ChildProcesses();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-perm-'));
  mkdirSync(join(ws, '.ssh'), { recursive: true });
  writeFileSync(join(ws, '.ssh', 'id_ed25519'), 'PRIVATE-KEY-FIXTURE', 'utf8');
  writeFileSync(join(ws, 'notes.txt'), 'safe notes', 'utf8');
  t.after(() => {
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  // 1. In-workspace sensitive credential path (${ws}/.ssh/id_ed25519) passes workspace root check
  //    but MUST still be fail-closed rejected by `isSensitiveCredentialPath`.
  const sensitiveRun = makeRuntimeInput(ws);
  await executeAcpTurn(processes, sensitiveRun.input, {
    profileId: 'fake-acp-sensitive',
    allowedNativeTools: [/^read_file$/i],
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=permission_in_workspace_sensitive'],
      cwd: ws,
      env: process.env,
    }),
  });
  assert.equal(sensitiveRun.deltas.join(''), 'permission:reject_once');
  assert.equal(sensitiveRun.asks.length, 0);

  // 2. Non-allowlisted native tool inside workspace is rejected fail-closed.
  const disallowedRun = makeRuntimeInput(ws);
  await executeAcpTurn(processes, disallowedRun.input, {
    profileId: 'fake-acp-disallowed',
    allowedNativeTools: [/^web_search$/i],
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=permission_disallowed_native'],
      cwd: ws,
      env: process.env,
    }),
  });
  assert.equal(disallowedRun.deltas.join(''), 'permission:reject_once');

  // 3. Explicitly allowlisted native web_search is approved cleanly when allowNativeWeb is enabled.
  const allowedRun = makeRuntimeInput(ws, {
    executionProfile: {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: false,
      allowNativeShell: false,
      allowNativeWeb: true,
      workspacePath: ws,
      permissionPolicy: 'ask',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      computerUseEnabled: false,
    },
  });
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

  // 4. `elicitation/create` routes interactively to TideHand's `input.ask` callback and returns its payload.
  const elicitationRun = makeRuntimeInput(ws);
  await executeAcpTurn(processes, elicitationRun.input, {
    profileId: 'fake-acp-elicit',
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=elicitation_prompt'],
      cwd: ws,
      env: process.env,
    }),
  });
  assert.equal(elicitationRun.asks.length, 1);
  assert.equal(elicitationRun.asks[0]?.message, 'Confirm deployment region?');
  assert.equal(elicitationRun.deltas.join(''), 'elicitation:accept:us-west-2');
});

test('ACP resilience: mid-stream AbortSignal cancels with classified RunError and crash surfaces RunError', async (t) => {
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

  await assert.rejects(
    () =>
      executeAcpTurn(processes, cancelRun.input, {
        profileId: 'fake-acp-cancel',
        prepareSpawn: async () => ({
          command: process.execPath,
          args: [FAKE_ACP_AGENT, '--scenario=cancel_mid_stream'],
          cwd: ws,
          env: process.env,
        }),
      }),
    (err: unknown) => err instanceof Error && err.message === 'EXECUTION_CANCELLED',
  );
  assert.equal(cancelRun.deltas.join(''), 'partial-before-cancel');

  // 2. Non-zero exit mid-turn surfaces classified runtime disconnect error without hanging
  const crashRun = makeRuntimeInput(ws);
  await assert.rejects(
    () =>
      executeAcpTurn(processes, crashRun.input, {
        profileId: 'fake-acp-crash',
        prepareSpawn: async () => ({
          command: process.execPath,
          args: [FAKE_ACP_AGENT, '--scenario=crash_mid_turn'],
          cwd: ws,
          env: process.env,
        }),
      }),
    (err: unknown) =>
      err instanceof Error &&
      ((err instanceof RunError && err.code.startsWith('MODEL_RUNTIME_')) ||
        err.message === 'MODEL_RUNTIME_DISCONNECTED'),
  );
  assert.equal(crashRun.deltas.join(''), 'partial-before-crash');
});

test('ACP resilience: warm AcpSessionPool reuses subprocess PID on healthy turns and evicts + respawns on crash', async (t) => {
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const ws = mkdtempSync(join(tmpdir(), 'tidehand-acp-pool-'));
  t.after(() => {
    pool.close();
    processes.close();
    rmSync(ws, { recursive: true, force: true });
  });

  const healthyProfile = {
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
  const out1 = await executeAcpTurn(processes, turn1.input, healthyProfile, pool);
  const pid1 = /pid=(\d+)/.exec(turn1.deltas.join(''))?.[1];
  assert.ok(pid1, `Expected PID in turn1 output: ${turn1.deltas.join('')}`);
  assert.equal(out1.handle, 'sess-fake-1');

  const turn2 = makeRuntimeInput(ws, { sessionMode: 'resume_owned', handle: out1.handle });
  await executeAcpTurn(processes, turn2.input, healthyProfile, pool);
  const pid2 = /pid=(\d+)/.exec(turn2.deltas.join(''))?.[1];
  assert.equal(pid2, pid1, 'Warm ACP session pool must reuse the same subprocess PID on resumed turn');
  assert.match(turn2.deltas.join(''), /turn=2/);

  // Pooled subprocess crash on turn 2 must evict the broken warm session and allow clean respawn.
  const crashPool = new AcpSessionPool();
  t.after(() => crashPool.close());
  const crashProfile = {
    profileId: 'fake-acp-crash-pool',
    poolable: true,
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, '--scenario=crash_on_turn_2'],
      cwd: ws,
      env: process.env,
    }),
  };

  const okFirst = makeRuntimeInput(ws, { sessionMode: 'new_owned' });
  const okOut = await executeAcpTurn(processes, okFirst.input, crashProfile, crashPool);
  const crashedPid = /pid=(\d+)/.exec(okFirst.deltas.join(''))?.[1];
  assert.ok(crashedPid);
  assert.equal(crashPool.size, 1);

  const crashSecond = makeRuntimeInput(ws, { sessionMode: 'resume_owned', handle: okOut.handle });
  await assert.rejects(
    () => executeAcpTurn(processes, crashSecond.input, crashProfile, crashPool),
    (err: unknown) =>
      err instanceof Error &&
      ((err instanceof RunError && err.code.startsWith('MODEL_RUNTIME_')) ||
        err.message === 'MODEL_RUNTIME_DISCONNECTED'),
  );
  assert.equal(crashPool.size, 0, 'Broken warm session must be evicted from AcpSessionPool after crash');

  const respawnThird = makeRuntimeInput(ws, { sessionMode: 'new_owned' });
  await executeAcpTurn(processes, respawnThird.input, crashProfile, crashPool);
  const respawnedPid = /pid=(\d+)/.exec(respawnThird.deltas.join(''))?.[1];
  assert.ok(respawnedPid);
  assert.notEqual(respawnedPid, crashedPid, 'Respawned warm session must use a fresh subprocess PID');
});
