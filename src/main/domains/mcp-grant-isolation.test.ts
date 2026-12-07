import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Item, type Models } from '../../shared/host';
import { formatToolErrorText } from '../../shared/tool-errors';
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
  const dataDir = join(dir, 'host-data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataDir);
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
    await harness.invoke('tools.bindServer', { serverId, executor: { kind: 'flow', id: flow.id }, access: 'write' });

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
    await harness.invoke('tools.bindServer', {
      serverId: serverAId,
      executor: { kind: 'flow', id: flowId },
      access: 'write',
    });
    await harness.invoke('tools.bindServer', {
      serverId: readyB.id,
      executor: { kind: 'flow', id: flowId },
      access: 'write',
    });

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
      // Policy downgrade from trusted -> ask mid-run immediately rejects with TOOL_POLICY_TIGHTENED.
      await assert.rejects(
        async () =>
          await execution.callTool(attempt, 'c-write-after-downgrade', 'write_file', {
            path: 'downgraded.txt',
            content: 'needs approval',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_POLICY_TIGHTENED',
      );
      execution.phase(attempt, 'terminal');
      return { text: 'downgraded-blocked' };
    }

    if (mode === 'archive_bot' && botToDowngrade) {
      const current = harness.store.get<Item & { version: number }>('bots', botToDowngrade.id)!;
      await harness.invoke('bots.archive', {
        botId: current.id,
        expectedVersion: current.version,
      });
      await assert.rejects(
        async () => await execution.callTool(attempt, 'c-after-archive', 'write_file', { path: 'b.txt', content: 'x' }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_POLICY_TIGHTENED',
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

    // 3. Mid-run permissionPolicy downgrade from trusted -> ask immediately fails closed with TOOL_POLICY_TIGHTENED.
    mode = 'downgrade_policy';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-downgrade',
      text: 'check downgrade',
    });
    await harness.waitSucceeded(sent.runId);
    assert.equal(approvalPrompts, 0, 'downgrading trusted -> ask mid-run must reject before prompting');

    // 4. Mid-run executor archival immediately blocks tool execution with TOOL_POLICY_TIGHTENED.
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

test('mid-run capability toggles are domain-scoped, widening never aborts active tools, and pre-check rejections record failed steps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-domain-scoped-grants-'));
  const workDir = join(dir, 'workspace');
  const extraDir = join(dir, 'extra');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(extraDir, { recursive: true });
  writeFileSync(join(workDir, 'note.txt'), 'hello-workspace', 'utf8');
  writeFileSync(join(extraDir, 'extra.txt'), 'hello-extra', 'utf8');

  const mock = await startMockMcpServer([
    {
      name: 'query_items',
      description: 'Read items from remote source',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    },
  ]);

  let harness!: ReturnType<typeof makeHarness>;
  let botId = '';
  let mcpQualified = '';
  let scenario: 'widen_shell_and_grant' | 'revoke_shell' | 'approval_rules_live' | 'other_domain_revokes' =
    'widen_shell_and_grant';
  let writeApprovalPrompts = 0;
  let rememberNextRule = false;

  harness = makeHarness(dir, async (execution) => {
    const attempt = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt, 'send_intent');
    execution.phase(attempt, 'accepted');

    if (scenario === 'widen_shell_and_grant') {
      // Baseline MCP call before mid-run widening.
      const before = (await execution.callTool(attempt, 'c-before', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'before' },
      })) as { content: Array<{ text: string }> };
      assert.equal(before.content[0]?.text, 'ok:query_items');

      // Mid-run widening: enable allowShell (false -> true) and add a brand-new folder grant.
      await harness.invoke('bots.setAllowShell', { botId, allowShell: true });
      await harness.invoke('grants.save', {
        executor: { kind: 'bot', id: botId },
        toolName: 'read_file',
        resourcePath: extraDir,
        access: 'read',
      });

      // Unrelated MCP, file read, and tool_search calls MUST continue succeeding.
      const afterMcp = (await execution.callTool(attempt, 'c-after-mcp', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'after' },
      })) as { content: Array<{ text: string }> };
      assert.equal(afterMcp.content[0]?.text, 'ok:query_items');
      const readRes = (await execution.callTool(attempt, 'c-after-read', 'read_file', {
        path: 'note.txt',
      })) as { text: string };
      assert.equal(readRes.text, 'hello-workspace');
      await execution.callTool(attempt, 'c-after-search', TOOL_SEARCH_NAME, { query: 'query_items', limit: 5 });

      execution.phase(attempt, 'terminal');
      return { text: 'widening-isolated-ok' };
    }

    if (scenario === 'revoke_shell') {
      // Revoke allowShell mid-run (true -> false).
      await harness.invoke('bots.setAllowShell', { botId, allowShell: false });

      // Calling run_shell MUST immediately reject with TOOL_GRANT_CHANGED and record a failed RunStep.
      await assert.rejects(
        async () => await execution.callTool(attempt, 'c-shell-revoked', 'run_shell', { command: 'echo hi' }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      const runSnapshot = harness.runtime.runs.get(execution.run.id);
      const failedShellStep = runSnapshot?.steps?.find(
        (step) => step.name === 'run_shell' && step.status === 'failed' && step.error === 'TOOL_GRANT_CHANGED',
      );
      assert.ok(failedShellStep, 'pre-check TOOL_GRANT_CHANGED must record a failed RunStep for observability');

      // Unrelated MCP, file read, and tool_search calls MUST STILL SUCCEED!
      const afterMcp = (await execution.callTool(attempt, 'c-mcp-still-ok', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'still-ok' },
      })) as { content: Array<{ text: string }> };
      assert.equal(afterMcp.content[0]?.text, 'ok:query_items');
      const readRes = (await execution.callTool(attempt, 'c-read-still-ok', 'read_file', {
        path: 'note.txt',
      })) as { text: string };
      assert.equal(readRes.text, 'hello-workspace');

      execution.phase(attempt, 'terminal');
      return { text: 'shell-revoke-isolated-ok' };
    }

    if (scenario === 'approval_rules_live') {
      // 1. First write_file prompts user and saves a persistent approval rule (rememberRule: true).
      rememberNextRule = true;
      await execution.callTool(attempt, 'c-write-1', 'write_file', { path: 'a.txt', content: 'first' });
      assert.equal(writeApprovalPrompts, 1);

      // 2. Saving the approval rule mid-run must NOT break subsequent tools and must auto-approve matching write_file.
      rememberNextRule = false;
      await execution.callTool(attempt, 'c-write-2', 'write_file', { path: 'b.txt', content: 'second' });
      assert.equal(writeApprovalPrompts, 1, 'second write_file must auto-approve via newly saved approval rule');
      const mcpRes = (await execution.callTool(attempt, 'c-mcp-after-rule', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'after-rule' },
      })) as { content: Array<{ text: string }> };
      assert.equal(mcpRes.content[0]?.text, 'ok:query_items');

      // 3. Deleting the approval rule mid-run must NOT break unrelated MCP, and must immediately re-prompt write_file.
      const rules =
        (await harness.invoke<Array<{ id: string }>>('approvalRules.list', {
          executor: { kind: 'bot', id: botId },
        })) ?? [];
      assert.equal(rules.length, 1);
      await harness.invoke('approvalRules.delete', { id: rules[0]!.id });

      const mcpAfterDelete = (await execution.callTool(attempt, 'c-mcp-after-del', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'after-del' },
      })) as { content: Array<{ text: string }> };
      assert.equal(mcpAfterDelete.content[0]?.text, 'ok:query_items');

      await execution.callTool(attempt, 'c-write-3', 'write_file', { path: 'c.txt', content: 'third' });
      assert.equal(
        writeApprovalPrompts,
        2,
        'deleting approval rule mid-run must immediately restore interactive approval',
      );

      execution.phase(attempt, 'terminal');
      return { text: 'approval-rules-live-ok' };
    }

    if (scenario === 'other_domain_revokes') {
      // Disable SSH & Android engineering capabilities, opt out of Computer Use, and disable browserProfile mid-run.
      harness.domains.bindRuntimePorts({ engineeringCapabilities: { ssh: false, android: false } });
      await harness.invoke('computer.unbindExecutor', {
        executor: { kind: 'bot', id: botId },
      });
      const currentBot = harness.store.get<Item & { version: number; name: string; role: string }>('bots', botId)!;
      await harness.invoke('bots.save', {
        id: currentBot.id,
        expectedVersion: currentBot.version,
        name: currentBot.name,
        role: currentBot.role,
        workspacePath: workDir,
        permissionPolicy: 'trusted',
        allowShell: false,
        browserProfile: { mode: 'disabled' },
      });

      const liveRun = harness.runtime.runs.get(execution.run.id)!;
      // Each affected tool domain rejects cleanly with TOOL_GRANT_CHANGED.
      assert.throws(
        () =>
          harness.domains.validatePrepared(liveRun, execution.prepared, {
            toolName: TOOL_CALL_NAME,
            input: { name: 'ssh_list_hosts', arguments: {} },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      assert.throws(
        () =>
          harness.domains.validatePrepared(liveRun, execution.prepared, {
            toolName: TOOL_CALL_NAME,
            input: { name: 'android_list_devices', arguments: {} },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      assert.throws(
        () =>
          harness.domains.validatePrepared(liveRun, execution.prepared, {
            toolName: 'cua_screenshot',
            input: {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      assert.throws(
        () =>
          harness.domains.validatePrepared(liveRun, execution.prepared, {
            toolName: 'browser_open',
            input: { url: 'https://example.com' },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );

      // Unrelated MCP & file tools STILL pass and execute cleanly!
      const mcpStillOk = (await execution.callTool(attempt, 'c-mcp-isolated', TOOL_CALL_NAME, {
        name: mcpQualified,
        arguments: { q: 'isolated' },
      })) as { content: Array<{ text: string }> };
      assert.equal(mcpStillOk.content[0]?.text, 'ok:query_items');
      const readStillOk = (await execution.callTool(attempt, 'c-read-isolated', 'read_file', {
        path: 'note.txt',
      })) as { text: string };
      assert.equal(readStillOk.text, 'hello-workspace');

      // Deferred MCP pre-check rejection records unwrapped target tool name in RunStep.
      await harness.invoke('tools.unbindServer', {
        serverId: readyServerId,
        executor: { kind: 'bot', id: botId },
      });
      await assert.rejects(
        async () =>
          await execution.callTool(attempt, 'c-mcp-revoked', TOOL_CALL_NAME, {
            name: mcpQualified,
            arguments: { q: 'blocked' },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED',
      );
      const runAfterMcpRevoke = harness.runtime.runs.get(execution.run.id);
      const failedMcpStep = runAfterMcpRevoke?.steps?.find(
        (step) => step.name === mcpQualified && step.status === 'failed' && step.error === 'TOOL_GRANT_CHANGED',
      );
      assert.ok(failedMcpStep, 'deferred tool_call pre-check rejection must record unwrapped target tool name');

      execution.phase(attempt, 'terminal');
      return { text: 'other-domain-revokes-ok' };
    }

    execution.phase(attempt, 'terminal');
    return { text: 'ok' };
  });

  let readyServerId = '';

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      if (record.details?.toolName === 'write_file') writeApprovalPrompts += 1;
      const shouldRemember = rememberNextRule && record.details?.toolName === 'write_file';
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `approve-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
          ...(shouldRemember ? { rememberRule: true } : {}),
        });
      });
    },
  });

  try {
    const savedMcp = await harness.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Analytics MCP',
      url: mock.url,
      authKind: 'none',
    });
    const readyMcp = await harness.invoke<
      Item & { version: number; tools: Array<{ name: string; qualifiedName: string }> }
    >('tools.testConnection', {
      serverId: savedMcp.id,
      expectedVersion: savedMcp.version,
    });
    const deferredMcp = await harness.invoke<Item & { version: number }>('tools.setProgressiveDiscovery', {
      serverId: readyMcp.id,
      expectedVersion: readyMcp.version,
      mode: 'always',
    });
    readyServerId = deferredMcp.id;
    mcpQualified = readyMcp.tools[0]!.qualifiedName;

    // Create BOT with allowShell: false (reproducing the exact mid-run toggle scenario).
    const bot = await harness.invoke<Item & { version: number }>('bots.save', {
      name: 'Analyst Bot',
      role: 'Run scoped tool checks',
      workspacePath: workDir,
      permissionPolicy: 'trusted',
      allowShell: false,
      browserProfile: { mode: 'default' },
    });
    botId = bot.id;

    // 1. Widening allowShell (false -> true) and adding a new folder grant mid-run must NOT break active tools.
    scenario = 'widen_shell_and_grant';
    let sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-widen-shell',
      text: 'run with shell off then turn on',
    });
    await harness.waitSucceeded(sent.runId);

    // 2. Revoking allowShell (true -> false) mid-run blocks only run_shell, records failed step, keeps MCP/file ok.
    scenario = 'revoke_shell';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-revoke-shell',
      text: 'run with shell on then turn off',
    });
    await harness.waitSucceeded(sent.runId);

    // 3. Approval rules live evaluation under `ask` policy: save & delete mid-run never cause TOOL_GRANT_CHANGED.
    const latestBot = harness.store.get<Item & { version: number; name: string; role: string }>('bots', botId)!;
    await harness.invoke('bots.save', {
      id: latestBot.id,
      expectedVersion: latestBot.version,
      name: latestBot.name,
      role: latestBot.role,
      workspacePath: workDir,
      permissionPolicy: 'ask',
      allowShell: false,
      browserProfile: { mode: 'default' },
    });
    scenario = 'approval_rules_live';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-approval-rules',
      text: 'check live approval rules',
    });
    await harness.waitSucceeded(sent.runId);

    // 4. SSH, Android, Computer Use, and Browser profile revocations stay domain-scoped.
    const preDomainBot = harness.store.get<Item & { version: number; name: string; role: string }>('bots', botId)!;
    await harness.invoke('bots.save', {
      id: preDomainBot.id,
      expectedVersion: preDomainBot.version,
      name: preDomainBot.name,
      role: preDomainBot.role,
      workspacePath: workDir,
      permissionPolicy: 'trusted',
      allowShell: false,
      browserProfile: { mode: 'default' },
    });
    harness.domains.bindRuntimePorts({ engineeringCapabilities: { ssh: true, android: true } });
    scenario = 'other_domain_revokes';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-other-domains',
      text: 'check other capability domains',
    });
    await harness.waitSucceeded(sent.runId);

    // 5. Verify model-facing TOOL_GRANT_CHANGED guidance discourages blind retries.
    const grantChangedText = formatToolErrorText(new HostError('TOOL_GRANT_CHANGED'));
    assert.match(grantChangedText, /Do not retry this tool in the current turn/i);
  } finally {
    await harness.cleanup();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR edge cases: folder grant contextFingerprint refresh, default browserProfile normalization, and Flow stepId pre-check step name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-domain-grants-cr-'));
  const workDir = join(dir, 'workspace');
  const sharedDir = join(dir, 'shared');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  writeFileSync(join(workDir, 'doc.txt'), 'flow-doc', 'utf8');

  let harness!: ReturnType<typeof makeHarness>;
  let mode: 'fp_probe' | 'browser_default_equiv' | 'flow_shell_revoke' | 'flow_shell_widen' = 'fp_probe';
  const fingerprints: string[] = [];
  let botId = '';
  let flowId = '';

  harness = makeHarness(dir, async (execution) => {
    const attempt = execution.attempt({ provider: 'mock', model: 'mock-1' });
    execution.phase(attempt, 'send_intent');
    execution.phase(attempt, 'accepted');

    if (mode === 'fp_probe') {
      fingerprints.push(String(execution.prepared.contextFingerprint ?? ''));
      execution.phase(attempt, 'terminal');
      return { text: 'fp-ok' };
    }

    if (mode === 'browser_default_equiv') {
      const currentBot = harness.store.get<Item & { version: number; name: string; role: string }>('bots', botId)!;
      // Saving equivalent `{ mode: 'default' }` when initial browserProfile was `undefined` must NOT trip TOOL_GRANT_CHANGED.
      await harness.invoke('bots.save', {
        id: currentBot.id,
        expectedVersion: currentBot.version,
        name: currentBot.name,
        role: currentBot.role,
        workspacePath: workDir,
        permissionPolicy: 'trusted',
        browserProfile: { mode: 'default' },
      });
      const liveRun = harness.runtime.runs.get(execution.run.id)!;
      harness.domains.validatePrepared(liveRun, execution.prepared, {
        toolName: 'browser_open',
        input: { url: 'https://example.com' },
      });
      execution.phase(attempt, 'terminal');
      return { text: 'browser-default-equiv-ok' };
    }

    if (mode === 'flow_shell_revoke') {
      await harness.invoke('flows.setAllowShell', { flowId, allowShell: false });
      await assert.rejects(
        async () =>
          await execution.callTool(attempt, 'c-flow-sh', 'invoke_flow_tool', {
            stepId: 'step-sh',
            arguments: { command: 'echo blocked' },
          }),
        (err: unknown) =>
          err instanceof HostError && err.code === 'TOOL_GRANT_CHANGED' && err.details?.toolName === 'run_shell',
      );
      const runSnapshot = harness.runtime.runs.get(execution.run.id);
      const failedStep = runSnapshot?.steps?.find(
        (step) => step.name === 'run_shell' && step.status === 'failed' && step.error === 'TOOL_GRANT_CHANGED',
      );
      assert.ok(failedStep, 'Flow stepId-inferred invoke_flow_tool rejection must record resolved tool name run_shell');

      // Unrelated Flow read_file step still succeeds.
      const readRes = (await execution.callTool(attempt, 'c-flow-read', 'invoke_flow_tool', {
        stepId: 'step-read',
        arguments: { path: 'doc.txt' },
      })) as { text: string };
      assert.equal(readRes.text, 'flow-doc');

      execution.phase(attempt, 'terminal');
      return { text: 'flow-shell-revoke-ok' };
    }

    if (mode === 'flow_shell_widen') {
      await harness.invoke('flows.setAllowShell', { flowId, allowShell: true });
      const readRes = (await execution.callTool(attempt, 'c-flow-read-widen', 'invoke_flow_tool', {
        stepId: 'step-read',
        arguments: { path: 'doc.txt' },
      })) as { text: string };
      assert.equal(readRes.text, 'flow-doc');
      execution.phase(attempt, 'terminal');
      return { text: 'flow-shell-widen-ok' };
    }

    execution.phase(attempt, 'terminal');
    return { text: 'ok' };
  });

  try {
    // 1. BOT created with browserProfile: undefined.
    const bot = await harness.invoke<Item & { version: number }>('bots.save', {
      name: 'CR Check Bot',
      role: 'Verify edge cases',
      workspacePath: workDir,
      permissionPolicy: 'trusted',
    });
    botId = bot.id;

    // Cross-turn contextFingerprint must update when read-only folder grants are added or revoked.
    mode = 'fp_probe';
    let sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-fp-1',
      text: 'turn 1',
    });
    await harness.waitSucceeded(sent.runId);

    const grant = await harness.invoke<Item & { version: number }>('grants.save', {
      executor: { kind: 'bot', id: botId },
      toolName: 'read_file',
      resourcePath: sharedDir,
      access: 'read',
    });
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-fp-2',
      text: 'turn 2',
    });
    await harness.waitSucceeded(sent.runId);

    await harness.invoke('grants.revoke', { id: grant.id, expectedVersion: grant.version });
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-fp-3',
      text: 'turn 3',
    });
    await harness.waitSucceeded(sent.runId);

    assert.equal(fingerprints.length, 3);
    assert.notEqual(fingerprints[0], fingerprints[1], 'adding folder grant must advance cross-turn contextFingerprint');
    assert.notEqual(
      fingerprints[1],
      fingerprints[2],
      'revoking folder grant must advance cross-turn contextFingerprint',
    );

    // 2. Saving equivalent `{ mode: 'default' }` browserProfile mid-run does not trip TOOL_GRANT_CHANGED.
    mode = 'browser_default_equiv';
    sent = await harness.invoke<{ runId: string }>('conversations.send', {
      botId,
      requestId: 'req-browser-default',
      text: 'check browser default normalization',
    });
    await harness.waitSucceeded(sent.runId);

    // 3. Flow allowShell revocation & stepId-inferred invoke_flow_tool rejection + Flow allowShell widening.
    const flow = await harness.invoke<Item & { version: number }>('flows.save', {
      name: 'Scoped Shell Flow',
      goal: 'Read doc and optionally run shell',
      output: 'Summary',
      workspacePath: workDir,
      permissionPolicy: 'trusted',
      allowShell: true,
      steps: [
        { id: 'step-sh', instruction: 'Run shell command', kind: 'tool', toolName: 'run_shell', required: false },
        { id: 'step-read', instruction: 'Read doc', kind: 'tool', toolName: 'read_file', required: true },
      ],
    });
    flowId = flow.id;

    mode = 'flow_shell_revoke';
    let started = await harness.invoke<{ runId: string }>('flows.start', {
      flowId,
      requestId: 'req-flow-sh-revoke',
    });
    await harness.waitSucceeded(started.runId);

    mode = 'flow_shell_widen';
    started = await harness.invoke<{ runId: string }>('flows.start', {
      flowId,
      requestId: 'req-flow-sh-widen',
    });
    await harness.waitSucceeded(started.runId);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
