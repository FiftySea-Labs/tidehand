import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { executeAcpTurn } from './acp/driver';
import { classifyAntigravityError, createAntigravity } from './antigravity';
import { createCodex } from './codex';
import { dispatch } from './dispatch';
import { classifyDispatchFailure } from './dispatch-diagnostics';
import { classifyOpenCodePromptError } from './opencode';
import { ProtocolError, type ChildProcesses } from './process';
import { TABLE } from './routes';
import {
  isProtocolTimeoutErrorMessage,
  RunError,
  type Connection,
  type Kind,
  type Model,
  type Route,
  type Runtime,
  type RuntimeInput,
} from './types';

function createFakeJsonRpcProcesses(
  handler: (req: { id?: number; method?: string; params?: Data }, send: (frame: Data) => void) => void,
): ChildProcesses {
  return {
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
      proc.pid = 52525;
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
          handler(req, send);
        }
      });

      return proc as unknown as ChildProcessWithoutNullStreams;
    },
  } as unknown as ChildProcesses;
}

function makeRuntimeInput(connection: Connection, modelId: string): RuntimeInput {
  return {
    connection,
    modelId,
    credentials: {},
    messages: [{ role: 'user', content: 'ping' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool() {
      return {};
    },
    async ask() {
      return {};
    },
  };
}

function makeExecution(selection: Execution['prepared']['selection']): Execution {
  const run: Run = {
    id: `run-${Math.random().toString(36).slice(2, 8)}`,
    status: 'running',
    lastSeq: 0,
    createdAt: Date.now(),
    text: '',
    request: {
      requestId: 'req-proto-err',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'ping' },
    },
  };
  return {
    run,
    prepared: {
      selection,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      sessionMode: 'new_ephemeral',
    },
    signal: new AbortController().signal,
    attempt: () => `att-${Math.random().toString(36).slice(2, 8)}`,
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  };
}

test('isProtocolTimeoutErrorMessage matches timeout phrases without false positives on bare timeout parameter names', () => {
  assert.equal(isProtocolTimeoutErrorMessage('workspace routing discovery timed out'), true);
  assert.equal(isProtocolTimeoutErrorMessage('request timed out'), true);
  assert.equal(isProtocolTimeoutErrorMessage('headers timeout while reading response'), true);
  assert.equal(isProtocolTimeoutErrorMessage('context deadline exceeded'), true);
  assert.equal(isProtocolTimeoutErrorMessage('DEADLINE_EXCEEDED'), true);
  assert.equal(isProtocolTimeoutErrorMessage('504 Gateway Timeout'), true);
  assert.equal(isProtocolTimeoutErrorMessage('ESOCKETTIMEDOUT'), true);
  assert.equal(isProtocolTimeoutErrorMessage('request_timeout'), true);
  assert.equal(isProtocolTimeoutErrorMessage('timeout of 15000ms exceeded'), true);
  assert.equal(isProtocolTimeoutErrorMessage('UND_ERR_CONNECT_TIMEOUT'), true);
  assert.equal(isProtocolTimeoutErrorMessage('ETIMEDOUT'), true);
  assert.equal(isProtocolTimeoutErrorMessage("Invalid params: 'timeout' must be a positive integer"), false);
  assert.equal(isProtocolTimeoutErrorMessage('INVALID_ARGUMENT: fieldViolations: timeout must be >= 1000'), false);
  assert.equal(isProtocolTimeoutErrorMessage('unknown option --timeout'), false);
  assert.equal(isProtocolTimeoutErrorMessage('Authentication required'), false);
  assert.equal(isProtocolTimeoutErrorMessage('Invalid params'), false);
  assert.equal(isProtocolTimeoutErrorMessage(''), false);
});

test('Codex account/read timeout ProtocolError maps to unexecuted retryable MODEL_PROTOCOL_TIMEOUT while preserving diagnostics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-codex-proto-timeout-'));
  try {
    const profileId = '11111111-1111-4111-8111-111111111111';
    const conn: Connection = {
      id: 'codex-1',
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      authMode: 'subscription',
      profileId,
      accountFingerprint: 'fp-1',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const timeoutProcesses = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'codex-app-server', version: '0.177.4' } } });
      } else if (req.method === 'account/read') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32603, message: 'workspace routing discovery timed out' },
        });
      }
    });

    const codex = createCodex(timeoutProcesses, root, undefined, async () => '/fake/codex');
    await assert.rejects(
      () => codex.run(makeRuntimeInput(conn, 'gpt-6.3-astra')),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_PROTOCOL_TIMEOUT' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true &&
        err.details?.protocolCode === -32603 &&
        err.details?.protocolMessage === 'workspace routing discovery timed out',
    );

    // Unrelated -32603 error stays MODEL_PROTOCOL_ERROR.
    const protoProcesses = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'codex-app-server', version: '0.177.4' } } });
      } else if (req.method === 'account/read') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32603, message: 'corrupted account payload' },
        });
      }
    });
    const codexProto = createCodex(protoProcesses, root, undefined, async () => '/fake/codex');
    await assert.rejects(
      () => codexProto.run(makeRuntimeInput(conn, 'gpt-6.3-astra')),
      (err: unknown) => err instanceof ProtocolError && err.code === 'MODEL_PROTOCOL_ERROR',
    );

    // -32600 continues mapping to MODEL_AUTH_REQUIRED.
    const authProcesses = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'codex-app-server', version: '0.177.4' } } });
      } else if (req.method === 'account/read') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32600, message: 'Not authenticated' },
        });
      }
    });
    const codexAuth = createCodex(authProcesses, root, undefined, async () => '/fake/codex');
    await assert.rejects(
      () => codexAuth.run(makeRuntimeInput(conn, 'gpt-6.3-astra')),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_REQUIRED',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispatch surfaces MODEL_PROTOCOL_TIMEOUT for direct Codex timeout and auto-fails over on multi-candidate routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-dispatch-codex-timeout-'));
  const codexRoot = mkdtempSync(join(tmpdir(), 'th-dispatch-codex-root-'));
  const store = openWorkspace(dir);
  try {
    const profileId = '22222222-2222-4222-8222-222222222222';
    const codexConn: Connection = {
      id: 'conn-codex',
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      authMode: 'subscription',
      profileId,
      accountFingerprint: 'fp-1',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const backupConn: Connection = {
      id: 'conn-backup',
      version: 1,
      name: 'Backup',
      kind: 'pi',
      presetId: 'openai',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, codexConn);
    store.put(TABLE.connection, backupConn);
    store.put<Model>(TABLE.model, {
      id: 'm-codex',
      connectionId: 'conn-codex',
      identityEpoch: 1,
      modelId: 'gpt-6.3-astra',
      modelKey: 'openai/gpt-6.3-astra',
      name: 'GPT-6.3-Astra',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    });
    store.put<Model>(TABLE.model, {
      id: 'm-backup',
      connectionId: 'conn-backup',
      identityEpoch: 1,
      modelId: 'gpt-5-mini',
      modelKey: 'openai/gpt-5-mini',
      name: 'GPT-5 Mini',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    });
    store.put<Route>(TABLE.route, {
      id: 'route-fallback',
      version: 1,
      name: 'Fallback Route',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'conn-codex', modelId: 'gpt-6.3-astra', enabled: true },
        { connectionId: 'conn-backup', modelId: 'gpt-5-mini', enabled: true },
      ],
    });

    const timeoutProcesses = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'codex-app-server', version: '0.177.4' } } });
      } else if (req.method === 'account/read') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32603, message: 'workspace routing discovery timed out' },
        });
      }
    });
    const codexRuntime = createCodex(timeoutProcesses, codexRoot, undefined, async () => '/fake/codex');
    const backupRuntime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();
        input.delta('fallback-ok');
        return { text: 'fallback-ok' };
      },
    };
    const runtimes = {
      codex: codexRuntime,
      pi: backupRuntime,
    } as unknown as Record<Kind, Runtime>;
    const secrets = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };

    // 1. Direct selection surfaces MODEL_PROTOCOL_TIMEOUT with protocol diagnostics.
    await assert.rejects(
      () =>
        dispatch(
          store,
          secrets,
          runtimes,
          makeExecution({ kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-6.3-astra' }),
        ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_PROTOCOL_TIMEOUT' &&
        err.details?.protocolCode === -32603 &&
        err.details?.protocolMessage === 'workspace routing discovery timed out',
    );

    // 2. Multi-candidate route with autoFallback cleanly fails over to Backup.
    const res = await dispatch(
      store,
      secrets,
      runtimes,
      makeExecution({ kind: 'modelRoute', routeId: 'route-fallback' }),
    );
    assert.equal(res.text, 'fallback-ok');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(codexRoot, { recursive: true, force: true });
  }
});

