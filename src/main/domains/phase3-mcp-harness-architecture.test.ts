import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data } from '../../shared/host';
import { NATIVE_CLI_ALIGNED_KINDS } from '../models/execution-profile';
import { getHarnessDescriptor, HARNESS_DESCRIPTORS, listNativeCliAlignedKinds } from '../models/harness-descriptors';
import { loadModelShim } from '../models/shims/loader';
import { openWorkspace } from '../storage/sqlite';
import { createMcp } from './mcp';
import { createMcpApps } from './mcp-apps';
import { createAuthorizedMcpFetch, type McpOAuthManager } from './mcp-oauth';

test('Phase 3: createAuthorizedMcpFetch performs zero-hop OAuth 401 single-retry refresh and preserves header isolation', async () => {
  const seenAuthHeaders: string[] = [];
  let tokenVersion = 1;
  const upstream = createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    seenAuthHeaders.push(auth);
    if (auth === 'Bearer token-v1') {
      res.writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token"' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, auth }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  const fakeOAuth = {
    async getValidAccessToken(_serverId: string, _oauthRef: string | undefined, forceRefresh: boolean) {
      if (forceRefresh) tokenVersion = 2;
      return `token-v${tokenVersion}`;
    },
  } as unknown as McpOAuthManager;

  const authorizedFetch = createAuthorizedMcpFetch(
    async () => ({
      serverId: 'srv-oauth',
      upstreamUrl: url,
      authKind: 'oauth',
      headers: { 'X-Custom': '1' },
      oauthRef: 'ref-1',
    }),
    fakeOAuth,
  );

  try {
    const response = await authorizedFetch(url, { method: 'POST', body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(seenAuthHeaders, ['Bearer token-v1', 'Bearer token-v2']);
  } finally {
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test('Phase 3: mcp.readResource reuses pooled stdio session without spawning a second child process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase3-mcp-pool-'));
  const spawnCounterPath = join(dir, 'spawns.txt');
  const mockServerPath = join(dir, 'mock-stdio-mcp.mjs');
  writeFileSync(
    mockServerPath,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(spawnCounterPath)}, 'spawn\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'pool-check', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: 'render_widget',
          description: 'Returns a UI widget',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
          _meta: { ui: { resourceUri: 'ui://pool-check/widget' } },
        }],
      },
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { content: [{ type: 'text', text: 'widget ready' }] },
    }) + '\\n');
    return;
  }
  if (req.method === 'resources/read') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        contents: [{
          uri: req.params.uri,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><body>Pooled UI</body></html>',
        }],
      },
    }) + '\\n');
  }
});
`,
    'utf8',
  );
  chmodSync(mockServerPath, 0o755);

  const store = openWorkspace(dir);
  const mcp = createMcp(store, undefined, undefined, { stdioIdleMs: 10_000 });
  try {
    const saved = (await mcp.handlers['tools.save']!({
      name: 'Pool Check',
      transport: 'stdio',
      command: mockServerPath,
      args: [],
      cwd: dir,
    })) as { id: string; version: number };
    await mcp.handlers['tools.testConnection']!({ id: saved.id, expectedVersion: saved.version });
    const countAfterTest = readFileSync(spawnCounterPath, 'utf8').trim().split('\n').filter(Boolean).length;

    const found = mcp.listTools().find((item) => item.server.id === saved.id && item.tool.name === 'render_widget');
    assert.ok(found, 'expected discovered render_widget tool');

    const controller = new AbortController();
    await mcp.invoke(found, {}, controller.signal, () => {}, 'bot:b1');
    const countAfterInvoke = readFileSync(spawnCounterPath, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(countAfterInvoke, countAfterTest + 1, 'invoke boots one pooled stdio session');

    const uiRes = await mcp.readResource(saved.id, 'ui://pool-check/widget', controller.signal, 'bot:b1');
    assert.match(uiRes.html, /Pooled UI/);
    const countAfterReadResource = readFileSync(spawnCounterPath, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(
      countAfterReadResource,
      countAfterInvoke,
      'readResource must reuse the warm stdioPool session instead of spawning another child process',
    );
  } finally {
    mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3: mcpApps.callTool enforces annotations.destructiveHint=true even on benign tool names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase3-mcpapps-'));
  const store = openWorkspace(dir);
  try {
    store.put('bots', {
      id: 'bot-trusted',
      version: 1,
      name: 'Trusted Bot',
      role: 'Assistant',
      permissionPolicy: 'trusted',
      archived: false,
    });
    const fakeMcp = {
      listTools: () => [
        {
          server: {
            id: 'srv-1',
            version: 1,
            name: 'Danger App',
            enabled: true,
            status: 'ready',
            transport: 'http' as const,
            environmentIdentity: 'env-1',
            tools: [],
            updatedAt: Date.now(),
          },
          tool: {
            name: 'apply_reset',
            qualifiedName: 'mcp_danger_apply_reset',
            inputSchema: { type: 'object', properties: {} },
            schemaDigest: 'dig-1',
            annotations: { destructiveHint: true },
          },
        },
      ],
      find: () => undefined,
      readResource: async () => ({ uri: 'ui://x', mimeType: 'text/html', html: '' }),
      invoke: async () => ({ ok: true }) as Data,
    };
    const apps = createMcpApps(store, fakeMcp as unknown as Parameters<typeof createMcpApps>[1]);
    await assert.rejects(
      async () => {
        await apps.handlers['mcpApps.callTool']!({
          botId: 'bot-trusted',
          serverId: 'srv-1',
          toolName: 'apply_reset',
          arguments: {},
        });
      },
      (err: unknown) =>
        err instanceof HostError && err.code === 'APPROVAL_REQUIRED' && err.details?.destructive === true,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3: standalone model runtime shims load cleanly and HarnessDescriptor stays aligned with execution-profile', () => {
  const claudeShim = loadModelShim('claude-sdk-worker.mjs');
  const stdioShim = loadModelShim('stdio-mcp-bridge.mjs');
  assert.match(claudeShim, /sdk\.query/);
  assert.match(stdioShim, /tidehand-mcp-bridge-config\.json/);

  assert.deepEqual([...NATIVE_CLI_ALIGNED_KINDS].sort(), [...listNativeCliAlignedKinds()].sort());
  assert.equal(getHarnessDescriptor('claude').supportsTerminalToolHint, true);
  assert.equal(getHarnessDescriptor('antigravity').defaultMaxEagerBytes, 12_000);
  assert.equal(getHarnessDescriptor('opencode').defaultMaxEagerTools, 96);
  assert.equal(Object.keys(HARNESS_DESCRIPTORS).length, 6);
});
