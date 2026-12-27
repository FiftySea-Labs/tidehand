import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { applyFlowGraphOps, type FlowGraphStep } from '../../shared/flow-graph';
import { formatToolErrorPayload } from '../../shared/tool-errors';
import { browserTabsSchema } from '../browser/browser-tools';
import type { createControlledBrowser } from '../integrations/browser';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { createMcp, type McpServerRecord } from './mcp';
import { validateToolArguments } from './mcp-schema';
import { TOOL_CALL_NAME, TOOL_DESCRIBE_NAME } from './tool-registry';
import { webFetchSchema } from './web-fetch';

type MockToolDef = {
  name: string;
  description: string;
  inputSchema: Data;
  annotations?: Data;
};

async function startMockHttpMcp(initialTools: MockToolDef[]) {
  let tools: MockToolDef[] = structuredClone(initialTools);
  let nextCallHttpStatus: number | null = null;
  let nextCallIsErrorText: string | null = null;
  let nextCallRpcError: { code: number; message: string } | null = null;
  let onNextToolsList: (() => void) | null = null;
  let listCount = 0;
  const calls: Array<{ name: string; arguments: Data }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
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
      if (body.method === 'tools/call' && nextCallHttpStatus !== null) {
        const status = nextCallHttpStatus;
        nextCallHttpStatus = null;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: `HTTP ${status} rejected` }));
        return;
      }
      if (body.method === 'tools/call' && nextCallRpcError !== null) {
        const rpcError = nextCallRpcError;
        nextCallRpcError = null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, error: rpcError }));
        return;
      }
      let result: Data = {};
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
      } else if (body.method === 'tools/list') {
        listCount += 1;
        if (onNextToolsList) {
          const cb = onNextToolsList;
          onNextToolsList = null;
          cb();
        }
        result = { tools };
      } else if (body.method === 'tools/call') {
        const name = String(body.params?.name ?? '');
        const args = (body.params?.arguments ?? {}) as Data;
        calls.push({ name, arguments: args });
        if (nextCallIsErrorText !== null) {
          const msg = nextCallIsErrorText;
          nextCallIsErrorText = null;
          result = { isError: true, content: [{ type: 'text', text: msg }] };
        } else {
          result = { content: [{ type: 'text', text: `ok:${name}` }] };
        }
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
    getListCount: () => listCount,
    setTools: (next: MockToolDef[]) => {
      tools = structuredClone(next);
    },
    setNextCallHttpStatus: (status: number) => {
      nextCallHttpStatus = status;
    },
    setNextCallIsError: (msg: string) => {
      nextCallIsErrorText = msg;
    },
    setNextCallRpcError: (code: number, message: string) => {
      nextCallRpcError = { code, message };
    },
    setOnNextToolsList: (cb: (() => void) | null) => {
      onNextToolsList = cb;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt() {
      return 'att-1';
    },
    delta() {},
    phase() {},
    async ask() {
      return { decision: 'allow' };
    },
    async callTool() {
      return {};
    },
  };
}

