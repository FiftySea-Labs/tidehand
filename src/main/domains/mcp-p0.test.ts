import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';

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

test('Streamable HTTP MCP with OAuth 2.1 DCR, PKCE, local proxy, 401 refresh, multi-account, and server binding', async () => {
  let activeAccessToken = 'tok-initial';
  let allowRefresh = true;
  let refreshCount = 0;
  let lastPkceChallenge = '';
  let useSseResponse = false;

  const mockServer = createServer(async (req, res) => {
    const host = req.headers.host!;
    const base = `http://${host}`;
    const url = new URL(req.url ?? '/', base);

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['read', 'write'],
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
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          client_id: 'dcr-client-1',
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        const computed = createHash('sha256').update(verifier).digest('base64url');
        if (computed !== lastPkceChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            access_token: activeAccessToken,
            refresh_token: 'ref-1',
            expires_in: 3600,
          }),
        );
        return;
      }
      if (grantType === 'refresh_token') {
        refreshCount++;
        if (!allowRefresh) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        activeAccessToken = `tok-refreshed-${refreshCount}`;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            access_token: activeAccessToken,
            refresh_token: `ref-${refreshCount + 1}`,
            expires_in: 3600,
          }),
        );
        return;
      }
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${activeAccessToken}`) {
        res
          .writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
          })
          .end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      let result: Data | undefined;
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
      } else if (body.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'search_notes',
              description: 'Search remote notes',
              inputSchema: {
                type: 'object',
                properties: { q: { type: 'string' } },
                required: ['q'],
                additionalProperties: false,
              },
            },
          ],
        };
      } else if (body.method === 'tools/call') {
        const args = (body.params as Data).arguments as Data;
        result = { content: [{ type: 'text', text: `found:${String(args.q)}` }] };
      }
      const frame = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
      if (useSseResponse) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
        res.end(`event: message\ndata: ${frame}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(frame);
      }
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
    const { invoke, domains, runs, secretBox } = ctx;
    const bot = await invoke<{ id: string; version: number }>('bots.save', {
      name: 'Remote BOT',
      role: 'Search notes',
    });

    // Save two accounts against the exact same remote MCP URL to verify multi-account isolation.
    const accountOne = await invoke<Item & { version: number; accountKey: string }>('tools.save', {
      transport: 'http',
      name: 'Notes · Work',
      accountLabel: 'Work',
      url: mcpUrl,
      authKind: 'oauth',
    });
    const accountTwo = await invoke<Item & { version: number; accountKey: string }>('tools.save', {
      transport: 'http',
      name: 'Notes · Personal',
      accountLabel: 'Personal',
      url: mcpUrl,
      authKind: 'oauth',
    });
    ok(accountOne.accountKey !== accountTwo.accountKey);
    match(accountTwo.accountKey, /#account-/);

    // Start OAuth flow for accountOne.
    const flow = await invoke<{ authorizeUrl: string; redirectUri: string }>('tools.oauthStart', {
      serverId: accountOne.id,
      expectedVersion: accountOne.version,
    });
    const authorize = new URL(flow.authorizeUrl);
    equal(authorize.searchParams.get('client_id'), 'dcr-client-1');
    equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    lastPkceChallenge = authorize.searchParams.get('code_challenge') ?? '';

    // Wrong state must be rejected.
    const badState = await fetch(`${flow.redirectUri}?code=abc&state=wrong-state`);
    equal(badState.status, 400);

    // Valid callback completes token exchange.
    const state = authorize.searchParams.get('state')!;
    const okCallback = await fetch(`${flow.redirectUri}?code=valid-code&state=${encodeURIComponent(state)}`);
    equal(okCallback.status, 200);

    const status = await invoke<{ oauthStatus: string }>('tools.oauthStatus', { serverId: accountOne.id });
    equal(status.oauthStatus, 'signed_in');
    ok([...secretBox.values()].some((val) => val.includes('tok-initial')));

    // Test connection discovers tools (also verify SSE response parsing).
    useSseResponse = true;
    const latestOne = (await invoke<Array<Item & { version: number }>>('tools.list')).find(
      (item) => item.id === accountOne.id,
    )!;
    const ready = await invoke<
      Item & { version: number; status: string; tools: Array<{ qualifiedName: string; name: string }> }
    >('tools.testConnection', { serverId: latestOne.id, expectedVersion: latestOne.version });
    equal(ready.status, 'ready');
    equal(ready.tools.length, 1);
    equal(ready.tools[0]!.name, 'search_notes');

    // Bind entire server to BOT in one step and invoke tool.
    const bound = await invoke<{ count: number }>('tools.bindServer', {
      serverId: ready.id,
      executor: { kind: 'bot', id: bot.id },
      access: 'write',
    });
    equal(bound.count, 1);

    const sent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'http-turn',
      text: 'Search roadmap',
    });
    const run = runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    ok(prepared.tools?.some((tool) => tool.name === ready.tools[0]!.qualifiedName));

    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-http',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        return { decision: 'allow' };
      },
    };

    // Force upstream 401 by rotating server's expected token -> proxy refreshes automatically and retries once.
    activeAccessToken = 'tok-rotated-away';
    const callRes = await domains.callTool(execution, 'attempt-http', 'call-1', ready.tools[0]!.qualifiedName, {
      q: 'roadmap',
    });
    deepEqual(callRes, { content: [{ type: 'text', text: 'found:roadmap' }] });
    equal(refreshCount, 1);

    // Invalid refresh token marks OAuth expired and drops stored secret.
    activeAccessToken = 'tok-expired-again';
    allowRefresh = false;
    await rejects(
      domains.callTool(execution, 'attempt-http', 'call-2', ready.tools[0]!.qualifiedName, { q: 'fail' }),
      (error: unknown) =>
        error instanceof HostError && (error.code === 'MCP_AUTH_REQUIRED' || error.code === 'MCP_AUTH_EXPIRED'),
    );
    const expiredStatus = await invoke<{ oauthStatus: string }>('tools.oauthStatus', { serverId: accountOne.id });
    equal(expiredStatus.oauthStatus, 'expired');

    // Unbind server removes grants cleanly.
    const unbound = await invoke<{ revoked: number }>('tools.unbindServer', {
      serverId: accountOne.id,
      executor: { kind: 'bot', id: bot.id },
    });
    equal(unbound.revoked, 1);
    const afterUnbind = await domains.prepare(run);
    ok(!afterUnbind.tools?.some((tool) => tool.name === ready.tools[0]!.qualifiedName));

    // Signing out accountOne leaves accountTwo intact.
    const currentOne = (await invoke<Array<Item & { version: number }>>('tools.list')).find(
      (item) => item.id === accountOne.id,
    )!;
    await invoke('tools.oauthSignOut', { serverId: currentOne.id, expectedVersion: currentOne.version });
    const stillThere = (await invoke<Array<Item & { version: number }>>('tools.list')).find(
      (item) => item.id === accountTwo.id,
    );
    ok(stillThere);
  } finally {
    ctx.domains.close();
    mockServer.closeAllConnections?.();
    mockServer.close();
  }
});