test('Antigravity ACP setup-phase session/new and initialize -32000 errors classify as MODEL_AUTH_REQUIRED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-agy-setup-auth-'));
  try {
    const conn: Connection = {
      id: 'agy-1',
      version: 1,
      name: 'Google · Antigravity',
      kind: 'antigravity',
      authMode: 'subscription',
      profileId: '33333333-3333-4333-8333-333333333333',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    // Case 1: session/new rejects with -32000 Authentication required.
    const sessionNewAuthProcs = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
        });
      } else if (req.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    });
    const agy1 = createAntigravity(sessionNewAuthProcs, root, undefined, async () => '/fake/agy');
    await assert.rejects(
      () => agy1.run(makeRuntimeInput(conn, 'gemini-4-neon')),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_AUTH_REQUIRED' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true &&
        err.details?.protocolCode === -32000 &&
        err.details?.protocolMessage === 'Authentication required',
    );
    agy1.close?.();

    // Case 2: initialize rejects with -32000 Authentication required.
    const initAuthProcs = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    });
    const agy2 = createAntigravity(initAuthProcs, root, undefined, async () => '/fake/agy');
    await assert.rejects(
      () => agy2.run(makeRuntimeInput(conn, 'gemini-4-neon')),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_AUTH_REQUIRED' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true &&
        err.details?.protocolCode === -32000,
    );
    agy2.close?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispatch rejects unauthenticated Antigravity connections on both setup session/new and warm-pool session/prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-dispatch-agy-auth-'));
  const agyRoot = mkdtempSync(join(tmpdir(), 'th-dispatch-agy-root-'));
  const store = openWorkspace(dir);
  try {
    const agyConn: Connection = {
      id: 'conn-agy',
      version: 1,
      name: 'Google · Antigravity',
      kind: 'antigravity',
      authMode: 'subscription',
      profileId: '44444444-4444-4444-8444-444444444444',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const backupConn: Connection = {
      id: 'conn-backup',
      version: 1,
      name: 'Backup',
      kind: 'pi',
      presetId: 'openai',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, agyConn);
    store.put(TABLE.connection, backupConn);
    store.put<Model>(TABLE.model, {
      id: 'm-agy-1',
      connectionId: 'conn-agy',
      identityEpoch: 1,
      modelId: 'gemini-4-neon',
      modelKey: 'antigravity/gemini-4-neon',
      name: 'Gemini 4 Neon',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    });
    store.put<Model>(TABLE.model, {
      id: 'm-agy-2',
      connectionId: 'conn-agy',
      identityEpoch: 1,
      modelId: 'gemini-2.5-pro',
      modelKey: 'antigravity/gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    });
    store.put<Model>(TABLE.model, {
      id: 'm-backup',
      connectionId: 'conn-backup',
      identityEpoch: 1,
      modelId: 'gpt-5-mini',
      modelKey: 'openai/gpt-5-mini',
      name: 'GPT-5 Mini',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    });
    store.put<Route>(TABLE.route, {
      id: 'route-agy-fallback',
      version: 1,
      name: 'AGY Fallback Route',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'conn-agy', modelId: 'gemini-4-neon', enabled: true },
        { connectionId: 'conn-agy', modelId: 'gemini-2.5-pro', enabled: true },
        { connectionId: 'conn-backup', modelId: 'gpt-5-mini', enabled: true },
      ],
    });

    let agySessionNewCount = 0;
    const setupAuthProcs = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      } else if (req.method === 'session/new') {
        agySessionNewCount += 1;
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
      }
    });
    const agySetupRuntime = createAntigravity(setupAuthProcs, agyRoot, undefined, async () => '/fake/agy');
    const backupRuntime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();
        input.delta('backup-after-auth');
        return { text: 'backup-after-auth' };
      },
    };
    const secrets = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };

    // 1. Direct selection surfaces MODEL_AUTH_REQUIRED with protocol details.
    await assert.rejects(
      () =>
        dispatch(
          store,
          secrets,
          { antigravity: agySetupRuntime, pi: backupRuntime } as unknown as Record<Kind, Runtime>,
          makeExecution({ kind: 'direct', connectionId: 'conn-agy', modelId: 'gemini-4-neon' }),
        ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_AUTH_REQUIRED' &&
        err.details?.protocolCode === -32000 &&
        err.details?.protocolMessage === 'Authentication required',
    );

    // 2. Multi-candidate route skips the second model on the rejected unauthenticated connection and fails over to backup.
    agySessionNewCount = 0;
    const routeRes = await dispatch(
      store,
      secrets,
      { antigravity: agySetupRuntime, pi: backupRuntime } as unknown as Record<Kind, Runtime>,
      makeExecution({ kind: 'modelRoute', routeId: 'route-agy-fallback' }),
    );
    assert.equal(routeRes.text, 'backup-after-auth');
    assert.equal(agySessionNewCount, 1, 'second model on rejected unauthenticated connection must be skipped');
    agySetupRuntime.close?.();

    // 3. Post-sent (e.g. warm-pool session/prompt) auth expiry still fails over cleanly on autoFallback routes.
    let promptAuthAttempts = 0;
    const promptAuthProcs = createFakeJsonRpcProcesses((req, send) => {
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      } else if (req.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            sessionId: 'sess-warm-1',
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
          },
        });
      } else if (req.method === 'session/prompt') {
        promptAuthAttempts += 1;
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
      }
    });
    const agyPromptRuntime = createAntigravity(promptAuthProcs, agyRoot, undefined, async () => '/fake/agy');
    const warmFailoverRes = await dispatch(
      store,
      secrets,
      { antigravity: agyPromptRuntime, pi: backupRuntime } as unknown as Record<Kind, Runtime>,
      makeExecution({ kind: 'modelRoute', routeId: 'route-agy-fallback' }),
    );
    assert.equal(warmFailoverRes.text, 'backup-after-auth');
    assert.equal(promptAuthAttempts, 1, 'post-sent unexecuted auth failure must reject connection and fail over once');
    agyPromptRuntime.close?.();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(agyRoot, { recursive: true, force: true });
  }
});

