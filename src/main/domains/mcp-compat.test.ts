import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';
import {
  coerceToolArguments,
  normalizeAndValidateToolArguments,
  normalizeToolDescription,
  normalizeToolInputSchema,
  validateToolArguments,
} from './mcp-schema';

function createTestWorkspace() {
  let records = new Map<string, Map<string, Item>>();
  const secretBox = new Map<string, string>();
  const secrets: DomainSecrets = {
    async get(key) {
      return secretBox.get(key);
    },
    async set(key, value) {
      secretBox.set(key, value);
    },
    async remove(key) {
      secretBox.delete(key);
    },
  };
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'queued',
          lastSeq: 0,
          createdAt: ++createdAt,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.put<Run>('runs', { ...store.get<Run>('runs', id)!, status: 'cancelled' });
    },
  };
  const domains = createDomains(store, runs, secrets);
  const invoke = async <T>(method: string, input: Data = {}) => (await domains.handlers[method]!(input)) as T;
  return { store, runs, secrets, secretBox, domains, invoke };
}

function buildNotionLikeUpdateSchema(): Data {
  // Exceeds legacy 24 KB limit while mimicking Notion MCP's discriminated union,
  // $defs/$ref recursive blocks, union types, and JSON Schema 2020-12 metadata.
  const longGuidance = 'Notion-flavored Markdown guide: '.repeat(900);
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'NotionUpdatePageInput',
    description: longGuidance,
    'x-notion-endpoint': '/v1/pages/{page_id}',
    $defs: {
      block: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['paragraph', 'heading_2', 'bulleted_list_item'] },
          text: { type: 'string', minLength: 1 },
          children: { type: 'array', items: { $ref: '#/$defs/block' } },
        },
        required: ['kind', 'text'],
      },
      icon: {
        type: ['object', 'null'],
        properties: {
          type: { type: 'string', enum: ['emoji', 'external'] },
          emoji: { type: 'string' },
        },
      },
    },
    oneOf: [
      {
        type: 'object',
        properties: {
          page_id: { type: 'string', format: 'uuid', pattern: '^[0-9a-f-]{8,36}$' },
          command: { const: 'update_properties' },
          properties: { type: 'object', additionalProperties: true },
          icon: { $ref: '#/$defs/icon' },
          cover: { type: 'object', nullable: true },
        },
        required: ['page_id', 'command', 'properties'],
      },
      {
        type: 'object',
        properties: {
          page_id: { type: 'string', format: 'uuid' },
          command: { const: 'replace_content' },
          new_str: { type: 'string' },
          blocks: { type: 'array', items: { $ref: '#/$defs/block' } },
        },
        required: ['page_id', 'command', 'new_str'],
      },
    ],
  };
}

test('mcp-schema normalizes Notion-style schemas, validates complex JSON Schema 2020-12, and rejects non-object roots', () => {
  const notionSchema = buildNotionLikeUpdateSchema();
  ok(JSON.stringify(notionSchema).length > 24_000, 'fixture must exceed legacy 24 KB limit');
  equal(notionSchema.type, undefined, 'fixture omits root type in favor of top-level oneOf');

  const normalized = normalizeToolInputSchema(notionSchema, 'notion-update-page');
  equal(normalized.type, 'object');

  // Valid update_properties branch with nullable cover, null icon, and UUID pattern.
  validateToolArguments(
    {
      page_id: '12345678-abcd-ef01-2345-6789abcdef01',
      command: 'update_properties',
      properties: { Status: 'Done' },
      icon: null,
      cover: null,
    },
    normalized,
  );

  // Valid replace_content branch with recursive $ref nested blocks.
  validateToolArguments(
    {
      page_id: '12345678-abcd-ef01-2345-6789abcdef01',
      command: 'replace_content',
      new_str: '# Hello',
      blocks: [
        {
          kind: 'heading_2',
          text: 'Section',
          children: [{ kind: 'paragraph', text: 'Nested body' }],
        },
      ],
    },
    normalized,
  );

  // Missing required field violates oneOf -> MCP_INVALID_TOOL_INPUT (never MCP_SCHEMA_UNSUPPORTED).
  let rejectedCode = '';
  try {
    validateToolArguments(
      { page_id: '12345678-abcd-ef01-2345-6789abcdef01', command: 'update_properties' },
      normalized,
    );
  } catch (error) {
    rejectedCode = error instanceof HostError ? error.code : '';
  }
  equal(rejectedCode, 'MCP_INVALID_TOOL_INPUT');

  // Omitted and union-object roots normalize cleanly.
  deepEqual(normalizeToolInputSchema(undefined, 'zero_arg'), { type: 'object', properties: {} });
  equal(
    normalizeToolInputSchema({ type: ['object', 'null'], properties: { q: { type: 'string' } } }, 'union_root').type,
    'object',
  );

  // Non-object root schema is rejected with structured diagnostic details.
  let badErr: HostError | undefined;
  try {
    normalizeToolInputSchema({ type: 'string' }, 'bad_tool');
  } catch (error) {
    if (error instanceof HostError) badErr = error;
  }
  ok(badErr);
  equal(badErr.code, 'MCP_INVALID_SCHEMA');
  equal(badErr.details?.toolName, 'bad_tool');
  equal(badErr.details?.reason, 'non_object_root');

  // Whitespace-only description becomes undefined; very long description is bounded without throwing.
  equal(normalizeToolDescription('   \n\t  '), undefined);
  const longDesc = 'A'.repeat(40_000);
  const normalizedDesc = normalizeToolDescription(longDesc);
  ok(normalizedDesc && normalizedDesc.length === 32_000 && normalizedDesc.endsWith('…'));
});

