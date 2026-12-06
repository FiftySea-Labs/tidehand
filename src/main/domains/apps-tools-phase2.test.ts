import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import { createMcp, type DomainSecrets, type McpServerRecord } from './mcp';
import { fetchSameOriginSafe } from './mcp-http';
import type { McpImportPreviewItem } from './mcp-import';
import { createAuthorizedMcpFetch, McpOAuthManager } from './mcp-oauth';
import { searchMcpRegistry } from './registry';

function createMemoryStore(): Store {
  let records = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map<string, Item>();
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
}

function createMemorySecrets() {
  const box = new Map<string, string>();
  const secrets: DomainSecrets = {
    async get(id) {
      return box.get(id);
    },
    async set(id, value) {
      box.set(id, value);
    },
    async remove(id) {
      box.delete(id);
    },
  };
  return { box, secrets };
}

describe('Apps & Tools Phase 2 — JSON Import/Export & Local CLI Discovery', () => {
  it('previews and imports mcpServers JSON without leaking secrets, detects duplicates, and exports redacted JSON', async () => {
    const store = createMemoryStore();
    const { box, secrets } = createMemorySecrets();
    const mcp = createMcp(store, secrets);
    try {
      const rawJson = JSON.stringify({
        mcpServers: {
          'linear-remote': {
            url: 'https://mcp.linear.app/mcp',
            headers: {
              Authorization: 'Bearer lin_secret_999',
              'X-Workspace': 'acme',
            },
          },
          'local-node': {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            env: {
              APP_MODE: 'prod',
              API_TOKEN: 'tok_secret_888',
              PATH: '/malicious/override',
            },
          },
        },
      });

      const preview = (await mcp.handlers['tools.previewImport']!({ rawJson })) as { entries: McpImportPreviewItem[] };
      assert.equal(preview.entries.length, 2);
      const previewSerialized = JSON.stringify(preview);
      assert.equal(previewSerialized.includes('lin_secret_999'), false, 'preview must never leak secret header values');
      assert.equal(previewSerialized.includes('tok_secret_888'), false, 'preview must never leak secret env values');

      const linearPreview = preview.entries.find((e) => e.key === 'linear-remote')!;
      assert.equal(linearPreview.transport, 'http');
      assert.equal(linearPreview.authKind, 'headers');
      assert.deepEqual(linearPreview.headerKeys, ['X-Workspace']);
      assert.deepEqual(linearPreview.secretHeaderKeys, ['Authorization']);

      const localPreview = preview.entries.find((e) => e.key === 'local-node')!;
      assert.equal(localPreview.transport, 'stdio');
      assert.deepEqual(localPreview.envKeys, ['APP_MODE']);
      assert.deepEqual(localPreview.secretEnvKeys, ['API_TOKEN']);
      assert.ok(localPreview.warnings.some((w) => w.includes('PATH')));

      const imported = (await mcp.handlers['tools.importConfig']!({
        rawJson,
        selectedKeys: ['linear-remote', 'local-node'],
      })) as { imported: McpServerRecord[]; skipped: unknown[]; errors: unknown[] };
      assert.equal(imported.imported.length, 2);
      assert.equal(imported.errors.length, 0);
      assert.ok([...box.values()].some((v) => v.includes('lin_secret_999')));
      assert.ok([...box.values()].some((v) => v.includes('tok_secret_888')));

      // Second preview detects both entries as duplicates.
      const secondPreview = (await mcp.handlers['tools.previewImport']!({ rawJson })) as {
        entries: McpImportPreviewItem[];
      };
      assert.ok(secondPreview.entries.every((e) => Boolean(e.duplicateOf)));

      // Export scrubs every secret value to empty string placeholder.
      const exported = (await mcp.handlers['tools.exportConfig']!({})) as { count: number; json: string };
      assert.equal(exported.count, 2);
      assert.equal(exported.json.includes('lin_secret_999'), false);
      assert.equal(exported.json.includes('tok_secret_888'), false);
      const parsedExport = JSON.parse(exported.json) as { mcpServers: Record<string, Data> };
      const exportedLinear = Object.values(parsedExport.mcpServers).find((s) => s.url === 'https://mcp.linear.app/mcp');
      assert.ok(exportedLinear);
      assert.equal((exportedLinear.headers as Data).Authorization, '');
      assert.equal((exportedLinear.headers as Data)['X-Workspace'], 'acme');
    } finally {
      mcp.close();
    }
  });

  it('discovers Claude/Cursor/Codex local CLI MCP configs read-only and imports selected entries safely', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'tidehand-cli-discover-'));
    const store = createMemoryStore();
    const { box, secrets } = createMemorySecrets();
    const mcp = createMcp(store, secrets);
    try {
      writeFileSync(
        join(fakeHome, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            'claude-docs': { url: 'https://docs.mcp.cloudflare.com/mcp' },
          },
        }),
      );
      mkdirSync(join(fakeHome, '.cursor'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.cursor', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            'cursor-tool': {
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              env: { CURSOR_API_KEY: 'cur_secret_777' },
            },
          },
        }),
      );
      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.codex', 'config.toml'),
        `
[mcp_servers.codex_context7]
url = "https://mcp.context7.com/mcp"

[mcp_servers.codex_context7.http_headers]
Authorization = "Bearer ctx7_secret_666"

[mcp_servers.disabled_entry]
enabled = false
url = "https://disabled.example.com/mcp"

[mcp_servers.ephemeral_proxy]
url = "http://127.0.0.1:43210/mcp/abcdef0123456789abcdef01/0123456789abcdef"
`,
      );

      const found = (await mcp.handlers['tools.discoverLocalConfigs']!({ homeDir: fakeHome })) as {
        sourcesScanned: string[];
        entries: McpImportPreviewItem[];
      };
      assert.equal(found.sourcesScanned.length, 3);
      assert.equal(found.entries.length, 3);
      const rawFound = JSON.stringify(found);
      assert.equal(rawFound.includes('cur_secret_777'), false, 'discovery must not leak Cursor secret');
      assert.equal(rawFound.includes('ctx7_secret_666'), false, 'discovery must not leak Codex secret');
      assert.equal(
        found.entries.some((e) => e.key === 'disabled_entry'),
        false,
      );
      assert.equal(
        found.entries.some((e) => e.key === 'ephemeral_proxy'),
        false,
      );

      const res = (await mcp.handlers['tools.importConfig']!({
        homeDir: fakeHome,
        fromLocalCli: [
          { source: 'claude', key: 'claude-docs' },
          { source: 'codex', key: 'codex_context7' },
        ],
      })) as { imported: McpServerRecord[]; errors: unknown[] };
      assert.equal(res.imported.length, 2);
      assert.equal(res.errors.length, 0);
      assert.ok([...box.values()].some((v) => v.includes('ctx7_secret_666')));
    } finally {
      mcp.close();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('Apps & Tools Phase 2 — Registry Hints, Same-Origin Redirects & Proxy Methods', () => {
  it('parses environmentVariables and headers from MCP Registry responses', async () => {
    const res = await searchMcpRegistry({
      query: 'demo',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: 'com.acme/demo-stdio',
                  title: 'Acme Stdio',
                  description: 'Needs token',
                  version: '1.2.0',
                  packages: [
                    {
                      registryType: 'npm',
                      identifier: '@acme/demo-mcp',
                      environmentVariables: [
                        { name: 'ACME_API_KEY', description: 'API key', isRequired: true, isSecret: true },
                      ],
                    },
                  ],
                },
              },
              {
                server: {
                  name: 'com.acme/demo-http',
                  title: 'Acme Remote',
                  description: 'Needs header',
                  version: '2.0.0',
                  remotes: [
                    {
                      url: 'https://mcp.acme.example/mcp',
                      headers: [{ name: 'X-Acme-Key', isRequired: true, isSecret: true }],
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    assert.equal(res.source, 'online');
    const stdioEntry = res.entries.find((e) => e.id === 'com.acme/demo-stdio')!;
    assert.equal(stdioEntry.envVars?.[0]?.name, 'ACME_API_KEY');
    assert.equal(stdioEntry.envVars?.[0]?.required, true);
    assert.equal(stdioEntry.envVars?.[0]?.secret, true);

    const httpEntry = res.entries.find((e) => e.id === 'com.acme/demo-http')!;
    assert.equal(httpEntry.headers?.[0]?.name, 'X-Acme-Key');
    assert.equal(httpEntry.headers?.[0]?.secret, true);
  });

  it('follows same-origin 301/302/303 redirects while blocking cross-origin redirects, and forwards GET/DELETE in createAuthorizedMcpFetch', async () => {
    const seenRequests: Array<{ method: string; path: string; secret?: string }> = [];
    const upstream = createServer((req, res) => {
      const path = req.url ?? '/';
      seenRequests.push({
        method: req.method ?? 'GET',
        path,
        secret: typeof req.headers['x-upstream-secret'] === 'string' ? req.headers['x-upstream-secret'] : undefined,
      });
      if (path === '/old-mcp') {
        res.writeHead(301, { location: '/mcp/' }).end();
        return;
      }
      if (path === '/cross-origin') {
        res.writeHead(302, { location: 'https://evil.example.com/steal' }).end();
        return;
      }
      if (req.method === 'DELETE' && path === '/mcp/') {
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET' && path === '/mcp/') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const addr = upstream.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;

    const oauth = new McpOAuthManager(undefined);
    const authorizedFetch = createAuthorizedMcpFetch(
      async () => ({
        serverId: 'srv-1',
        upstreamUrl: `${base}/mcp/`,
        authKind: 'headers',
        headers: { 'X-Upstream-Secret': 'hidden' },
      }),
      oauth,
    );

    try {
      // 1. Same-origin 301 follows cleanly.
      const redirected = await fetchSameOriginSafe(`${base}/old-mcp`, { method: 'POST', body: '{}' });
      assert.equal(redirected.status, 200);

      // 2. Cross-origin 302 is strictly rejected.
      await assert.rejects(() => fetchSameOriginSafe(`${base}/cross-origin`, { method: 'POST', body: '{}' }), {
        code: 'MCP_CONNECTION_FAILED',
      });

      // 3. Zero-hop createAuthorizedMcpFetch injects secret headers and forwards GET/DELETE cleanly.
      const getRes = await authorizedFetch(`${base}/mcp/`, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
      });
      assert.equal(getRes.status, 200);
      assert.match(await getRes.text(), /notifications\/ping/);

      const delRes = await authorizedFetch(`${base}/mcp/`, { method: 'DELETE' });
      assert.equal(delRes.status, 204);
      assert.ok(seenRequests.some((r) => r.method === 'GET' && r.path === '/mcp/' && r.secret === 'hidden'));
      assert.ok(seenRequests.some((r) => r.method === 'DELETE' && r.path === '/mcp/' && r.secret === 'hidden'));
    } finally {
      oauth.close();
      upstream.closeAllConnections?.();
      upstream.close();
    }
  });
});

describe('Apps & Tools Phase 2 — Paused Test, Binary Re-Trust & Error Diagnostics', () => {
  it('tests paused servers without enabling them, records redacted lastErrorDetail, and re-trusts updated binaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-retrust-'));
    const binPath = join(dir, 'mock-mcp-bin.mjs');
    const writeMock = (banner: string) => {
      writeFileSync(
        binPath,
        `#!${process.execPath}
// ${banner}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [] } }) + '\\n');
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(binPath, 0o755);
    };
    writeMock('v1');

    const store = createMemoryStore();
    const { secrets } = createMemorySecrets();
    const mcp = createMcp(store, secrets);
    try {
      // Save paused stdio server and verify tools.testConnection works while remaining paused!
      const saved = (await mcp.handlers['tools.save']!({
        transport: 'stdio',
        name: 'Paused Tool',
        command: binPath,
        cwd: dir,
        enabled: false,
      })) as McpServerRecord;
      assert.equal(saved.enabled, false);

      const tested = (await mcp.handlers['tools.testConnection']!({
        serverId: saved.id,
        expectedVersion: saved.version,
      })) as McpServerRecord;
      assert.equal(tested.status, 'ready');
      assert.equal(tested.enabled, false, 'testing a paused server must keep it paused');
      assert.equal(tested.protocol, '2025-11-25');

      // Mutate binary on disk -> triggers MCP_COMMAND_CHANGED.
      writeMock('v2-upgraded-binary-content');
      await assert.rejects(
        () =>
          Promise.resolve(
            mcp.handlers['tools.testConnection']!({ serverId: tested.id, expectedVersion: tested.version }),
          ),
        (err: unknown) => err instanceof HostError && err.code === 'MCP_COMMAND_CHANGED',
      );

      // Re-trust binary updates fingerprint so testConnection passes again!
      const afterFail = (await mcp.handlers['tools.list']!({})) as McpServerRecord[];
      const changed = afterFail.find((s) => s.id === tested.id)!;
      assert.equal(changed.status, 'MCP_COMMAND_CHANGED');

      const retrusted = (await mcp.handlers['tools.retrustCommand']!({
        serverId: changed.id,
        expectedVersion: changed.version,
      })) as McpServerRecord;
      assert.equal(retrusted.status, 'configured');

      const readyAgain = (await mcp.handlers['tools.testConnection']!({
        serverId: retrusted.id,
        expectedVersion: retrusted.version,
      })) as McpServerRecord;
      assert.equal(readyAgain.status, 'ready');
      assert.equal(readyAgain.lastErrorDetail, undefined);
    } finally {
      mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
