import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { formatToolErrorPayload } from '../../shared/tool-errors';
import { browserTabsSchema } from '../browser/browser-tools';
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
