import assert, { equal, ok } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { Data, Execution, Item } from '../../shared/host';
import { DiagnosticsLogger, getGlobalDiagnosticsLogger, setGlobalDiagnosticsLogger } from '../diagnostics/logger';
import { executeRunShell } from '../domains/shell-tool';
import { openWorkspace } from '../storage/sqlite';
import { AcpSessionPool, executeAcpTurn } from './acp/index';
import { classifyPiProxyHttpError } from './pi-proxy-helpers';
import { ChildProcesses, limitProcessOutputDrain, ProtocolClient, shouldWarnStderrLine } from './process';
import { isQuotaExhaustedErrorMessage } from './types';

const execFileAsync = promisify(execFile);

test('run_shell completes shortly after parent exit even when a detached grandchild keeps stdout open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-shell-drain-'));
  const ws = join(dir, 'ws');
  const pidFile = join(dir, 'grandchild.pid');
  const store = openWorkspace(join(dir, 'db'));

  try {
    await mkdir(ws, { recursive: true });

    const bot = store.put<Item & { workspacePath: string; permissionPolicy: string; allowShell: boolean }>('bots', {
      id: 'bot-drain',
      version: 1,
      name: 'Drain Bot',
      role: 'Test drain',
      workspacePath: ws,
      permissionPolicy: 'trusted',
      allowShell: true,
      archived: false,
    });

    const execution = {
      run: {
        id: 'run-drain-1',
        version: 1,
        requestId: 'req-drain-1',
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          requestId: 'req-drain-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: 'sess-drain-1' },
          input: {},
        },
      },
      prepared: { system: '', user: '', metadata: {} },
      signal: new AbortController().signal,
    } as unknown as Execution;

    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      'g.unref();',
      'console.log("done");',
      'process.exit(0);',
    ].join(' ');

    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(childScript)}`;
    const startedAt = Date.now();
    const res = await executeRunShell(
      store,
      execution,
      { command, timeoutMs: 3_000 },
      () => {},
      async () => {},
    );
    const elapsedMs = Date.now() - startedAt;

    equal(res.ok, true);
    equal(res.timedOut, false);
    equal(res.exitCode, 0);
    equal(String(res.stdout).trim(), 'done');
    ok(elapsedMs < 1_500, `expected run_shell to finish quickly after parent exit, took ${elapsedMs}ms`);
  } finally {
    try {
      const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
      if (Number.isFinite(pid) && pid > 0) {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // Grandchild already exited or pid file not written.
    }
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ProtocolClient stderr filter ignores non-error structured JSON levels while warning on real errors', async () => {
  const prevLogger = getGlobalDiagnosticsLogger();
  const testLogger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(testLogger);

  const processes = new ChildProcesses();
  try {
    const stderrLines = [
      '{"level":"INFO","message":"error recovered"}',
      '{"severity":"warning","msg":"transient timeout ignored"}',
      '{"level":"debug","msg":"failed attempt 1"}',
      '{"level":"trace","msg":"exception caught"}',
      '{"level":"warn","msg":"unauthorized token refreshed"}',
      '{"level":"ERROR","message":"error unrecoverable"}',
      '{"severity":"FATAL","message":"panic crash"}',
      'Error: plain text failure',
    ];
    const script = [
      `for (const line of ${JSON.stringify(stderrLines)}) process.stderr.write(line + "\\n");`,
      'setTimeout(() => process.exit(0), 100);',
    ].join(' ');
    const child = processes.start(process.execPath, ['-e', script], tmpdir(), process.env);
    const client = new ProtocolClient(child, 'jsonrpc');
    await new Promise<void>((resolve) => {
      child.once('close', () => resolve());
    });
    client.close();

    const warnRecords = testLogger.tail({ scope: 'child:model', level: 'warn', limit: 50 }).records.map((r) => r.msg);
    const debugRecords = testLogger
      .tail({ scope: 'child:model', level: 'debug', limit: 50 })
      .records.filter((r) => r.level === 'debug')
      .map((r) => r.msg);

    ok(
      !warnRecords.some((m) => m.includes('error recovered')),
      `unexpected warn for INFO JSON: ${warnRecords.join(' | ')}`,
    );
    ok(!warnRecords.some((m) => m.includes('transient timeout ignored')));
    ok(!warnRecords.some((m) => m.includes('failed attempt 1')));
    ok(!warnRecords.some((m) => m.includes('exception caught')));
    ok(!warnRecords.some((m) => m.includes('unauthorized token refreshed')));

    ok(debugRecords.some((m) => m.includes('error recovered')));
    ok(debugRecords.some((m) => m.includes('transient timeout ignored')));

    ok(warnRecords.some((m) => m.includes('error unrecoverable')));
    ok(warnRecords.some((m) => m.includes('panic crash')));
    ok(warnRecords.some((m) => m.includes('Error: plain text failure')));
  } finally {
    await processes.close();
    setGlobalDiagnosticsLogger(prevLogger);
    await testLogger.close();
  }
});

test('Quota error classifier detects Chinese and English quota-exhausted messages without false positives', () => {
  const cases: Array<{ status: number; body: string; expected: string }> = [
    {
      status: 429,
      body: '{"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"}}',
      expected: 'MODEL_QUOTA_EXHAUSTED',
    },
    {
      status: 400,
      body: '{"error":{"message":"余额不足或无可用资源包"}}',
      expected: 'MODEL_QUOTA_EXHAUSTED',
    },
    {
      status: 403,
      body: '{"error":{"message":"额度已用完"}}',
      expected: 'MODEL_QUOTA_EXHAUSTED',
    },
    {
      status: 429,
      body: '{"error":{"message":"You have used up your quota for this billing cycle"}}',
      expected: 'MODEL_QUOTA_EXHAUSTED',
    },
    {
      status: 400,
      body: '{"error":{"message":"Context used up to 80%, invalid parameter"}}',
      expected: 'MODEL_ENDPOINT_FAILED',
    },
    {
      status: 429,
      body: '{"error":{"message":"Rate limit exceeded, used up to 80% burst"}}',
      expected: 'MODEL_RATE_LIMITED',
    },
  ];

  for (const c of cases) {
    const classified = classifyPiProxyHttpError({
      status: c.status,
      ok: false,
      rawErrorBody: c.body,
      retryAfterHeader: null,
      isChatGptSiwc: false,
      accepted: false,
    });
    equal(
      classified.providerError,
      c.expected,
      `status=${c.status} body=${c.body} expected ${c.expected}, got ${classified.providerError}`,
    );
  }
});

test('AcpSessionPool starts sweepIdle interval lazily on put and clears it when pool becomes empty', () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeTimers = new Set<NodeJS.Timeout>();

  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = originalSetInterval(...args);
    activeTimers.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: NodeJS.Timeout) => {
    if (handle) activeTimers.delete(handle);
    return originalClearInterval(handle);
  }) as typeof clearInterval;

  let fakeNow = 1_000_000;
  let pool: AcpSessionPool | undefined;
  try {
    pool = new AcpSessionPool({ sweepIntervalMs: 60_000, now: () => fakeNow });
    equal(activeTimers.size, 0, 'pool must not start sweepIdle interval while empty');

    const makeEntry = (key: string, sessionId: string) => {
      let alive = true;
      return {
        key,
        connectionId: 'conn-1',
        identityEpoch: 1,
        sessionId,
        sessionCwd: '/tmp/work',
        client: {
          isAlive: () => alive,
          tell: () => {},
          close: () => {
            alive = false;
          },
        } as never,
        capabilities: {
          httpMcp: true,
          sseMcp: false,
          loadSession: false,
          resumeSession: true,
          closeSession: true,
          listSessions: false,
          imagePrompt: false,
          explicitSteer: false,
          promptSteer: false,
          permissionGateSupported: undefined,
        },
        lastUsedAt: fakeNow,
      };
    };

    const e1 = makeEntry('k1', 's1');
    pool.put(e1);
    equal(pool.size, 1);
    equal(activeTimers.size, 1, 'pool must start sweepIdle interval once populated');

    const taken = pool.take('k1', 's1');
    ok(taken);
    equal(pool.size, 0);
    equal(activeTimers.size, 0, 'pool must clear sweepIdle interval when emptied via take');

    pool.put(makeEntry('k2', 's2'));
    equal(activeTimers.size, 1);
    fakeNow += 120 * 60_000;
    equal(pool.sweepIdle(), 1);
    equal(pool.size, 0);
    equal(activeTimers.size, 0, 'pool must clear sweepIdle interval when emptied via sweepIdle');
  } finally {
    pool?.close();
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('executeAcpTurn immediately evicts stale warm session for the same sessionId on toolFingerprint miss', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-evict-'));
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const fakeAgent = join(dir, 'fake-evict-acp.mjs');

  await writeFile(
    fakeAgent,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let counter = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } },
    });
  }
  if (f.method === 'session/resume') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        sessionId: f.params.sessionId,
        configOptions: [{ id: 'model', currentValue: 'm1', options: [{ value: 'm1' }] }],
      },
    });
  }
  if (f.method === 'session/new') {
    counter += 1;
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        sessionId: 'sess-' + process.pid + '-' + counter,
        configOptions: [{ id: 'model', currentValue: 'm1', options: [{ value: 'm1' }] }],
      },
    });
  }
  if (f.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: f.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: JSON.stringify({ pid: process.pid, sid: f.params.sessionId }) },
        },
      },
    });
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
  );
  await chmod(fakeAgent, 0o755);

  try {
    const connection = {
      id: 'conn-evict-1',
      version: 1,
      name: 'Evict ACP',
      kind: 'acp-plugin' as const,
      enabled: true,
      identityEpoch: 1,
      executable: fakeAgent,
      configStatus: 'passed' as const,
      catalogStatus: 'passed' as const,
      authStatus: 'passed' as const,
    };

    const runTurn = (opts: {
      sessionMode: 'new_owned' | 'resume_owned';
      handle?: string;
      tools: Array<{ name: string; inputSchema: Data }>;
    }) =>
      executeAcpTurn(
        processes,
        {
          connection,
          modelId: 'm1',
          credentials: {},
          messages: [{ role: 'user', content: 'hi' }],
          tools: opts.tools,
          sessionMode: opts.sessionMode,
          handle: opts.handle,
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({}),
        },
        {
          profileId: 'evict-acp',
          poolable: true,
          prepareSpawn: async (workDir) => ({
            command: fakeAgent,
            args: [],
            cwd: join(workDir, 'work'),
            env: process.env,
          }),
        },
        pool,
      );

    const a1 = await runTurn({ sessionMode: 'new_owned', tools: [{ name: 't1', inputSchema: { type: 'object' } }] });
    const b1 = await runTurn({ sessionMode: 'new_owned', tools: [{ name: 't1', inputSchema: { type: 'object' } }] });
    equal(pool.size, 2);
    const a1Pid = JSON.parse(a1.text!).pid as number;

    // Resume session A with a different tool catalog (toolFingerprint miss).
    // The stale warm session for a1.handle must be evicted immediately rather than lingering.
    const a2 = await runTurn({
      sessionMode: 'resume_owned',
      handle: a1.handle,
      tools: [{ name: 't2', inputSchema: { type: 'object' } }],
    });
    const a2Pid = JSON.parse(a2.text!).pid as number;
    assert.notEqual(a2Pid, a1Pid);
    equal(pool.size, 2, 'stale warm session for resumed handle must be evicted on toolFingerprint miss');

    // Unrelated session B must remain warm in the pool.
    const b2 = await runTurn({
      sessionMode: 'resume_owned',
      handle: b1.handle,
      tools: [{ name: 't1', inputSchema: { type: 'object' } }],
    });
    equal(JSON.parse(b2.text!).pid, JSON.parse(b1.text!).pid);
  } finally {
    pool.close();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('limitProcessOutputDrain caps execFile drain when a detached grandchild inherits stdout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-exec-drain-'));
  const pidFile = join(dir, 'gc.pid');
  try {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      'g.unref();',
      'console.log("probe-ok");',
      'process.exit(0);',
    ].join(' ');
    const startedAt = Date.now();
    const probe = execFileAsync(process.execPath, ['-e', script], { timeout: 3_000 });
    limitProcessOutputDrain(probe.child, 150);
    const { stdout } = await probe;
    const elapsedMs = Date.now() - startedAt;
    equal(stdout.trim(), 'probe-ok');
    ok(elapsedMs < 1_200, `expected bounded execFile drain, took ${elapsedMs}ms`);
  } finally {
    try {
      const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
      if (Number.isFinite(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {
      // Grandchild already exited.
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('shouldWarnStderrLine and isQuotaExhaustedErrorMessage handle edge cases cleanly', () => {
  equal(shouldWarnStderrLine('{"level":"INFO","message":"error recovered"}'), false);
  equal(shouldWarnStderrLine('{"severity":"Warn","message":"timeout retried"}'), false);
  equal(shouldWarnStderrLine('{"level":"ERROR","message":"error unrecoverable"}'), true);
  equal(shouldWarnStderrLine('{"message":"error without level"}'), true);
  equal(shouldWarnStderrLine('{malformed json error'), true);
  equal(shouldWarnStderrLine('normal info line'), false);

  equal(isQuotaExhaustedErrorMessage('余额不足或无可用资源包'), true);
  equal(isQuotaExhaustedErrorMessage('额度已用完'), true);
  equal(isQuotaExhaustedErrorMessage('You have used up your quota'), true);
  equal(isQuotaExhaustedErrorMessage('used up to 80%'), false);
  equal(isQuotaExhaustedErrorMessage('used up to 80% of your quota'), false);
  equal(isQuotaExhaustedErrorMessage(''), false);
  equal(isQuotaExhaustedErrorMessage(undefined), false);
});