test('Notion-like OAuth Streamable HTTP MCP with open SSE, MCP-Protocol-Version, >24KB schema, and >3000-char description passes discovery and tools/call', async () => {
  const observedProtocolHeaders: string[] = [];
  const observedSessionHeaders: string[] = [];
  let lastPkceChallenge = '';
  const openTimers: NodeJS.Timeout[] = [];

  const mockNotion = createServer(async (req, res) => {
    const base = `http://${req.headers.host!}`;
    const url = new URL(req.url ?? '/', base);

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['default'],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      res
        .writeHead(201, { 'content-type': 'application/json' })
        .end(JSON.stringify({ client_id: 'notion-dcr-client' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const verifier = form.get('code_verifier') ?? '';
      if (createHash('sha256').update(verifier).digest('base64url') !== lastPkceChallenge) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          access_token: 'notion-access-token',
          refresh_token: 'notion-refresh-token',
          expires_in: 3600,
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      if (req.headers.authorization !== 'Bearer notion-access-token') {
        res
          .writeHead(401, {
            'www-authenticate': `Bearer realm="OAuth", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="default"`,
          })
          .end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;

      if (body.method !== 'initialize') {
        const proto = req.headers['mcp-protocol-version'];
        const sid = req.headers['mcp-session-id'];
        if (typeof proto === 'string') observedProtocolHeaders.push(proto);
        if (typeof sid === 'string') observedSessionHeaders.push(sid);
        if (proto !== '2025-11-25' || sid !== 'notion-sess-42') {
          res.writeHead(400, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              error: 'Missing MCP-Protocol-Version or Mcp-Session-Id',
            }),
          );
          return;
        }
      }

      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }

      if (body.method === 'initialize') {
        const frame = JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'Notion', version: '1.0' },
          },
        });
        // Keep SSE stream open briefly after writing frame to prove incremental SSE parsing does not block on EOF.
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'mcp-session-id': 'notion-sess-42',
          'mcp-protocol-version': '2025-11-25',
        });
        res.write(`event: message\ndata: ${frame}\n\n`);
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end();
        }, 4000);
        timer.unref();
        openTimers.push(timer);
        return;
      }

      if (body.method === 'tools/list') {
        const frame = JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'notion-update-page',
                description: '# Update a Notion page\n\n' + 'Detailed Markdown syntax rules. '.repeat(250),
                inputSchema: buildNotionLikeUpdateSchema(),
                annotations: { title: 'Update Page', readOnlyHint: false },
                outputSchema: { type: 'object', properties: { url: { type: 'string' } } },
              },
              {
                name: 'notion-fetch',
                description: '   ',
                inputSchema: { type: ['object', 'null'], properties: { id: { type: 'string' } }, required: ['id'] },
              },
              {
                name: 'notion-get-self',
                description: 'Get current bot user',
                // Deliberately omit inputSchema for zero-arg tool compatibility.
              },
            ],
          },
        });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'notion-sess-42' });
        // Emit as JSON-RPC array inside SSE data frame to verify batch-frame SSE handling.
        res.end(`event: message\ndata: [${frame}]\n\n`);
        return;
      }

      if (body.method === 'tools/call') {
        const params = body.params as Data;
        const args = params.arguments as Data;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'notion-sess-42' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `updated:${String(args.page_id)}:${String(args.command)}` }] },
          }),
        );
        return;
      }
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    mockNotion.once('error', reject);
    mockNotion.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = mockNotion.address();
  ok(addr && typeof addr !== 'string');
  const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const ctx = createTestWorkspace();
  try {
    const { invoke, domains, runs } = ctx;
    const bot = await invoke<{ id: string }>('bots.save', { name: 'Notion BOT', role: 'Manage Notion pages' });
    const saved = await invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      catalogId: 'notion',
      name: 'Notion',
      url: mcpUrl,
      authKind: 'oauth',
    });

    const flow = await invoke<{ authorizeUrl: string; redirectUri: string }>('tools.oauthStart', {
      serverId: saved.id,
      expectedVersion: saved.version,
    });
    const authorize = new URL(flow.authorizeUrl);
    lastPkceChallenge = authorize.searchParams.get('code_challenge') ?? '';
    const cb = await fetch(
      `${flow.redirectUri}?code=notion-code&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`,
    );
    equal(cb.status, 200);

    const started = Date.now();
    const latest = (await invoke<Array<Item & { version: number }>>('tools.list')).find(
      (item) => item.id === saved.id,
    )!;
    const ready = await invoke<
      Item & {
        status: string;
        protocol: string;
        tools: Array<{ name: string; qualifiedName: string; description?: string; inputSchema: Data }>;
      }
    >('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version });
    const elapsedMs = Date.now() - started;

    equal(ready.status, 'ready');
    equal(ready.protocol, '2025-11-25');
    equal(ready.tools.length, 3);
    ok(elapsedMs < 3000, `open SSE stream should resolve immediately without waiting for EOF (took ${elapsedMs}ms)`);
    ok(observedProtocolHeaders.length >= 2 && observedProtocolHeaders.every((h) => h === '2025-11-25'));
    ok(observedSessionHeaders.length >= 2 && observedSessionHeaders.every((h) => h === 'notion-sess-42'));

    const updateTool = ready.tools.find((tool) => tool.name === 'notion-update-page')!;
    equal(updateTool.inputSchema.type, 'object');
    ok((updateTool.description?.length ?? 0) > 3000, 'long Notion Markdown description should be preserved');
    equal(ready.tools.find((tool) => tool.name === 'notion-fetch')?.description, undefined);

    // Bind server and execute notion-update-page end-to-end.
    await invoke('tools.bindServer', { serverId: ready.id, executor: { kind: 'bot', id: bot.id }, access: 'write' });
    const sent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'notion-call',
      text: 'Update page',
    });
    const run = runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-notion',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        return { decision: 'allow' };
      },
    };

    const callResult = await domains.callTool(execution, 'attempt-notion', 'call-notion-1', updateTool.qualifiedName, {
      page_id: '12345678-abcd-ef01-2345-6789abcdef01',
      command: 'update_properties',
      properties: { Priority: 'P0' },
      icon: null,
    });
    deepEqual(callResult, {
      content: [{ type: 'text', text: 'updated:12345678-abcd-ef01-2345-6789abcdef01:update_properties' }],
    });
  } finally {
    for (const timer of openTimers) clearTimeout(timer);
    ctx.domains.close();
    mockNotion.closeAllConnections?.();
    mockNotion.close();
  }
});