test('apps.catalog, bare command resolution, and controlled local skills.discover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0-discover-'));
  const ctx = createTestWorkspace();
  try {
    const { invoke } = ctx;

    // Bare runtime resolution locates `node` without a shell.
    const resolved = await invoke<{ command: string }>('apps.resolveRuntime', { command: 'node' });
    ok(resolved.command.startsWith('/'));

    // Static catalog reports entries and local runtimes.
    const catalog = await invoke<{ entries: Array<{ id: string }>; runtimes: Record<string, string | null> }>(
      'apps.catalog',
    );
    ok(catalog.entries.length >= 10);
    ok(catalog.entries.some((entry) => entry.id === 'notion'));
    ok(catalog.entries.some((entry) => entry.id === 'apple-apps'));
    ok(catalog.runtimes.node !== null);

    // Controlled read-only local Skill discovery.
    const skillFolder = join(dir, 'sample-skill');
    mkdirSync(skillFolder, { recursive: true });
    writeFileSync(
      join(skillFolder, 'SKILL.md'),
      '---\nname: Sample Helper\ndescription: Helps organize notes\n---\nInstructions here.\n',
    );
    mkdirSync(join(dir, 'not-a-skill'), { recursive: true });

    const foundBefore = await invoke<
      Array<{ name: string; description?: string; path: string; alreadyAdded: boolean }>
    >('skills.discover', { directories: [dir] });
    const sample = foundBefore.find((item) => item.name === 'Sample Helper');
    ok(sample);
    equal(sample.description, 'Helps organize notes');
    equal(sample.alreadyAdded, false);

    // Importing explicitly via skills.add marks it as alreadyAdded on subsequent discovery.
    await invoke('skills.add', { path: sample.path });
    const foundAfter = await invoke<Array<{ name: string; alreadyAdded: boolean }>>('skills.discover', {
      directories: [dir],
    });
    equal(foundAfter.find((item) => item.name === 'Sample Helper')?.alreadyAdded, true);
  } finally {
    ctx.domains.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