test('executeAcpTurn without custom classifyError classifies setup auth and timeout ProtocolErrors while preserving generic protocol errors', async () => {
  const conn: Connection = {
    id: 'plugin-1',
    version: 1,
    name: 'Generic ACP',
    kind: 'acp-plugin',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  const makeProfile = () => ({
    profileId: 'generic-acp',
    prepareSpawn: async (dir: string) => ({
      command: '/fake/acp',
      args: [],
      cwd: dir,
      env: {},
    }),
  });

  // 1. Setup auth error -> MODEL_AUTH_REQUIRED.
  const authProcs = createFakeJsonRpcProcesses((req, send) => {
    if (req.method === 'initialize') {
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (req.method === 'session/new') {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
    }
  });
  await assert.rejects(
    () => executeAcpTurn(authProcs, makeRuntimeInput(conn, 'default'), makeProfile()),
    (err: unknown) =>
      err instanceof RunError &&
      err.code === 'MODEL_AUTH_REQUIRED' &&
      err.outcome === 'unexecuted' &&
      err.details?.protocolCode === -32000,
  );

  // 2. Setup timeout error -> MODEL_PROTOCOL_TIMEOUT.
  const timeoutProcs = createFakeJsonRpcProcesses((req, send) => {
    if (req.method === 'initialize') {
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (req.method === 'session/new') {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'upstream discovery timed out' } });
    }
  });
  await assert.rejects(
    () => executeAcpTurn(timeoutProcs, makeRuntimeInput(conn, 'default'), makeProfile()),
    (err: unknown) =>
      err instanceof RunError &&
      err.code === 'MODEL_PROTOCOL_TIMEOUT' &&
      err.outcome === 'unexecuted' &&
      err.retryable === true &&
      err.details?.protocolCode === -32603,
  );

  // 3. Unrelated protocol error stays ProtocolError (MODEL_PROTOCOL_ERROR).
  const invalidProcs = createFakeJsonRpcProcesses((req, send) => {
    if (req.method === 'initialize') {
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (req.method === 'session/new') {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid params' } });
    }
  });
  await assert.rejects(
    () => executeAcpTurn(invalidProcs, makeRuntimeInput(conn, 'default'), makeProfile()),
    (err: unknown) => err instanceof ProtocolError && err.code === 'MODEL_PROTOCOL_ERROR',
  );
});

test('classifyDispatchFailure, classifyOpenCodePromptError, and classifyAntigravityError classify protocol timeouts consistently', () => {
  const protoTimeout = new ProtocolError('account/read', -32603, 'workspace routing discovery timed out');
  const classified = classifyDispatchFailure({
    error: protoTimeout,
    code: 'MODEL_PROTOCOL_ERROR',
    diagDetails: { protocolCode: -32603, protocolMessage: 'workspace routing discovery timed out' },
    estimatedTokens: () => 0,
  });
  assert.equal(classified.effectiveCode, 'MODEL_PROTOCOL_TIMEOUT');

  const protoOther = new ProtocolError('session/new', -32602, 'Invalid params');
  const unchanged = classifyDispatchFailure({
    error: protoOther,
    code: 'MODEL_PROTOCOL_ERROR',
    diagDetails: { protocolCode: -32602, protocolMessage: 'Invalid params' },
    estimatedTokens: () => 0,
  });
  assert.equal(unchanged.effectiveCode, 'MODEL_PROTOCOL_ERROR');

  const openCodeTimeout = classifyOpenCodePromptError(new ProtocolError('session/new', -32603, 'request timed out'));
  assert.equal(openCodeTimeout.code, 'MODEL_PROTOCOL_TIMEOUT');
  assert.equal(openCodeTimeout.outcome, 'unexecuted');
  assert.equal(openCodeTimeout.retryable, true);

  // Preserve ETIMEDOUT -> MODEL_UPSTREAM_TEMPORARY compatibility in Antigravity while mapping generic timeouts.
  assert.equal(classifyAntigravityError('request failed with ETIMEDOUT'), 'MODEL_UPSTREAM_TEMPORARY');
  assert.equal(classifyAntigravityError('request timed out'), 'MODEL_PROTOCOL_TIMEOUT');
});