test('initialize falls back across protocol versions on HTTP 400 and accepts 2026-07-28 responses', async () => {
  let mode: 'fallback' | 'modern' | 'bad_schema' = 'fallback';
  const seenVersions: string[] = [];

  const mockServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    if (body.method === 'notifications/initialized') {
      res.writeHead(204).end();
      return;
    }
    if (body.method === 'initialize') {
      const requested = String((body.params as Data)?.protocolVersion ?? '');
      seenVersions.push(requested);
      if (mode === 'fallback' && requested === '2025-11-25') {
        res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'unsupported protocol version' }));
        return;
      }
      const negotiated = mode === 'modern' ? '2026-07-28' : requested;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: negotiated, capabilities: { tools: {} } },
        }),
      );
      return;
    }
    if (body.method === 'tools/list') {
      if (mode === 'bad_schema') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'broken_tool', inputSchema: { type: 'string' } }] },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    mockServer.once('error', reject);
    mockServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = mockServer.address();
  ok(addr && typeof addr !== 'string');
  const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const ctx = createTestWorkspace();
  try {
    const { invoke } = ctx;
    const saved = await invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Compat Server',
      url: mcpUrl,
      authKind: 'none',
    });

    // 1. Fallback from 2025-11-25 -> 2025-06-18 on HTTP 400.
    const fallbackRes = await invoke<Item & { version: number; status: string; protocol: string }>(
      'tools.testConnection',
      {
        serverId: saved.id,
        expectedVersion: saved.version,
      },
    );
    equal(fallbackRes.status, 'ready');
    equal(fallbackRes.protocol, '2025-06-18');
    deepEqual(seenVersions, ['2025-11-25', '2025-06-18']);

    // 2. Accept 2026-07-28 modern protocol version.
    mode = 'modern';
    const modernRes = await invoke<Item & { version: number; status: string; protocol: string }>(
      'tools.testConnection',
      {
        serverId: fallbackRes.id,
        expectedVersion: fallbackRes.version,
      },
    );
    equal(modernRes.status, 'ready');
    equal(modernRes.protocol, '2026-07-28');

    // 3. Truly invalid non-object root still fails cleanly with diagnostic details.
    mode = 'bad_schema';
    await rejects(
      invoke('tools.testConnection', { serverId: modernRes.id, expectedVersion: modernRes.version }),
      (error: unknown) =>
        error instanceof HostError &&
        error.code === 'MCP_INVALID_SCHEMA' &&
        error.details?.toolName === 'broken_tool' &&
        error.details?.reason === 'non_object_root',
    );
  } finally {
    ctx.domains.close();
    mockServer.closeAllConnections?.();
    mockServer.close();
  }
});

