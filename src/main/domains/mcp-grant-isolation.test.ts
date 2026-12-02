import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Item, type Models } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { TOOL_CALL_NAME, TOOL_SEARCH_NAME } from './tool-registry';

type MockToolDef = {
  name: string;
  description: string;
  inputSchema: Data;
  annotations?: Data;
};

async function startMockMcpServer(initialTools: MockToolDef[]) {
  let tools: MockToolDef[] = structuredClone(initialTools);
  let failHttpStatus: number | null = null;
  let reverseOrder = false;
  const calls: Array<{ name: string; arguments: Data }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (failHttpStatus !== null) {
        res.writeHead(failHttpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream unavailable' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: string | number;
        method?: string;
        params?: Data;
      };
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      let result: Data = {};
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
      } else if (body.method === 'tools/list') {
        const list = reverseOrder ? [...tools].reverse() : tools;
        result = { tools: list };
      } else if (body.method === 'tools/call') {
        const name = String(body.params?.name ?? '');
        const args = (body.params?.arguments ?? {}) as Data;
        calls.push({ name, arguments: args });
        result = { content: [{ type: 'text', text: `ok:${name}` }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    setTools(next: MockToolDef[]) {
      tools = structuredClone(next);
    },
    setReverseOrder(next: boolean) {
      reverseOrder = next;
    },
    setFailStatus(status: number | null) {
      failHttpStatus = status;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeHarness(dir: string, execute: Models['execute']) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
  let lastExecuteError: unknown;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      lastExecuteError = undefined;
      try {
        return await execute(execution);
      } catch (error) {
        lastExecuteError = error;
        throw error;
      }
    },
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    getLastExecuteError: () => lastExecuteError,
    async waitSucceeded(runId: string) {
      const run = await runtime.runs.wait(runId);
      if (lastExecuteError) throw lastExecuteError;
      assert.equal(run.status, 'succeeded', `expected run to succeed, got status=${run.status} error=${run.error}`);
      return run;
    },
    async invoke<T>(action: string, input: Data = {}): Promise<T> {
      const handler = domains.handlers[action] ?? runtime.handlers[action];
      if (!handler) throw new Error(`Missing handler: ${action}`);
      return (await handler(input)) as T;
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

test('mid-run no-op tools.testConnection keeps MCP version stable and does not disrupt Flow tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mcp-noop-probe-'));
  const workDir = join(dir, 'workspace');
  mkdirSync(workDir, { recursive: true });

  const mock = await startMockMcpServer([
    {
      name: 'fetch_items',
      description: 'Fetch investment notes',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'create_summary',
      description: 'Create a summary page',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    },
  ]);

  let serverId = '';
  let initialVersion = 0;
  let createToolName = '';
  let harness!: ReturnType<typeof makeHarness>;

  harness = makeHarness(dir, async (execution) => {
    const attempt1 = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt1, 'send_intent');
    execution.phase(attempt1, 'accepted');

    // Step 1: initial workspace write before mid-run probes.
    await execution.callTool(attempt1, 'c-write-1', 'write_file', {
      path: 'draft.md',
      content: 'phase 1',
    });

    // Simulate two concurrent/sequential tools.testConnection probes mid-run,
    // including non-deterministic tool ordering returned by the upstream server.
    const probe1 = await harness.invoke<Item & { version: number; status: string }>('tools.testConnection', {
      serverId,
      expectedVersion: initialVersion,
    });
    assert.equal(probe1.status, 'ready');
    assert.equal(probe1.version, initialVersion, 'first no-op testConnection must not bump server version');

    mock.setReverseOrder(true);
    const probe2 = await harness.invoke<Item & { version: number; status: string }>('tools.testConnection', {
      serverId,
      expectedVersion: initialVersion,
    });
    assert.equal(probe2.status, 'ready');
    assert.equal(probe2.version, initialVersion, 'reordered identical tools must not bump server version');

    // Step 2: subsequent built-in tools, deferred tool_search, MCP call, and follow-up send_intent all succeed.
    await execution.callTool(attempt1, 'c-write-2', 'write_file', {
      path: 'summary.md',
      content: 'phase 2 after probes',
    });
    const readRes = (await execution.callTool(attempt1, 'c-read', 'read_file', {
      path: 'summary.md',
    })) as { text: string };
    assert.equal(readRes.text, 'phase 2 after probes');

    const searchRes = (await execution.callTool(attempt1, 'c-search', TOOL_SEARCH_NAME, {
      query: 'read_tool_result',
    })) as { tools: Array<{ name: string }> };
    assert.ok(Array.isArray(searchRes.tools));

    await execution.callTool(attempt1, 'c-mcp', 'invoke_flow_tool', {
      stepId: 'publish',
      toolName: createToolName,
      arguments: { title: 'Daily Digest' },
    });

    const attempt2 = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt2, 'send_intent');
    execution.phase(attempt2, 'accepted');
    execution.phase(attempt1, 'terminal');
    execution.phase(attempt2, 'terminal');
    return { text: 'Completed smoothly after probes.' };
  });

  try {
    const saved = await harness.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Notes MCP',
      url: mock.url,
      authKind: 'none',
    });
    const ready = await harness.invoke<
      Item & { version: number; status: string; tools: Array<{ name: string; qualifiedName: string }> }
    >('tools.testConnection', {
      serverId: saved.id,
      expectedVersion: saved.version,
    });
    assert.equal(ready.status, 'ready');
    assert.equal(ready.version, saved.version + 1, 'initial configured -> ready transition must bump version');
    serverId = ready.id;
    initialVersion = ready.version;
    createToolName = ready.tools.find((t) => t.name === 'create_summary')!.qualifiedName;

    const flow = await harness.invoke<Item>('flows.save', {
      name: 'Digest Flow',
      goal: 'Collect notes and publish digest',
      output: 'Markdown summary',
      workspacePath: workDir,
      allowWorkspaceWrite: true,
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 'publish',
          instruction: 'Publish summary to Notes MCP',
          kind: 'tool',
          toolName: createToolName,
          required: true,
        },
      ],
    });

    const started = await harness.invoke<{ runId: string }>('flows.start', {
      flowId: flow.id,
      requestId: 'flow-noop-probe',
    });
    const finalRun = await harness.runtime.runs.wait(started.runId);
    if (harness.getLastExecuteError()) throw harness.getLastExecuteError();
    assert.equal(finalRun.status, 'succeeded', `expected Flow to succeed, got error: ${finalRun.error}`);
    assert.equal(readFileSync(join(workDir, 'summary.md'), 'utf8'), 'phase 2 after probes');
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0]?.name, 'create_summary');
  } finally {
    await harness.cleanup();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP schema drift, failure, disable, single-tool disable, and opt-out block only that server without breaking built-ins or other MCP servers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mcp-domain-isolation-'));
  const workDir = join(dir, 'workspace');
  mkdirSync(workDir, { recursive: true });

  const serverA = await startMockMcpServer([
    {
      name: 'alpha_action',
      description: 'Original alpha tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
    },
    {
      name: 'alpha_other',
      description: 'Second alpha tool',
      inputSchema: { type: 'object', properties: {} },
    },
  ]);
  const serverB = await startMockMcpServer([
    {
      name: 'beta_ping',
      description: 'Unrelated beta tool',
      inputSchema: { type: 'object', properties: {} },
    },
  ]);

  let harness!: ReturnType<typeof makeHarness>;
  let flowId = '';
  let serverAId = '';
  let serverAVersion = 0;
  let alphaTool = '';
  let betaTool = '';
  let scenario:
    | 'schema_drift'
    | 'probe_failure'
    | 'opt_out'
    | 'single_tool_disable'
    | 'trust_toggle'
    | 'server_disable' = 'schema_drift';

  harness = makeHarness(dir, async (execution) => {
    const attempt1 = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt1, 'send_intent');
    execution.phase(attempt1, 'accepted');

    if (scenario === 'schema_drift') {
      serverA.setTools([
        {
          name: 'alpha_action',
          description: 'Drifted alpha tool description',
          inputSchema: { type: 'object', properties: { q: { type: 'string' }, extra: { type: 'boolean' } } },
        },
        {
          name: 'alpha_other',
          description: 'Second alpha tool',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
      const drifted = await harness.invoke<Item & { version: number }>('tools.testConnection', {
        serverId: serverAId,
        expectedVersion: serverAVersion,
      });
      assert.equal(drifted.version, serverAVersion + 1, 'real schema drift must bump server version');
      serverAVersion = drifted.version;
    } else if (scenario === 'probe_failure') {
      serverA.setFailStatus(503);
      await assert.rejects(
        () => harness.invoke('tools.testConnection', { serverId: serverAId, expectedVersion: serverAVersion }),
        (err: unknown) => err instanceof HostError && err.code === 'MCP_CONNECTION_FAILED',
      );
      const afterFail1 = (await harness.invoke<Array<Item & { version: number; status: string }>>('tools.list')).find(
        (s) => s.id === serverAId,
      )!;
      assert.equal(afterFail1.status, 'MCP_CONNECTION_FAILED');
      assert.equal(afterFail1.version, serverAVersion + 1);
      // Repeated failed probe with the same failure code must not keep bumping version.
      await assert.rejects(
        () => harness.invoke('tools.testConnection', { serverId: serverAId, expectedVersion: afterFail1.version }),
        (err: unknown) => err instanceof HostError && err.code === 'MCP_CONNECTION_FAILED',
      );
      const afterFail2 = (await harness.invoke<Array<Item & { version: number; status: string }>>('tools.list')).find(
        (s) => s.id === serverAId,
      )!;
      assert.equal(afterFail2.version, afterFail1.version);
      serverAVersion = afterFail2.version;
    } else if (scenario === 'opt_out') {
      await harness.invoke('tools.unbindServer', {
        serverId: serverAId,
        executor: { kind: 'flow', id: flowId },
      });
    } else if (scenario === 'single_tool_disable') {
      const updated = await harness.invoke<Item & { version: number }>('tools.setToolDisabled', {
        serverId: serverAId,
        expectedVersion: serverAVersion,
        toolName: 'alpha_other',
        disabled: true,
      });
      serverAVersion = updated.version;
    } else if (scenario === 'trust_toggle') {
      const updated = await harness.invoke<Item & { version: number }>('tools.setTrustReadOnlyHint', {
        serverId: serverAId,
        expectedVersion: serverAVersion,
        trustReadOnlyHint: true,
      });
      serverAVersion = updated.version;
    } else if (scenario === 'server_disable') {
      const updated = await harness.invoke<Item & { version: number }>('tools.setEnabled', {
        serverId: serverAId,
        expectedVersion: serverAVersion,
        enabled: false,
      });
      serverAVersion = updated.version;
    }

    // Calling the affected MCP Server A tool via deferred tool_call MUST fail with TOOL_GRANT_CHANGED.
    await assert.rejects(
      async () =>
        await execution.callTool(attempt1, `c-alpha-${scenario}`, TOOL_CALL_NAME, {
          name: alphaTool,
          arguments: { q: 'test' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
    );

    // Built-in browser validation, workspace tools, tool_search, unrelated MCP Server B, and follow-up send_intent MUST still work.
    harness.domains.validatePrepared(execution.run, execution.prepared, {
      toolName: 'browser_open',
      input: { url: 'https://example.com' },
    });
    harness.domains.validatePrepared(execution.run, execution.prepared, {
      toolName: 'browser_snapshot',
      input: {},
    });

    await execution.callTool(attempt1, `c-write-${scenario}`, 'write_file', {
      path: `${scenario}.txt`,
      content: `ok:${scenario}`,
    });
    const readBack = (await execution.callTool(attempt1, `c-read-${scenario}`, 'read_file', {
      path: `${scenario}.txt`,
    })) as { text: string };
    assert.equal(readBack.text, `ok:${scenario}`);

    await execution.callTool(attempt1, `c-search-${scenario}`, TOOL_SEARCH_NAME, {
      query: 'alpha',
    });

    const betaRes = (await execution.callTool(attempt1, `c-beta-${scenario}`, betaTool, {})) as {
      content: Array<{ text: string }>;
    };
    assert.equal(betaRes.content[0]?.text, 'ok:beta_ping');

    const attempt2 = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt2, 'send_intent');
    execution.phase(attempt2, 'accepted');
    execution.phase(attempt1, 'terminal');
    execution.phase(attempt2, 'terminal');
    return { text: `isolated:${scenario}` };
  });

  try {
    const savedA = await harness.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Alpha MCP',
      url: serverA.url,
      authKind: 'none',
    });
    const readyA = await harness.invoke<
      Item & { version: number; tools: Array<{ name: string; qualifiedName: string }> }
    >('tools.testConnection', { serverId: savedA.id, expectedVersion: savedA.version });
    const deferredA = await harness.invoke<Item & { version: number }>('tools.setProgressiveDiscovery', {
      serverId: readyA.id,
      expectedVersion: readyA.version,
      mode: 'always',
    });
    serverAId = deferredA.id;
    serverAVersion = deferredA.version;
    alphaTool = readyA.tools.find((t) => t.name === 'alpha_action')!.qualifiedName;

    const savedB = await harness.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Beta MCP',
      url: serverB.url,
      authKind: 'none',
    });
    const readyB = await harness.invoke<
      Item & { version: number; tools: Array<{ name: string; qualifiedName: string }> }
    >('tools.testConnection', { serverId: savedB.id, expectedVersion: savedB.version });
    betaTool = readyB.tools[0]!.qualifiedName;

    const flow = await harness.invoke<Item>('flows.save', {
      name: 'Isolation Flow',
      goal: 'Verify per-server MCP isolation',
      output: 'Text',
      steps: ['Run verification checks'],
      workspacePath: workDir,
      allowWorkspaceWrite: true,
      permissionPolicy: 'trusted',
    });
    flowId = flow.id;

    // 1. Schema drift on Server A
    scenario = 'schema_drift';
    let started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-drift' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    // 2. Single-tool disable on Server A
    scenario = 'single_tool_disable';
    started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-disable-tool' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    // 3. trustReadOnlyHint toggle on Server A
    scenario = 'trust_toggle';
    started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-trust-toggle' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    // 4. Probe failure on Server A
    scenario = 'probe_failure';
    started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-probe-fail' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    // Recover Server A before testing opt-out
    serverA.setFailStatus(null);
    const recovered = await harness.invoke<Item & { version: number }>('tools.testConnection', {
      serverId: serverAId,
      expectedVersion: serverAVersion,
    });
    serverAVersion = recovered.version;

    // 5. Opt-out on Server A
    scenario = 'opt_out';
    started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-opt-out' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    // Re-bind Server A before testing global server disable
    await harness.invoke('tools.bindServer', { serverId: serverAId, executor: { kind: 'flow', id: flowId } });

    // 6. Server disable on Server A
    scenario = 'server_disable';
    started = await harness.invoke<{ runId: string }>('flows.start', { flowId, requestId: 'req-server-disable' });
    assert.equal((await harness.runtime.runs.wait(started.runId)).status, 'succeeded');

    assert.equal(serverA.calls.length, 0, 'blocked Server A tool must never execute upstream');
    assert.equal(serverB.calls.length, 6, 'unrelated Server B tool must succeed in every scenario');
  } finally {
    await harness.cleanup();
    await serverA.close();
    await serverB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global security boundaries remain strictly enforced for folder grants, executor archival, policy downgrade, and MCP Apps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-global-security-boundaries-'));
  const workDir = join(dir, 'workspace');
  const sharedDir = join(dir, 'shared');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });

  const mock = await startMockMcpServer([
    {
      name: 'widget_ping',
      description: 'Ping widget tool',
      inputSchema: { type: 'object', properties: {} },
    },
  ]);

  let harness!: ReturnType<typeof makeHarness>;
  let grantToRevoke: { id: string; version: number } | undefined;
  let botToDowngrade: { id: string; version: number } | undefined;
  let mode: 'revoke_folder_grant' | 'downgrade_policy' | 'archive_bot' = 'revoke_folder_grant';
  let approvalPrompts = 0;

  harness = makeHarness(dir, async (execution) => {
    const attempt = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt, 'send_intent');
    execution.phase(attempt, 'accepted');

    if (mode === 'revoke_folder_grant' && grantToRevoke) {
      await harness.invoke('grants.revoke', {
        id: grantToRevoke.id,
        expectedVersion: grantToRevoke.version,
      });
      await assert.rejects(
        async () => await execution.callTool(attempt, 'c-after-revoke', 'write_file', { path: 'a.txt', content: 'x' }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      execution.phase(attempt, 'terminal');
      return { text: 'revoked-blocked' };
    }

    if (mode === 'downgrade_policy' && botToDowngrade) {
      const current = harness.store.get<Item & { version: number; name: string; role: string }>(
        'bots',
        botToDowngrade.id,
      )!;
      await harness.invoke('bots.save', {
        id: current.id,
        expectedVersion: current.version,
        name: current.name,
        role: current.role,
        workspacePath: workDir,
        permissionPolicy: 'ask',
      });
      // Policy downgrade from trusted -> ask must immediately require user approval on write_file.
      await execution.callTool(attempt, 'c-write-after-downgrade', 'write_file', {
        path: 'downgraded.txt',
        content: 'needs approval',
      });
      execution.phase(attempt, 'terminal');
      return { text: 'downgraded-approved' };
    }

    if (mode === 'archive_bot' && botToDowngrade) {
      const current = harness.store.get<Item & { version: number }>('bots', botToDowngrade.id)!;
      await harness.invoke('bots.archive', {
        botId: current.id,
        expectedVersion: current.version,
      });
      await assert.rejects(
        async () => await execution.callTool(attempt, 'c-after-archive', 'write_file', { path: 'b.txt', content: 'x' }),
        (err: unknown) => err instanceof HostError && err.code === 'EXECUTOR_UNAVAILABLE',
      );
      execution.phase(attempt, 'terminal');
      return { text: 'archive-blocked' };
    }

    execution.phase(attempt, 'terminal');
    return { text: 'ok' };
  });

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      approvalPrompts += 1;
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `approve-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  try {
    const bot = await harness.invoke<Item & { version: number }>('bots.save', {
      name: 'Guard Bot',
      role: 'Verify boundaries',
      workspacePath: workDir,
      permissionPolicy: 'trusted',
    });
    botToDowngrade = { id: bot.id, version: bot.version };

    const folderGrant = await harness.invoke<Item & { version: number }>('grants.save', {
      executor: { kind: 'bot', id: bot.id },
      toolName: 'read_file',
      resourcePath: sharedDir,
      access: 'read',
    });
    grantToRevoke = { id: folderGrant.id, version: folderGrant.version };

    // 1. Revoking a non-MCP folder grant must immediately trigger TOOL_GRANT_CHANGED.
    mode = 'revoke_folder_grant';
    let sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-revoke-folder',
      text: 'check revoke',
    });
    await harness.waitSucceeded(sent.runId);

    // 2. mcpApps.callTool succeeds after a no-op tools.testConnection, and rejects after opt-out.
    const savedMcp = await harness.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Widget MCP',
      url: mock.url,
      authKind: 'none',
    });
    const readyMcp = await harness.invoke<Item & { version: number }>('tools.testConnection', {
      serverId: savedMcp.id,
      expectedVersion: savedMcp.version,
    });
    const probedAgain = await harness.invoke<Item & { version: number }>('tools.testConnection', {
      serverId: readyMcp.id,
      expectedVersion: readyMcp.version,
    });
    assert.equal(probedAgain.version, readyMcp.version);

    const appRes = (await harness.invoke('mcpApps.callTool', {
      executor: { kind: 'bot', id: bot.id },
      serverId: readyMcp.id,
      toolName: 'widget_ping',
      arguments: {},
    })) as { content: Array<{ text: string }> };
    assert.equal(appRes.content[0]?.text, 'ok:widget_ping');

    await harness.invoke('tools.unbindServer', {
      serverId: readyMcp.id,
      executor: { kind: 'bot', id: bot.id },
    });
    await assert.rejects(
      () =>
        harness.invoke('mcpApps.callTool', {
          executor: { kind: 'bot', id: bot.id },
          serverId: readyMcp.id,
          toolName: 'widget_ping',
          arguments: {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // 3. Mid-run permissionPolicy downgrade from trusted -> ask immediately enforces approval.
    mode = 'downgrade_policy';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-downgrade',
      text: 'check downgrade',
    });
    await harness.waitSucceeded(sent.runId);
    assert.equal(approvalPrompts, 1, 'downgrading trusted -> ask mid-run must trigger approval');

    // 4. Mid-run executor archival immediately blocks tool execution with BOT_ARCHIVED.
    mode = 'archive_bot';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-archive',
      text: 'check archive',
    });
    await harness.waitSucceeded(sent.runId);
  } finally {
    await harness.cleanup();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