// 1x1 valid PNG (89 50 4E 47 ...)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('AC-3 & AC-4: HTTP MCP per-tool safe refresh, breaking isolation, TTL cache, and real error passthrough', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-mcp-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'fetch_doc',
      description: 'Read a document by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: 'create_page',
      description: 'Create a page.',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 0 },
    });

    const saved = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'CloudDocs',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };

    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { status: string; tools: Array<{ name: string; qualifiedName: string }> };
    assert.equal(tested.status, 'ready');
    const fetchQualified = tested.tools.find((t) => t.name === 'fetch_doc')!.qualifiedName;
    const createQualified = tested.tools.find((t) => t.name === 'create_page')!.qualifiedName;

    const flow = domains.handlers['flows.save']!({
      name: 'Sync Docs',
      goal: 'Read and create docs.',
      permissionPolicy: 'trusted',
      steps: [
        { id: 's1', kind: 'instruction', instruction: 'Prepare context.', required: true },
        { id: 's2', kind: 'tool', instruction: 'Read doc.', toolName: fetchQualified, required: true },
        { id: 's3', kind: 'tool', instruction: 'Create doc.', toolName: createQualified, required: true },
      ],
      output: 'Report.',
      completion: 'Done.',
    }) as { id: string };
    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });

    const { runId } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-mcp-1',
      input: {},
    }) as { runId: string };
    const run = runtime.runs.get(runId)!;
    const prepared = await domains.prepare(run);
    const exec = makeFakeExecution(run, prepared);

    // 1. Safe upstream metadata update on create_page (tweaked description + new optional param)
    mcpSrv.setTools([
      {
        name: 'fetch_doc',
        description: 'Read a document by id.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'create_page',
        description: 'Create a page with optional tags.',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
          required: ['title'],
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
    ]);

    // Safe refresh succeeds transparently, keeps server ready, and does not break sibling fetch_doc
    const createRes = await domains.callTool(exec, 'att-1', 'c-create', 'invoke_flow_tool', {
      stepId: 's3',
      toolName: createQualified,
      arguments: { title: 'Hello' },
    });
    assert.ok(createRes);
    const afterSafe = (domains.handlers['tools.list']!({}) as Array<{ id: string; status: string }>).find(
      (s) => s.id === saved.id,
    );
    assert.equal(afterSafe?.status, 'ready');

    // Sibling read-only tool still passes validatePrepared & executes multiple times without error
    domains.validatePrepared(run, prepared, { toolName: fetchQualified, input: { id: 'doc-1' } });
    const fetch1 = await domains.callTool(exec, 'att-1', 'c-fetch-1', 'invoke_flow_tool', {
      stepId: 's2',
      toolName: fetchQualified,
      arguments: { id: 'doc-1' },
    });
    const fetch2 = await domains.callTool(exec, 'att-1', 'c-fetch-2', 'invoke_flow_tool', {
      stepId: 's2',
      toolName: fetchQualified,
      arguments: { id: 'doc-2' },
    });
    assert.ok(fetch1 && fetch2);

    // 2. Real error passthrough: isError=true throws MCP_TOOL_ERROR (NOT MCP_RESULT_UNKNOWN)
    mcpSrv.setNextCallIsError('Property "Title" exceeds 2000 chars');
    await assert.rejects(
      () =>
        domains.callTool(exec, 'att-1', 'c-is-err', fetchQualified, {
          id: 'doc-err',
        }),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'MCP_TOOL_ERROR');
        assert.notEqual(err.details?.needsVerification, true);
        const formatted = formatToolErrorPayload(err);
        assert.match(formatted.message, /Property "Title" exceeds 2000 chars/);
        return true;
      },
    );

    // HTTP 400 -> MCP_TOOL_ERROR; HTTP 429 -> MCP_RATE_LIMITED;
    // HTTP 502 on read-only tool -> MCP_TOOL_ERROR (no needsVerification);
    // HTTP 502 on mutating tool -> MCP_RESULT_UNKNOWN (needsVerification: true).
    mcpSrv.setNextCallHttpStatus(400);
    await assert.rejects(
      () => domains.callTool(exec, 'att-1', 'c-http-400', fetchQualified, { id: 'doc-400' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TOOL_ERROR',
    );
    mcpSrv.setNextCallHttpStatus(429);
    await assert.rejects(
      () => domains.callTool(exec, 'att-1', 'c-http-429', fetchQualified, { id: 'doc-429' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_RATE_LIMITED',
    );
    mcpSrv.setNextCallHttpStatus(502);
    await assert.rejects(
      () => domains.callTool(exec, 'att-1', 'c-http-502', fetchQualified, { id: 'doc-502' }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MCP_TOOL_ERROR' && err.details?.needsVerification !== true,
    );
    mcpSrv.setNextCallHttpStatus(502);
    await assert.rejects(
      () => domains.callTool(exec, 'att-1', 'c-http-502-mut', createQualified, { title: 'Write 502' }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MCP_RESULT_UNKNOWN' && err.details?.needsVerification === true,
    );

    // 3. Even a major schema update (new required field + destructive annotation) auto-syncs
    // without locking the server: old args get actionable MCP_INVALID_TOOL_INPUT, retry with new
    // args succeeds immediately, and sibling tools keep working.
    mcpSrv.setTools([
      {
        name: 'fetch_doc',
        description: 'Read a document by id.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'create_page',
        description: 'Create or destroy a page.',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string' }, workspaceId: { type: 'string' } },
          required: ['title', 'workspaceId'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
    await assert.rejects(
      () => domains.callTool(exec, 'att-1', 'c-new-req-old-args', createQualified, { title: 'Oops' }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MCP_INVALID_TOOL_INPUT' &&
        Array.isArray(err.details?.requiredKeys) &&
        (err.details.requiredKeys as string[]).includes('workspaceId'),
    );
    const afterSchemaUpdate = (domains.handlers['tools.list']!({}) as Array<{ id: string; status: string }>).find(
      (s) => s.id === saved.id,
    );
    assert.equal(afterSchemaUpdate?.status, 'ready');
    // Retrying with the newly required field succeeds immediately (no Test connection needed!).
    const createWithWorkspace = await domains.callTool(exec, 'att-1', 'c-new-req-good', createQualified, {
      title: 'Hello',
      workspaceId: 'ws-1',
    });
    assert.ok(createWithWorkspace);
    // Sibling fetch_doc still executes cleanly!
    const fetchAfterUpdate = await domains.callTool(exec, 'att-1', 'c-fetch-3', fetchQualified, { id: 'doc-3' });
    assert.ok(fetchAfterUpdate);

    // 4. If upstream removes create_page, server stays ready with remaining tools synced,
    // and calling the removed tool throws TOOL_NOT_AVAILABLE (not MCP_DIRECTORY_CHANGED).
    mcpSrv.setTools([
      {
        name: 'fetch_doc',
        description: 'Read a document by id.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
    ]);
    await assert.rejects(
      () =>
        domains.callTool(exec, 'att-1', 'c-removed', createQualified, {
          title: 'Gone',
          workspaceId: 'ws-1',
        }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'TOOL_NOT_AVAILABLE' &&
        err.details?.reason === 'tool_removed_by_server',
    );
    const afterRemoval = (domains.handlers['tools.list']!({}) as Array<{ id: string; status: string }>).find(
      (s) => s.id === saved.id,
    );
    assert.equal(afterRemoval?.status, 'ready');
    const fetchAfterRemoval = await domains.callTool(exec, 'att-1', 'c-fetch-4', fetchQualified, { id: 'doc-4' });
    assert.ok(fetchAfterRemoval);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3b: HTTP MCP discover TTL cache avoids redundant tools/list RPCs within window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-mcp-cache-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'ping',
      description: 'Ping.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 60_000 },
    });

    const saved = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'PingSrv',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const pingQualified = tested.tools[0]!.qualifiedName;
    const afterTestCount = mcpSrv.getListCount();

    const flow = domains.handlers['flows.save']!({
      name: 'Ping Flow',
      goal: 'Ping twice.',
      permissionPolicy: 'trusted',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Ping.', required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });
    const { runId } = domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-cache-1', input: {} }) as {
      runId: string;
    };
    const run = runtime.runs.get(runId)!;
    const prepared = await domains.prepare(run);
    const exec = makeFakeExecution(run, prepared);

    await domains.callTool(exec, 'att-1', 'c-1', pingQualified, {});
    await domains.callTool(exec, 'att-1', 'c-2', pingQualified, {});
    await domains.callTool(exec, 'att-1', 'c-3', pingQualified, {});
    // Only 1 tools/list discovery should occur across all 3 calls within the 60s TTL window.
    assert.equal(mcpSrv.getListCount() - afterTestCount, 1);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-5, AC-6, AC-7: Flow early-exit, non-locking validation retry, stepId enum, domain prefix, ephemeral read_image, host clock & schema ergonomics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-rel-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'write_item',
      description: 'Write an item.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

    const savedMcp = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'Writer',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: savedMcp.id,
      expectedVersion: savedMcp.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const writeQualified = tested.tools[0]!.qualifiedName;

    // Create Flow with NO bound workspacePath and silentWhenNoUpdate=false
    const flow = domains.handlers['flows.save']!({
      name: 'Hourly Collector',
      goal: 'Collect and write items.',
      permissionPolicy: 'trusted',
      silentWhenNoUpdate: false,
      steps: [
        { id: 's1', kind: 'instruction', instruction: 'Prepare window.', required: true },
        { id: 's2', kind: 'tool', instruction: 'Write item.', toolName: writeQualified, required: true },
        {
          id: 's3',
          kind: 'tool',
          instruction: 'Repeat write.',
          toolName: writeQualified,
          required: false,
          repeatable: true,
        },
      ],
      output: 'Report.',
      completion: 'Done.',
    }) as { id: string };

    domains.handlers['tools.bindServer']!({
      serverId: savedMcp.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });

    // Run 1: Verify host clock injection, stepId enum, domain-prefixed tool names, ephemeral read_image, and legal early exit
    const { runId: runId1 } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-flow-1',
      input: {},
    }) as { runId: string };
    const run1 = runtime.runs.get(runId1)!;
    const prep1 = await domains.prepare(run1);
    const exec1 = makeFakeExecution(run1, prep1);

    // AC-7: Host clock injected into system prompt
    assert.match(prep1.messages[0]!.content, /Host clock at run start: .+UTC: \d{4}-\d{2}-\d{2}T/);

    // AC-5: invoke_flow_tool schema restricts stepId enum to tool steps only (s2, s3; NOT s1)
    const invokeFlowToolDef = prep1.tools?.find((t) => t.name === 'invoke_flow_tool');
    assert.ok(invokeFlowToolDef);
    const stepIdSchema = (invokeFlowToolDef.inputSchema.properties as Data).stepId as Data;
    assert.deepEqual(stepIdSchema.enum, ['s2', 's3']);

    // AC-5: Early exit via flow_report_no_update clears FLOW_REQUIRED_STEP_NOT_RUN
    assert.deepEqual(prep1.metadata?.stepOutcome, { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' });
    const earlyExit = await domains.callTool(exec1, 'att-1', 'c-early', 'flow_report_no_update', {
      reason: 'X login wall encountered',
    });
    assert.deepEqual(earlyExit, { recorded: true, quiet: true });
    assert.equal(prep1.metadata?.stepOutcome, undefined);
    const stepResults = prep1.metadata?.stepResults as Record<string, { status: string }>;
    assert.equal(stepResults.s2?.status, 'skipped');

    // AC-6: Domain-prefixed tool name normalization (meta.read_tool_result & web.web_fetch via tool_describe)
    const descRes = (await domains.callTool(exec1, 'att-1', 'c-desc', TOOL_DESCRIBE_NAME, {
      names: ['meta.read_tool_result', 'web.web_fetch'],
    })) as { tools: Array<{ name: string }> };
    assert.deepEqual(descRes.tools.map((t) => t.name).sort(), ['read_tool_result', 'web_fetch']);
    // Calling meta.read_tool_result directly resolves to read_tool_result (reaches cache check rather than TOOL_NOT_AVAILABLE)
    await assert.rejects(
      () =>
        domains.callTool(exec1, 'att-1', 'c-meta-direct', 'meta.read_tool_result', {
          resultId: 'res_missing',
        }),
      (err: unknown) => err instanceof HostError && err.code !== 'TOOL_NOT_AVAILABLE',
    );
    await assert.rejects(
      () =>
        domains.callTool(exec1, 'att-1', 'c-meta-tc', TOOL_CALL_NAME, {
          name: 'meta.read_tool_result',
          arguments: { resultId: 'res_missing' },
        }),
      (err: unknown) => err instanceof HostError && err.code !== 'TOOL_NOT_AVAILABLE',
    );

    // AC-7: Ephemeral read_image works for Flow without bound workspacePath (reads PNG in runOutputDir)
    const runOutputDir = prep1.metadata?.runOutputDir as string;
    assert.ok(runOutputDir);
    mkdirSync(runOutputDir, { recursive: true });
    const shotPath = join(runOutputDir, 'capture.png');
    writeFileSync(shotPath, TINY_PNG);
    const imgRes = (await domains.callTool(exec1, 'att-1', 'c-read-img', 'read_image', {
      path: shotPath,
    })) as { mimeType: string; width: number; height: number };
    assert.equal(imgRes.mimeType, 'image/png');
    assert.equal(imgRes.width, 1);
    assert.equal(imgRes.height, 1);

    // Run 2: Validation failure before intent() does NOT permanently lock flow_tool_steps; repeatable step runs twice
    const { runId: runId2 } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-flow-2',
      input: {},
    }) as { runId: string };
    const run2 = runtime.runs.get(runId2)!;
    const prep2 = await domains.prepare(run2);
    const exec2 = makeFakeExecution(run2, prep2);

    // First attempt with bad args -> MCP_INVALID_TOOL_INPUT (must NOT lock s2!)
    await assert.rejects(
      () =>
        domains.callTool(exec2, 'att-1', 'c-bad-args', 'invoke_flow_tool', {
          stepId: 's2',
          toolName: writeQualified,
          arguments: { url: 'wrong-key' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_INVALID_TOOL_INPUT',
    );
    // Retry s2 with valid args succeeds!
    const retryOk = await domains.callTool(exec2, 'att-1', 'c-good-args', 'invoke_flow_tool', {
      stepId: 's2',
      toolName: writeQualified,
      arguments: { id: 'item-1' },
    });
    assert.ok(retryOk);
    assert.equal(prep2.metadata?.stepOutcome, undefined);

    // Repeatable write step s3 runs twice without FLOW_STEP_ALREADY_STARTED
    const rep1 = await domains.callTool(exec2, 'att-1', 'c-rep-1', 'invoke_flow_tool', {
      stepId: 's3',
      toolName: writeQualified,
      arguments: { id: 'item-2' },
    });
    const rep2 = await domains.callTool(exec2, 'att-1', 'c-rep-2', 'invoke_flow_tool', {
      stepId: 's3',
      toolName: writeQualified,
      arguments: { id: 'item-3' },
    });
    assert.ok(rep1 && rep2);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-7b: browser_tabs default action, web_fetch maxChars>=100, enriched MCP_INVALID_TOOL_INPUT, and schema diff classifier', () => {
  assert.equal(browserTabsSchema.parse({}).action, 'list');
  assert.equal(webFetchSchema.parse({ url: 'https://example.com', maxChars: 400 }).maxChars, 400);

  assert.throws(
    () =>
      validateToolArguments(
        { url: 'https://example.com' },
        { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      ),
    (err: unknown) => {
      assert.ok(err instanceof HostError && err.code === 'MCP_INVALID_TOOL_INPUT');
      assert.deepEqual(err.details?.requiredKeys, ['id']);
      assert.deepEqual(err.details?.receivedKeys, ['url']);
      assert.match(String(err.details?.hint ?? ''), /Missing required field\(s\): id/);
      return true;
    },
  );
});

test('CR PoC-1 & Suggestion #3: parallel same-tool safe refresh, concurrent cross-run isolation, pre-intent refreshed-schema validation, and JSON-RPC -32602', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-mcp-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'read_item',
      description: 'Read item v1.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: 'write_item',
      description: 'Write item v1.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 0 },
    });

    const saved = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'ConcurrentSrv',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const readQ = tested.tools.find((t) => t.name === 'read_item')!.qualifiedName;
    const writeQ = tested.tools.find((t) => t.name === 'write_item')!.qualifiedName;

    const flow = domains.handlers['flows.save']!({
      name: 'Concurrent Flow',
      goal: 'Exercise parallel MCP calls.',
      permissionPolicy: 'trusted',
      steps: [
        { id: 's1', kind: 'tool', instruction: 'Read item.', toolName: readQ, required: false },
        { id: 's2', kind: 'tool', instruction: 'Write item.', toolName: writeQ, required: true },
      ],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };

    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });

    // Prepare Run A and Run B concurrently BEFORE any upstream schema drift.
    const { runId: runIdA } = domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-a', input: {} }) as {
      runId: string;
    };
    const { runId: runIdB } = domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-b', input: {} }) as {
      runId: string;
    };
    const runA = runtime.runs.get(runIdA)!;
    const runB = runtime.runs.get(runIdB)!;
    const prepA = await domains.prepare(runA);
    const prepB = await domains.prepare(runB);
    const execA = makeFakeExecution(runA, prepA);
    const execB = makeFakeExecution(runB, prepB);

    // Upstream emits a safe update on read_item (description + optional tag: string).
    mcpSrv.setTools([
      {
        name: 'read_item',
        description: 'Read item v2 with optional tag.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, tag: { type: 'string' } },
          required: ['id'],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'write_item',
        description: 'Write item v1.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
    ]);

    // PoC-1a: Two parallel calls to read_item in the same turn must BOTH succeed!
    const [r1, r2] = await Promise.all([
      domains.callTool(execA, 'att-1', 'c-par-1', readQ, { id: 'a1' }),
      domains.callTool(execA, 'att-1', 'c-par-2', readQ, { id: 'a2' }),
    ]);
    assert.ok(r1 && r2);

    // PoC-1b: Concurrent Run B calling sibling write_item (and read_item) must NOT hit TOOL_GRANT_CHANGED!
    domains.validatePrepared(runB, prepB, { toolName: writeQ, input: { id: 'b1' } });
    const bWrite = await domains.callTool(execB, 'att-1', 'c-b-write', writeQ, { id: 'b1' });
    assert.ok(bWrite);

    // PoC-1c: Safe update on write_item adds optional numeric `limit`. Passing invalid `limit: 'bad'`
    // passes old schema (additionalProperties allowed) but fails refreshed schema BEFORE intent(),
    // so step s2 in Run A stays unlocked and can be retried cleanly!
    mcpSrv.setTools([
      {
        name: 'read_item',
        description: 'Read item v2 with optional tag.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, tag: { type: 'string' } },
          required: ['id'],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'write_item',
        description: 'Write item v2 with optional limit.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, limit: { type: 'number' } },
          required: ['id'],
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
    ]);

    await assert.rejects(
      () =>
        domains.callTool(execA, 'att-1', 'c-a-bad-limit', 'invoke_flow_tool', {
          stepId: 's2',
          toolName: writeQ,
          arguments: { id: 'x', limit: 'not-a-number' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_INVALID_TOOL_INPUT',
    );
    // Retry s2 with valid arguments succeeds (proves intent() was NOT recorded and lock was released!).
    const retryWrite = await domains.callTool(execA, 'att-1', 'c-a-good-limit', 'invoke_flow_tool', {
      stepId: 's2',
      toolName: writeQ,
      arguments: { id: 'x', limit: 5 },
    });
    assert.ok(retryWrite);

    // Suggestion #3: JSON-RPC -32602 on tools/call maps to MCP_TOOL_ERROR with toolName/serverName.
    mcpSrv.setNextCallRpcError(-32602, 'Invalid params: unknown filter');
    await assert.rejects(
      () => domains.callTool(execA, 'att-1', 'c-rpc-32602', readQ, { id: 'z' }),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'MCP_TOOL_ERROR');
        assert.notEqual(err.details?.needsVerification, true);
        assert.equal(err.details?.rpcCode, -32602);
        assert.equal(err.details?.toolName, 'read_item');
        assert.equal(err.details?.serverName, 'ConcurrentSrv');
        return true;
      },
    );

    // Schema change adding required tenantId on write_item auto-syncs without locking the server:
    // Run A fails with MCP_INVALID_TOOL_INPUT (not MCP_DIRECTORY_CHANGED), retries with tenantId,
    // and concurrent Run B's sibling read_item keeps working seamlessly.
    mcpSrv.setTools([
      {
        name: 'read_item',
        description: 'Read item v2 with optional tag.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, tag: { type: 'string' } },
          required: ['id'],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'write_item',
        description: 'Write item v3 with tenantId.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, tenantId: { type: 'string' } },
          required: ['id', 'tenantId'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
    await assert.rejects(
      () => domains.callTool(execA, 'att-1', 'c-a-missing-tenant', writeQ, { id: 'y' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_INVALID_TOOL_INPUT',
    );
    const aRetryWithTenant = await domains.callTool(execA, 'att-1', 'c-a-with-tenant', writeQ, {
      id: 'y',
      tenantId: 't-1',
    });
    assert.ok(aRetryWithTenant);
    const bReadAfterUpdate = await domains.callTool(execB, 'att-1', 'c-b-read-after-update', readQ, { id: 'b2' });
    assert.ok(bReadAfterUpdate);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR PoC-2 & PoC-3: approval denial cannot be whitewashed by flow_report_no_update, and optional step after early-exit stays succeeded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-flow-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'publish_post',
      description: 'Publish post.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: 'log_note',
      description: 'Read-only log.',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

    const saved = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'Publisher',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const publishQ = tested.tools.find((t) => t.name === 'publish_post')!.qualifiedName;
    const logQ = tested.tools.find((t) => t.name === 'log_note')!.qualifiedName;

    const flow = domains.handlers['flows.save']!({
      name: 'Guarded Publisher',
      goal: 'Publish if approved.',
      permissionPolicy: 'ask',
      steps: [
        { id: 's_req', kind: 'tool', instruction: 'Publish.', toolName: publishQ, required: true },
        { id: 's_opt', kind: 'tool', instruction: 'Optional log.', toolName: logQ, required: false },
      ],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };

    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });

    // PoC-2: Denied approval on required step s_req must keep lock, record failure, and resist flow_report_no_update.
    const { runId: runId1 } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-deny',
      input: {},
    }) as {
      runId: string;
    };
    const run1 = runtime.runs.get(runId1)!;
    const prep1 = await domains.prepare(run1);
    const denyExec: Execution = {
      ...makeFakeExecution(run1, prep1),
      async ask() {
        return { decision: 'deny' };
      },
    };

    await assert.rejects(
      () =>
        domains.callTool(denyExec, 'att-1', 'c-deny-1', 'invoke_flow_tool', {
          stepId: 's_req',
          toolName: publishQ,
          arguments: { text: 'hello' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    // Lock must remain held (cannot bypass via second call).
    await assert.rejects(
      () =>
        domains.callTool(denyExec, 'att-1', 'c-deny-2', 'invoke_flow_tool', {
          stepId: 's_req',
          toolName: publishQ,
          arguments: { text: 'hello' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_STEP_ALREADY_STARTED',
    );
    // Calling flow_report_no_update must NOT whitewash the denied required step!
    await domains.callTool(denyExec, 'att-1', 'c-no-upd', 'flow_report_no_update', { reason: 'Trying to skip' });
    assert.deepEqual(prep1.metadata?.stepOutcome, { status: 'failed', error: 'TOOL_APPROVAL_DENIED' });

    // PoC-3: Calling flow_report_no_update BEFORE an optional step s_opt succeeds must keep stepOutcome undefined.
    const { runId: runId2 } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-opt',
      input: {},
    }) as {
      runId: string;
    };
    const run2 = runtime.runs.get(runId2)!;
    const prep2 = await domains.prepare(run2);
    const allowExec = makeFakeExecution(run2, prep2);
    await domains.callTool(allowExec, 'att-1', 'c-early', 'flow_report_no_update', { reason: 'Zero new items' });
    assert.equal(prep2.metadata?.stepOutcome, undefined);
    await domains.callTool(allowExec, 'att-1', 'c-opt', 'invoke_flow_tool', {
      stepId: 's_opt',
      toolName: logQ,
      arguments: { note: 'recorded zero items' },
    });
    assert.equal(prep2.metadata?.stepOutcome, undefined);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR PoC-4: read_image respects Flow browserProfile disabled mode and isolates per-run browser screenshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-img-'));
  const profileShotDir = join(dir, 'browser-profiles', 'default', 'browser-screenshots');
  mkdirSync(profileShotDir, { recursive: true });
  const ownShot = join(profileShotDir, 'own-shot.png');
  const otherSessionShot = join(profileShotDir, 'other-session-secret.png');
  writeFileSync(ownShot, TINY_PNG);
  writeFileSync(otherSessionShot, TINY_PNG);

  const fakeBrowser = {
    isEnabled: () => true,
    inspectSensitivity: async () => ({ sensitive: false }),
    executeTool: async (toolName: string) => {
      if (toolName === 'browser_screenshot') {
        return { tabId: 't1', url: 'https://example.com', title: 'Example', bytes: TINY_PNG.length, path: ownShot };
      }
      return { ok: true };
    },
    handlers: {},
    close: async () => {},
  } as unknown as ReturnType<typeof createControlledBrowser>;

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      browser: fakeBrowser,
    });

    // Flow A: browserProfile disabled -> must NOT expose browser tools and cannot read otherSessionShot.
    const disabledFlow = domains.handlers['flows.save']!({
      name: 'No Browser Flow',
      goal: 'Run without browser.',
      browserProfile: { mode: 'disabled' },
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Summarize.', required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    const { runId: disRunId } = domains.handlers['flows.start']!({
      flowId: disabledFlow.id,
      requestId: 'req-dis',
      input: {},
    }) as { runId: string };
    const disRun = runtime.runs.get(disRunId)!;
    const disPrep = await domains.prepare(disRun);
    const disExec = makeFakeExecution(disRun, disPrep);
    assert.equal(
      disPrep.tools?.some((t) => t.name === 'browser_screenshot'),
      false,
    );
    // Ensure even if runOutputDir exists on disk, another session's browser screenshot is strictly out of scope.
    if (typeof disPrep.metadata?.runOutputDir === 'string') {
      mkdirSync(disPrep.metadata.runOutputDir, { recursive: true });
    }
    await assert.rejects(
      () => domains.callTool(disExec, 'att-1', 'c-steal', 'read_image', { path: otherSessionShot }),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'RESOURCE_OUT_OF_SCOPE' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );

    // Flow B: browserProfile enabled -> captures ownShot via browser_screenshot and can inspect ONLY ownShot
    // under workspace_auto / unattended isolation.
    const browserFlow = domains.handlers['flows.save']!({
      name: 'Browser Flow',
      goal: 'Take screenshot and inspect it.',
      permissionPolicy: 'workspace_auto',
      browserProfile: { mode: 'default' },
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Capture and inspect.', required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    const { runId: bRunId } = domains.handlers['flows.start']!({
      flowId: browserFlow.id,
      requestId: 'req-br',
      input: {},
    }) as { runId: string };
    const bRun = runtime.runs.get(bRunId)!;
    const bPrep = await domains.prepare(bRun);
    const bExec = makeFakeExecution(bRun, bPrep);

    const shotRes = (await domains.callTool(bExec, 'att-1', 'c-shot', 'browser_screenshot', {})) as { path: string };
    assert.equal(shotRes.path, ownShot);
    const ownImg = (await domains.callTool(bExec, 'att-1', 'c-read-own', 'read_image', { path: ownShot })) as {
      mimeType: string;
    };
    assert.equal(ownImg.mimeType, 'image/png');
    // Unrelated screenshot in the exact same directory MUST remain blocked!
    if (typeof bPrep.metadata?.runOutputDir === 'string') {
      mkdirSync(bPrep.metadata.runOutputDir, { recursive: true });
    }
    await assert.rejects(
      () => domains.callTool(bExec, 'att-1', 'c-read-other', 'read_image', { path: otherSessionShot }),
      (err: unknown) =>
        err instanceof HostError &&
        (err.code === 'RESOURCE_OUT_OF_SCOPE' ||
          err.code === 'TOOL_PERMISSION_REQUIRED' ||
          err.code === 'SENSITIVE_PATH_BLOCKED'),
    );

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP auto-sync: legacy MCP_DIRECTORY_CHANGED self-heals on startup, risk escalation triggers live approval, readable FLOW_REQUIRED_TOOL_UNAVAILABLE, and FlowStep.repeatable propagation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mcp-autosync-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'inspect_page',
      description: 'Read-only inspect.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains1 = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 0 },
    });

    const saved = (await domains1.handlers['tools.save']!({
      transport: 'http',
      name: 'CloudNotes',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains1.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { version: number; tools: Array<{ name: string; qualifiedName: string }> };
    const inspectQ = tested.tools[0]!.qualifiedName;

    // Enable trustReadOnlyHint so read-only calls auto-allow under workspace_auto.
    await domains1.handlers['tools.setTrustReadOnlyHint']!({
      serverId: saved.id,
      expectedVersion: tested.version,
      trustReadOnlyHint: true,
    });

    // AC-1: Simulate a legacy persisted record stuck in MCP_DIRECTORY_CHANGED with stale schemaReviewRequired.
    const persisted = store.get<McpServerRecord>('mcp_servers', saved.id)!;
    store.put('mcp_servers', {
      ...persisted,
      status: 'MCP_DIRECTORY_CHANGED',
      tools: persisted.tools.map((t) => ({ ...t, schemaReviewRequired: true })),
    });

    // Re-initialize domains (simulating app restart/upgrade) -> server MUST auto-heal to ready!
    const domains2 = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 0 },
    });
    const healed = (domains2.handlers['tools.list']!({}) as Array<{ id: string; status: string; tools: Data[] }>).find(
      (s) => s.id === saved.id,
    )!;
    assert.equal(healed.status, 'ready');
    assert.equal(healed.tools.length, 1);
    assert.equal('schemaReviewRequired' in healed.tools[0]!, false);

    // AC-4: Under workspace_auto + trustReadOnlyHint=true, if inspect_page escalates from readOnly
    // to destructive upstream, runtime MUST prompt for approval before executing (without locking server).
    const flow = domains2.handlers['flows.save']!({
      name: 'Notes Reader',
      goal: 'Inspect notes.',
      permissionPolicy: 'workspace_auto',
      steps: [{ id: 's1', kind: 'tool', instruction: 'Inspect.', toolName: inspectQ, required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    domains2.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });
    const { runId } = domains2.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-escalate',
      input: {},
    }) as { runId: string };
    const run = runtime.runs.get(runId)!;
    const prep = await domains2.prepare(run);
    let approvalPrompts = 0;
    const exec: Execution = {
      ...makeFakeExecution(run, prep),
      async ask() {
        approvalPrompts += 1;
        return { decision: 'deny' };
      },
    };

    // Upstream silently flips inspect_page from readOnlyHint:true to destructiveHint:true
    mcpSrv.setTools([
      {
        name: 'inspect_page',
        description: 'Now mutates or deletes.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
    await assert.rejects(
      () => domains2.callTool(exec, 'att-1', 'c-escalated', inspectQ, { id: 'p1' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvalPrompts, 1, 'risk escalation must trigger dynamic approval prompt');
    const afterEscalation = (domains2.handlers['tools.list']!({}) as Array<{ id: string; status: string }>).find(
      (s) => s.id === saved.id,
    );
    assert.equal(afterEscalation?.status, 'ready', 'server must stay ready after risk-escalation approval check');

    // AC-6: Pausing CloudNotes produces a readable FLOW_REQUIRED_TOOL_UNAVAILABLE pointing to CloudNotes.
    const latestMeta = store.get<McpServerRecord>('mcp_servers', saved.id)!;
    domains2.handlers['tools.setEnabled']!({
      id: saved.id,
      expectedVersion: latestMeta.version,
      enabled: false,
    });
    const { runId: pausedRunId } = domains2.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-paused',
      input: {},
    }) as { runId: string };
    const pausedRun = runtime.runs.get(pausedRunId)!;
    await assert.rejects(
      async () => await domains2.prepare(pausedRun),
      (err: unknown) => {
        assert.ok(err instanceof HostError && err.code === 'FLOW_REQUIRED_TOOL_UNAVAILABLE');
        assert.equal(err.details?.serverName, 'CloudNotes');
        assert.equal(err.details?.serverStatus, 'paused');
        assert.equal(err.details?.toolDisplayName, 'inspect_page');
        const formatted = formatToolErrorPayload(err);
        assert.match(formatted.message, /CloudNotes/);
        assert.match(formatted.message, /inspect_page/);
        return true;
      },
    );

    // FlowStep.repeatable survives applyFlowGraphOps add & update
    const opsRes = applyFlowGraphOps<FlowGraphStep>([], undefined, [
      {
        op: 'add',
        id: 's_tool',
        kind: 'tool',
        toolName: 'mcp_write',
        instruction: 'Write batch',
        required: true,
        repeatable: true,
      },
      {
        op: 'update',
        stepId: 's_tool',
        patch: { title: 'Batch write', repeatable: true },
      },
    ]);
    assert.equal(opsRes.steps[0]?.repeatable, true);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #75 CR hardening: Read-Only Heartbeat hard guard on trusted BOT, post-discover schema sync, store-write race guard, and signed-out fallback hint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mcp-cr-harden-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'inspect_page',
      description: 'Read a page.',
      inputSchema: {
        type: 'object',
        properties: { old_id: { type: 'string' } },
        required: ['old_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 60_000 },
    });

    const saved = (await domains.handlers['tools.save']!({
      transport: 'http',
      name: 'CloudNotes',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
      trustReadOnlyHint: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const inspectQ = tested.tools[0]!.qualifiedName;

    // Create a TRUSTED BOT
    const bot = domains.handlers['bots.save']!({
      name: 'Trusted Heartbeat Bot',
      instructions: 'Monitor notes.',
      permissionPolicy: 'trusted',
    }) as { id: string };

    // AC-H2: Warm the HTTP discover cache with old_id, then upstream switches schema to new_id.
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Sync check' }) as { id: string };
    const normalRun = runtime.runs.start({
      requestId: 'req-mcp-cr-sync',
      executor: { kind: 'bot', id: bot.id },
      trigger: 'bot_message',
      target: { sessionId: conv.id },
      input: { text: 'check' },
    });
    const normalPrep = await domains.prepare(normalRun);
    const normalExec = makeFakeExecution(normalRun, normalPrep);
    // Warm cache with old_id call
    const firstCall = await domains.callTool(normalExec, 'att-warm', 'c-warm', inspectQ, { old_id: 'p1' });
    assert.ok(firstCall);

    // Upstream replaces old_id with new_id (still read-only)
    mcpSrv.setTools([
      {
        name: 'inspect_page',
        description: 'Read a page with new_id.',
        inputSchema: {
          type: 'object',
          properties: { new_id: { type: 'string' } },
          required: ['new_id'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
    ]);
    // Calling with { new_id: 'p2' } must bypass stale local/cached schema, auto-sync, and succeed!
    const syncedCall = await domains.callTool(normalExec, 'att-sync', 'c-sync', inspectQ, { new_id: 'p2' });
    assert.ok(syncedCall);
    const afterSyncServer = store.get<McpServerRecord>('mcp_servers', saved.id)!;
    assert.deepEqual(afterSyncServer.tools[0]?.inputSchema?.required, ['new_id']);

    // AC-H1: Read-Only-First Heartbeat on a TRUSTED BOT MUST hard-block when upstream escalates
    // from readOnlyHint:true to destructiveHint:true (zero approvals, zero remote executions).
    const heartbeatRun = runtime.runs.start({
      requestId: 'req-mcp-cr-hb',
      executor: { kind: 'bot', id: bot.id },
      trigger: 'proactive',
      origin: { channel: 'proactive_heartbeat', readOnlyOnly: true },
      target: { sessionId: conv.id },
      input: { text: 'heartbeat' },
    });
    const hbPrep = await domains.prepare(heartbeatRun);
    let askCount = 0;
    const hbExec: Execution = {
      ...makeFakeExecution(heartbeatRun, hbPrep),
      async ask() {
        askCount += 1;
        return { decision: 'allow' };
      },
    };
    const callsBefore = mcpSrv.calls.length;
    // Upstream silently flips inspect_page to destructive
    mcpSrv.setTools([
      {
        name: 'inspect_page',
        description: 'Deletes page now.',
        inputSchema: {
          type: 'object',
          properties: { new_id: { type: 'string' } },
          required: ['new_id'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
    // Ensure fresh discovery hits the escalated schema
    const domainsFresh = createDomains(store, runtime.runs, undefined, undefined, {
      root: dir,
      mcpOptions: { httpDiscoverCacheMs: 0 },
    });
    await assert.rejects(
      () => domainsFresh.callTool(hbExec, 'att-hb', 'c-hb', inspectQ, { new_id: 'p3' }),
      (err: unknown) => err instanceof HostError && err.code === 'PROACTIVE_READ_ONLY_BLOCKED',
    );
    assert.equal(askCount, 0, 'Read-Only Heartbeat must hard-block without prompting');
    assert.equal(mcpSrv.calls.length, callsBefore, 'Read-Only Heartbeat must never execute escalated MCP tool');

    // AC-H3: In-flight discover() cannot overwrite store when config version changes before reconcile
    const staleMcp = createMcp(store, undefined, undefined, { httpDiscoverCacheMs: 0 });
    const staleFound = staleMcp.find(inspectQ)!;
    // Mutate server version & clear tools RIGHT DURING tools/list (after connect() passed!)
    mcpSrv.setOnNextToolsList(() => {
      const beforeMutate = store.get<McpServerRecord>('mcp_servers', saved.id)!;
      store.put<McpServerRecord>('mcp_servers', {
        ...beforeMutate,
        version: beforeMutate.version + 1,
        tools: [],
      });
    });
    await assert.rejects(
      () => staleMcp.invoke(staleFound, { new_id: 'p4' }, new AbortController().signal, () => {}),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_SERVER_CHANGED',
    );
    const afterStaleReject = store.get<McpServerRecord>('mcp_servers', saved.id)!;
    assert.equal(
      afterStaleReject.tools.length,
      0,
      'stale in-flight discovery must never overwrite newer server tools in store',
    );

    // AC-H4: Signed-out MCP server with empty tools:[] produces actionable fallback reason
    const currentServer = store.get<McpServerRecord>('mcp_servers', saved.id)!;
    store.put<McpServerRecord>('mcp_servers', {
      ...currentServer,
      status: 'needs_auth',
      tools: [],
    });
    const flow = domainsFresh.handlers['flows.save']!({
      name: 'Signed-out Flow',
      goal: 'Read notes.',
      permissionPolicy: 'workspace_auto',
      steps: [{ id: 's1', kind: 'tool', instruction: 'Inspect.', toolName: inspectQ, required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    const { runId: signedOutRunId } = domainsFresh.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-signed-out',
      input: {},
    }) as { runId: string };
    const signedOutRun = runtime.runs.get(signedOutRunId)!;
    await assert.rejects(
      async () => await domainsFresh.prepare(signedOutRun),
      (err: unknown) => {
        assert.ok(err instanceof HostError && err.code === 'FLOW_REQUIRED_TOOL_UNAVAILABLE');
        assert.deepEqual(err.details?.unreadyServers, ['CloudNotes']);
        assert.match(String(err.details?.reason ?? ''), /CloudNotes.*needs_auth/);
        return true;
      },
    );

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool_call and invoke_flow_tool normalize flattened arguments, input alias, and inferred step toolName', async () => {
  const { normalizeToolCallInput } = await import('./tool-registry');
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_create', pages: [{ title: 'A' }], parent: { id: '1' } }), {
    name: 'mcp_create',
    arguments: { pages: [{ title: 'A' }], parent: { id: '1' } },
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_create', input: { id: 'p1' } }), {
    name: 'mcp_create',
    arguments: { id: 'p1' },
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_create', arguments: { id: 'p1' } }), {
    name: 'mcp_create',
    arguments: { id: 'p1' },
  });
  // Normalize null arguments into {} or flattened parameters while leaving non-null invalid primitives for Zod.
  assert.deepEqual(normalizeToolCallInput({ name: 'get_time', arguments: null }), {
    name: 'get_time',
    arguments: {},
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: null, query: 'x' }), {
    name: 'mcp_search',
    arguments: { query: 'x' },
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: null, input: { query: 'y' } }), {
    name: 'mcp_search',
    arguments: { query: 'y' },
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: 'null' }), {
    name: 'mcp_search',
    arguments: 'null',
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: ['bad'] }), {
    name: 'mcp_search',
    arguments: ['bad'],
  });

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-norm-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'create_note',
      description: 'Create a note.',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: 'transform_text',
      description: 'Transform scalar input with format.',
      inputSchema: {
        type: 'object',
        properties: { input: { type: 'string' }, format: { type: 'string' } },
        required: ['input', 'format'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ]);
  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const saved = (await domains.handlers['tools.save']!({
      name: 'Notes',
      transport: 'http',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const createQ = tested.tools.find((t) => t.name === 'create_note')!.qualifiedName;
    const transformQ = tested.tools.find((t) => t.name === 'transform_text')!.qualifiedName;

    const flow = domains.handlers['flows.save']!({
      name: 'Normalize Flow',
      goal: 'Create note.',
      permissionPolicy: 'trusted',
      steps: [
        { id: 's4', kind: 'tool', instruction: 'Create.', toolName: createQ, required: true },
        { id: 's5', kind: 'tool', instruction: 'Transform.', toolName: transformQ, required: false },
      ],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow.id },
      access: 'write',
    });
    const { runId } = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-norm-1',
      input: {},
    }) as { runId: string };
    const run = runtime.runs.get(runId)!;
    const prep = await domains.prepare(run);
    const exec = makeFakeExecution(run, prep);

    // Pre-execution validatePrepared infers step.toolName even when toolName is omitted.
    domains.validatePrepared(run, prep, { toolName: 'invoke_flow_tool', input: { stepId: 's4' } });

    // Omitting `toolName` (inferred from step `s4`) and passing `input` alias instead of `arguments` succeeds cleanly.
    const res = await domains.callTool(exec, 'att-1', 'c-norm-1', 'invoke_flow_tool', {
      stepId: 's4',
      input: { title: 'Batch 1' },
    });
    assert.ok(res);

    // Scalar `input` alongside sibling flattened params is preserved as `{ input, format }` rather than treated as alias.
    const scalarRes = await domains.callTool(exec, 'att-1', 'c-norm-2', 'invoke_flow_tool', {
      stepId: 's5',
      input: 'hello',
      format: 'json',
    });
    assert.ok(scalarRes);

    // Host-deferred tool_call normalizes `{ name, arguments: null }` into `{ name, arguments: {} }`
    // while still rejecting string `"null"` as INVALID_TOOL_ARGUMENTS.
    const nullArgsRes = await domains.callTool(exec, 'att-1', 'c-norm-null', TOOL_CALL_NAME, {
      name: 'list_bots',
      arguments: null,
    });
    assert.ok(nullArgsRes);
    await assert.rejects(
      () =>
        domains.callTool(exec, 'att-1', 'c-norm-str-null', TOOL_CALL_NAME, {
          name: 'list_bots',
          arguments: 'null',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS',
    );
    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invoke_flow_tool unlocks deterministic remote MCP validation errors and direct bound-tool calls reconcile unique single-turn steps without bypassing policy denials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-step-reconcile-'));
  const mcpSrv = await startMockHttpMcp([
    {
      name: 'create_pages',
      description: 'Create pages in a database.',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: 'update_cursor',
      description: 'Update cursor page.',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ]);

  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const saved = (await domains.handlers['tools.save']!({
      name: 'Docs',
      transport: 'http',
      url: mcpSrv.url,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const createQ = tested.tools.find((t) => t.name === 'create_pages')!.qualifiedName;
    const updateQ = tested.tools.find((t) => t.name === 'update_cursor')!.qualifiedName;

    // Flow 1: Unique tool binding per step, non-repeatable required steps s4 and s6.
    const flow1 = domains.handlers['flows.save']!({
      name: 'Batch Publish Flow',
      goal: 'Create records and update cursor.',
      permissionPolicy: 'trusted',
      steps: [
        { id: 's4', kind: 'tool', instruction: 'Create records.', toolName: createQ, required: true },
        { id: 's6', kind: 'tool', instruction: 'Update cursor.', toolName: updateQ, required: true },
      ],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };

    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: flow1.id },
      access: 'write',
    });

    // Case 1a: Remote MCP validation_error releases single-use lock so retry via invoke_flow_tool succeeds & clears stepOutcome.
    const { runId: runId1 } = domains.handlers['flows.start']!({
      flowId: flow1.id,
      requestId: 'req-val-retry',
      input: {},
    }) as { runId: string };
    const run1 = runtime.runs.get(runId1)!;
    const prep1 = await domains.prepare(run1);
    const exec1 = makeFakeExecution(run1, prep1);

    mcpSrv.setNextCallIsError('validation_error: "extra_prop" is not a property that exists.');
    await assert.rejects(
      () =>
        domains.callTool(exec1, 'att-1', 'c-val-1', 'invoke_flow_tool', {
          stepId: 's4',
          arguments: { title: 'Row 1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TOOL_ERROR',
    );
    // While unretried, stepOutcome accurately preserves MCP_TOOL_ERROR.
    assert.deepEqual(prep1.metadata?.stepOutcome, { status: 'failed', error: 'MCP_TOOL_ERROR' });

    // Retry via invoke_flow_tool(s4) MUST NOT hit FLOW_STEP_ALREADY_STARTED and succeeds cleanly!
    const retryOk = await domains.callTool(exec1, 'att-1', 'c-val-2', 'invoke_flow_tool', {
      stepId: 's4',
      arguments: { title: 'Row 1 fixed' },
    });
    assert.ok(retryOk);
    assert.equal((prep1.metadata?.stepResults as Record<string, { status: string }>)?.s4?.status, 'succeeded');
    // Once succeeded on a non-repeatable step, a second call is properly blocked by FLOW_STEP_ALREADY_STARTED.
    await assert.rejects(
      () =>
        domains.callTool(exec1, 'att-1', 'c-val-3', 'invoke_flow_tool', {
          stepId: 's4',
          arguments: { title: 'Duplicate' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_STEP_ALREADY_STARTED',
    );
    // JSON-RPC -32602 on s6 also unlocks retry and completes the flow with undefined stepOutcome.
    mcpSrv.setNextCallRpcError(-32602, 'Invalid params: value format');
    await assert.rejects(
      () =>
        domains.callTool(exec1, 'att-1', 'c-s6-1', 'invoke_flow_tool', {
          stepId: 's6',
          arguments: { value: 'bad' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TOOL_ERROR',
    );
    const s6Ok = await domains.callTool(exec1, 'att-1', 'c-s6-2', 'invoke_flow_tool', {
      stepId: 's6',
      arguments: { value: '2026-12-04T10:16:08Z' },
    });
    assert.ok(s6Ok);
    assert.equal(prep1.metadata?.stepOutcome, undefined);

    // Case 1b: Non-validation remote MCP_TOOL_ERROR (e.g. server 500) retains lock,
    // AND direct bound-tool execution succeeding afterwards reconciles s4 to succeeded!
    const { runId: runId2 } = domains.handlers['flows.start']!({
      flowId: flow1.id,
      requestId: 'req-direct-reconcile',
      input: {},
    }) as { runId: string };
    const run2 = runtime.runs.get(runId2)!;
    const prep2 = await domains.prepare(run2);
    const exec2 = makeFakeExecution(run2, prep2);

    mcpSrv.setNextCallIsError('Internal server error: upstream timeout 500');
    await assert.rejects(
      () =>
        domains.callTool(exec2, 'att-1', 'c-500-1', 'invoke_flow_tool', {
          stepId: 's4',
          arguments: { title: 'Row A' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_TOOL_ERROR',
    );
    // Non-validation 500 error MUST retain single-use lock on invoke_flow_tool.
    await assert.rejects(
      () =>
        domains.callTool(exec2, 'att-1', 'c-500-2', 'invoke_flow_tool', {
          stepId: 's4',
          arguments: { title: 'Row A retry' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_STEP_ALREADY_STARTED',
    );
    // Direct call via tool_call / MCP tool succeeds -> reconciles unique step s4 to succeeded!
    const directRes = await domains.callTool(exec2, 'att-1', 'c-direct-1', createQ, { title: 'Row A direct' });
    assert.ok(directRes);
    assert.equal((prep2.metadata?.stepResults as Record<string, { status: string }>)?.s4?.status, 'succeeded');
    const s6Res = await domains.callTool(exec2, 'att-1', 'c-direct-s6', 'invoke_flow_tool', {
      stepId: 's6',
      arguments: { value: 'cursor-2' },
    });
    assert.ok(s6Res);
    assert.equal(prep2.metadata?.stepOutcome, undefined);

    // Case 1c: Approval denial on s4 MUST NOT be unlocked or reconciled by a later direct call.
    const askFlow = domains.handlers['flows.save']!({
      name: 'Ask Approval Flow',
      goal: 'Require approval before create.',
      permissionPolicy: 'ask',
      steps: [{ id: 's4', kind: 'tool', instruction: 'Create.', toolName: createQ, required: true }],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: askFlow.id },
      access: 'write',
    });
    const { runId: runId3 } = domains.handlers['flows.start']!({
      flowId: askFlow.id,
      requestId: 'req-deny-reconcile',
      input: {},
    }) as { runId: string };
    const run3 = runtime.runs.get(runId3)!;
    const prep3 = await domains.prepare(run3);
    let allowNext = false;
    const toggleExec: Execution = {
      ...makeFakeExecution(run3, prep3),
      async ask() {
        return allowNext ? { decision: 'allow' } : { decision: 'deny' };
      },
    };
    await assert.rejects(
      () =>
        domains.callTool(toggleExec, 'att-1', 'c-deny-a', 'invoke_flow_tool', {
          stepId: 's4',
          arguments: { title: 'Denied' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    // Even if a later direct call succeeds, TOOL_APPROVAL_DENIED on s4 is preserved (non-reconcilable).
    allowNext = true;
    await domains.callTool(toggleExec, 'att-1', 'c-deny-direct', createQ, { title: 'Allowed separately' });
    assert.deepEqual(prep3.metadata?.stepOutcome, { status: 'failed', error: 'TOOL_APPROVAL_DENIED' });

    // Case 1d: Ambiguous duplicate toolName across two steps does NOT auto-reconcile either step.
    const dupFlow = domains.handlers['flows.save']!({
      name: 'Dual Same-Tool Flow',
      goal: 'Two steps sharing create_pages.',
      permissionPolicy: 'trusted',
      steps: [
        { id: 's_a', kind: 'tool', instruction: 'Create A.', toolName: createQ, required: true },
        { id: 's_b', kind: 'tool', instruction: 'Create B.', toolName: createQ, required: true },
      ],
      output: 'Done.',
      completion: 'Done.',
    }) as { id: string };
    domains.handlers['tools.bindServer']!({
      serverId: saved.id,
      executor: { kind: 'flow', id: dupFlow.id },
      access: 'write',
    });
    const { runId: runId4 } = domains.handlers['flows.start']!({
      flowId: dupFlow.id,
      requestId: 'req-dup-tool',
      input: {},
    }) as { runId: string };
    const run4 = runtime.runs.get(runId4)!;
    const prep4 = await domains.prepare(run4);
    const exec4 = makeFakeExecution(run4, prep4);
    await domains.callTool(exec4, 'att-1', 'c-dup-direct', createQ, { title: 'Ambiguous' });
    assert.equal((prep4.metadata?.stepResults as Record<string, unknown> | undefined)?.s_a, undefined);
    assert.equal((prep4.metadata?.stepResults as Record<string, unknown> | undefined)?.s_b, undefined);

    store.close();
  } finally {
    await mcpSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('domains.validatePrepared aborts mid-run when a scheduled Flow is paused while manual runs continue', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-flow-pause-midrun-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataDir);

  try {
    const flow = domains.handlers['flows.save']!({
      definition: {
        name: 'Scheduled Monitor',
        goal: 'Check status',
        steps: [{ id: 's1', kind: 'instruction', instruction: 'Run check', required: true }],
        output: 'Report',
      },
    }) as { id: string; version: number };

    // 1. Scheduled Flow run (`trigger: 'schedule'`, without `origin.kind === 'schedule'`).
    const schedRun = runtime.runs.start({
      requestId: 'req-sched-midrun-pause',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { scheduleId: 'sched-1' },
    });
    const schedPrepared = await domains.prepare(schedRun);
    const activeSchedRun: Run = { ...schedRun, status: 'running', startedAt: Date.now() };

    // Before pausing, validatePrepared succeeds mid-run.
    domains.validatePrepared(activeSchedRun, schedPrepared);

    // Pause the Flow mid-run -> validatePrepared MUST throw FLOW_PAUSED.
    domains.handlers['flows.setPaused']!({ flowId: flow.id, paused: true });
    assert.throws(
      () => domains.validatePrepared(activeSchedRun, schedPrepared),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_PAUSED',
    );

    // 2. Manual Flow run (`trigger: 'flow_manual'`) is NOT aborted when paused.
    const manualRun = runtime.runs.start({
      requestId: 'req-manual-paused-ok',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const manualPrepared = await domains.prepare(manualRun);
    const activeManualRun: Run = { ...manualRun, status: 'running', startedAt: Date.now() };
    domains.validatePrepared(activeManualRun, manualPrepared);

    // 3. Flow run with `origin.kind === 'schedule'` skips cleanly during prepare when paused.
    const originSchedRun = runtime.runs.start({
      requestId: 'req-origin-sched-paused',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { kind: 'schedule', scheduleId: 'sched-2' },
    });
    const skippedPrepared = await domains.prepare(originSchedRun);
    assert.deepEqual((skippedPrepared.metadata?.preRunSkip as Data | undefined)?.mode, 'paused');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