test('MCP anyOf/oneOf schema reports exact offending field and safely coerces unambiguous stringified scalars', async () => {
  const notionQuerySchema = normalizeToolInputSchema(
    {
      type: 'object',
      required: ['data'],
      properties: {
        data: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['data_source_urls', 'query'],
              properties: {
                mode: { type: 'string', enum: ['sql'] },
                data_source_urls: { type: 'array', items: { type: 'string' } },
                query: { type: 'string' },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'view_url'],
              properties: {
                mode: { type: 'string', enum: ['view'] },
                view_url: { type: 'string' },
                page_size: { type: 'integer', minimum: 1, maximum: 100 },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'data_source_url'],
              properties: {
                mode: { type: 'string', enum: ['rows'] },
                data_source_url: { type: 'string' },
                limit: { type: 'integer', minimum: 1, maximum: 100 },
                include_archived: { type: 'boolean' },
              },
            },
          ],
        },
        ratio: { type: 'number' },
        flexible: { type: ['string', 'integer'] },
        unionStringOrInt: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
      },
    },
    'notion-query-data-sources',
  );

  // 1. Safe coercion normalizes MiniMax-style stringified integers/numbers/booleans without mutating input.
  const rawInput = {
    data: {
      mode: 'rows',
      data_source_url: 'collection://00000000-0000-0000-0000-000000000001',
      limit: '60',
      include_archived: 'false',
    },
    ratio: '0.75',
    flexible: '42',
    unionStringOrInt: '99',
  };
  const normalized = normalizeAndValidateToolArguments(rawInput, notionQuerySchema);
  equal((normalized.data as Record<string, unknown>).limit, 60);
  equal((normalized.data as Record<string, unknown>).include_archived, false);
  equal(normalized.ratio, 0.75);
  // String-allowed fields MUST NOT be coerced.
  equal(normalized.flexible, '42');
  equal(normalized.unionStringOrInt, '99');
  // Original caller object MUST remain unmutated.
  equal(rawInput.data.limit, '60');

  // 2. Leading-zero codes, unsafe integers, and non-numeric strings are NEVER coerced and report exact `data.limit`.
  for (const badLimit of ['abc', '007', '9007199254740993']) {
    let caught: HostError | undefined;
    try {
      normalizeAndValidateToolArguments(
        { data: { mode: 'rows', data_source_url: 'collection://abc', limit: badLimit } },
        notionQuerySchema,
      );
    } catch (err) {
      if (err instanceof HostError) caught = err;
    }
    ok(caught, `limit=${badLimit} must fail validation`);
    equal(caught.code, 'MCP_INVALID_TOOL_INPUT');
    equal(caught.details?.field, 'data.limit');
    match(String(caught.details?.reason), /Expected integer \(received string\)/);
  }

  // 3. Direct validateToolArguments (without coercion) also pinpoints `data.limit` inside `anyOf`.
  let uncoercedErr: HostError | undefined;
  try {
    validateToolArguments(
      { data: { mode: 'rows', data_source_url: 'collection://abc', limit: '60' } },
      notionQuerySchema,
    );
  } catch (err) {
    if (err instanceof HostError) uncoercedErr = err;
  }
  ok(uncoercedErr);
  equal(uncoercedErr.details?.field, 'data.limit');
  match(String(uncoercedErr.details?.reason), /Expected integer \(received string\)/);

  // 4. Out-of-range coerced string still fails with exact field path (`data.limit`).
  let outOfRangeErr: HostError | undefined;
  try {
    normalizeAndValidateToolArguments(
      { data: { mode: 'rows', data_source_url: 'collection://abc', limit: '999' } },
      notionQuerySchema,
    );
  } catch (err) {
    if (err instanceof HostError) outOfRangeErr = err;
  }
  ok(outOfRangeErr);
  equal(outOfRangeErr.details?.field, 'data.limit');

  // 5. coerceToolArguments preserves non-object values cleanly and does not coerce string-enum fields.
  const enumSchema = { type: 'object', properties: { code: { type: 'integer', enum: [1, 2] } } };
  deepEqual(coerceToolArguments({ code: '2' }, enumSchema), { code: 2 });
  deepEqual(coerceToolArguments({ code: '3' }, enumSchema), { code: '3' });

  // 5b. Discriminator typo (`mode: "row"`) reports `data.mode` rather than blaming an unrelated branch's required field.
  let typoErr: HostError | undefined;
  try {
    validateToolArguments(
      { data: { mode: 'row', data_source_url: 'collection://00000000-0000-0000-0000-000000000001' } },
      notionQuerySchema,
    );
  } catch (err) {
    if (err instanceof HostError) typoErr = err;
  }
  ok(typoErr);
  equal(typoErr.details?.field, 'data.mode');

  // 5c. Completely unrelated object falls back cleanly to union-level error instead of blaming a negative-score branch.
  let unrelatedErr: HostError | undefined;
  try {
    validateToolArguments({ data: { foo: 1 } }, notionQuerySchema);
  } catch (err) {
    if (err instanceof HostError) unrelatedErr = err;
  }
  ok(unrelatedErr);
  equal(unrelatedErr.details?.field, 'data');
  match(String(unrelatedErr.details?.reason), /Value did not match any allowed schema variant/);

  // 5d. Ambiguous `oneOf` coercion MUST stay fail-closed instead of guessing branch order.
  const ambiguousOneOfSchema = {
    type: 'object',
    oneOf: [
      { type: 'object', required: ['a', 'b'], properties: { a: { type: 'integer' }, b: { type: 'string' } } },
      { type: 'object', required: ['a', 'b'], properties: { a: { type: 'string' }, b: { type: 'integer' } } },
    ],
  };
  let ambiguousErr: HostError | undefined;
  try {
    normalizeAndValidateToolArguments({ a: '1', b: '2' }, ambiguousOneOfSchema);
  } catch (err) {
    if (err instanceof HostError) ambiguousErr = err;
  }
  ok(ambiguousErr);
  equal(ambiguousErr.code, 'MCP_INVALID_TOOL_INPUT');

  // 5e. Parent/union schemas allowing `'string'` MUST NOT coerce a failing string into an integer.
  const stringUnionSchema = {
    type: 'object',
    properties: {
      code: {
        type: ['string', 'integer'],
        anyOf: [{ type: 'string', minLength: 4 }, { type: 'integer' }],
      },
    },
  };
  let stringUnionErr: HostError | undefined;
  try {
    normalizeAndValidateToolArguments({ code: '42' }, stringUnionSchema);
  } catch (err) {
    if (err instanceof HostError) stringUnionErr = err;
  }
  ok(stringUnionErr);
  equal(stringUnionErr.code, 'MCP_INVALID_TOOL_INPUT');

  // 5f. `allOf`-in-`anyOf` branch scoring traverses `allOf` + `$ref` cleanly.
  const allOfInAnyOfSchema = {
    type: 'object',
    $defs: {
      Base: { type: 'object', properties: { trace: { type: 'string' } } },
    },
    properties: {
      data: {
        anyOf: [
          {
            allOf: [
              { $ref: '#/$defs/Base' },
              {
                type: 'object',
                required: ['mode', 'query_sql'],
                properties: { mode: { const: 'sql' }, query_sql: { type: 'string' } },
              },
            ],
          },
          {
            allOf: [
              { $ref: '#/$defs/Base' },
              {
                type: 'object',
                required: ['mode', 'top'],
                properties: { mode: { const: 'rows' }, top: { type: 'integer' } },
              },
            ],
          },
        ],
      },
    },
  };
  let allOfErr: HostError | undefined;
  try {
    validateToolArguments({ data: { mode: 'rows', top: 'abc' } }, allOfInAnyOfSchema);
  } catch (err) {
    if (err instanceof HostError) allOfErr = err;
  }
  ok(allOfErr);
  equal(allOfErr.details?.field, 'data.top');
  match(String(allOfErr.details?.reason), /Expected integer \(received string\)/);

  // 6. End-to-end HTTP MCP `tools/call` forwards coerced numeric arguments to upstream server.
  let receivedUpstreamArgs: unknown;
  const mockServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
    const method = body.method;
    if (method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock', version: '1.0' },
          },
        }),
      );
      return;
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'notion-query-data-sources',
                description: 'Query rows',
                inputSchema: notionQuerySchema,
              },
            ],
          },
        }),
      );
      return;
    }
    if (method === 'tools/call') {
      const params = (body.params ?? {}) as Record<string, unknown>;
      receivedUpstreamArgs = params.arguments;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: '{"ok":true}' }] },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    mockServer.once('error', reject);
    mockServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = mockServer.address();
  ok(addr && typeof addr !== 'string');
  const ctx = createTestWorkspace();
  try {
    const bot = await ctx.invoke<Item>('bots.save', {
      name: 'Notion Reader',
      role: 'Reads Notion',
      instructions: 'Query Notion',
    });
    const saved = await ctx.invoke<Item & { version: number }>('tools.save', {
      transport: 'http',
      name: 'Notion Coerce Mock',
      url: `http://127.0.0.1:${addr.port}/mcp`,
      authKind: 'none',
    });
    const ready = await ctx.invoke<Item & { tools: Array<{ name: string; qualifiedName: string }> }>(
      'tools.testConnection',
      { serverId: saved.id, expectedVersion: saved.version },
    );
    const queryTool = ready.tools.find((t) => t.name === 'notion-query-data-sources');
    ok(queryTool);
    await ctx.invoke('tools.bindServer', { serverId: ready.id, executor: { kind: 'bot', id: bot.id }, access: 'read' });
    const sent = await ctx.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'notion-coerce-call',
      text: 'Query rows',
    });
    const run = ctx.runs.get(sent.runId)!;
    const prepared = await ctx.domains.prepare(run);
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-coerce',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        return { decision: 'allow' };
      },
    };
    await ctx.domains.callTool(execution, 'attempt-coerce', 'call-coerce-1', queryTool.qualifiedName, {
      data: { mode: 'rows', data_source_url: 'collection://00000000-0000-0000-0000-000000000002', limit: '60' },
    });
    deepEqual(receivedUpstreamArgs, {
      data: { mode: 'rows', data_source_url: 'collection://00000000-0000-0000-0000-000000000002', limit: 60 },
    });
  } finally {
    ctx.domains.close();
    mockServer.closeAllConnections?.();
    mockServer.close();
  }
});
