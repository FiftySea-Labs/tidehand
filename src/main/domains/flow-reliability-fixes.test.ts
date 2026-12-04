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
import { validateToolArguments } from './mcp-schema';
import { classifyMcpToolSchemaChange } from './mcp-schema-diff';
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

    // HTTP 400 -> MCP_TOOL_ERROR; HTTP 429 -> MCP_RATE_LIMITED; HTTP 502 -> MCP_RESULT_UNKNOWN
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
        err instanceof HostError && err.code === 'MCP_RESULT_UNKNOWN' && err.details?.needsVerification === true,
    );

    // 3. Breaking schema change on create_page isolates ONLY create_page; server stays ready & fetch_doc still works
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
      () => domains.callTool(exec, 'att-1', 'c-break', createQualified, { title: 'Oops' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_DIRECTORY_CHANGED',
    );
    const afterBreak = (domains.handlers['tools.list']!({}) as Array<{ id: string; status: string }>).find(
      (s) => s.id === saved.id,
    );
    assert.equal(afterBreak?.status, 'ready');
    // Sibling fetch_doc still executes cleanly!
    const fetchAfterBreak = await domains.callTool(exec, 'att-1', 'c-fetch-3', fetchQualified, { id: 'doc-3' });
    assert.ok(fetchAfterBreak);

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

  const base = {
    name: 't',
    qualifiedName: 'mcp_t',
    schemaDigest: 'd1',
    description: 'v1',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(classifyMcpToolSchemaChange(base, { ...base }).kind, 'unchanged');
  assert.equal(
    classifyMcpToolSchemaChange(base, {
      ...base,
      schemaDigest: 'd2',
      description: 'v2 improved docs',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, limit: { type: 'number' } },
        required: ['id'],
      },
    }).kind,
    'safe',
  );
  assert.equal(
    classifyMcpToolSchemaChange(base, {
      ...base,
      schemaDigest: 'd3',
      annotations: { readOnlyHint: false, destructiveHint: false },
    }).kind,
    'breaking',
  );
  assert.equal(
    classifyMcpToolSchemaChange(base, {
      ...base,
      schemaDigest: 'd4',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, extra: { type: 'string' } },
        required: ['id', 'extra'],
      },
    }).kind,
    'breaking',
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

    // Breaking change on write_item isolates write_item without breaking Run B's sibling read_item.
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
        description: 'Write item v3 breaking.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, tenantId: { type: 'string' } },
          required: ['id', 'tenantId'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
    await assert.rejects(
      () => domains.callTool(execA, 'att-1', 'c-a-break', writeQ, { id: 'y' }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_DIRECTORY_CHANGED',
    );
    const bReadAfterBreak = await domains.callTool(execB, 'att-1', 'c-b-read-after-break', readQ, { id: 'b2' });
    assert.ok(bReadAfterBreak);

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

    // Flow B: browserProfile enabled -> captures ownShot via browser_screenshot and can inspect ONLY ownShot.
    const browserFlow = domains.handlers['flows.save']!({
      name: 'Browser Flow',
      goal: 'Take screenshot and inspect it.',
      permissionPolicy: 'trusted',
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
        err instanceof HostError && (err.code === 'RESOURCE_OUT_OF_SCOPE' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR PoC-5 & Suggestion #5: recursive conservative MCP schema diffing and FlowStep.repeatable propagation', () => {
  const mk = (digest: string, inputSchema: Data) => ({
    name: 'query',
    qualifiedName: 'mcp_query',
    schemaDigest: digest,
    description: 'Query.',
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
  });

  // anyOf/oneOf/allOf/$ref/not structural change -> breaking
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', { anyOf: [{ type: 'string' }, { type: 'number' }] }),
      mk('d2', { anyOf: [{ type: 'string' }] }),
    ).kind,
    'breaking',
  );
  // Nested object new required key -> breaking
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', {
        type: 'object',
        properties: { filter: { type: 'object', properties: { q: { type: 'string' } } } },
      }),
      mk('d2', {
        type: 'object',
        properties: { filter: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
      }),
    ).kind,
    'breaking',
  );
  // Array items type narrowing -> breaking
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', { type: 'object', properties: { ids: { type: 'array', items: { type: ['string', 'number'] } } } }),
      mk('d2', { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } }),
    ).kind,
    'breaking',
  );
  // Enum narrowed -> breaking; enum widened -> safe
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } }),
      mk('d2', { type: 'object', properties: { mode: { type: 'string', enum: ['a'] } } }),
    ).kind,
    'breaking',
  );
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } }),
      mk('d2', { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b', 'c'] } } }),
    ).kind,
    'safe',
  );
  // additionalProperties tightened to false -> breaking
  assert.equal(
    classifyMcpToolSchemaChange(
      mk('d1', { type: 'object', properties: { id: { type: 'string' } } }),
      mk('d2', { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false }),
    ).kind,
    'breaking',
  );
  // Empty schema gaining required key -> breaking
  assert.equal(classifyMcpToolSchemaChange(mk('d1', {}), mk('d2', { required: ['id'] })).kind, 'breaking');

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
});
