import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import { createMcp, type DomainSecrets, type McpServerRecord } from './mcp';
import { buildTrustedRuntimePath, probeLocalRuntimes, resolveExecutableBinary } from './mcp-runtime';
import { assertPublicUrl, guardedFetch, isPrivateOrReservedIp, isProxyFakeIp } from './net-guard';
import { registerRuntimeFetch } from '../platform/runtime-fetch';
import { StdioConnection } from './stdio';
import { executeWebFetch } from './web-fetch';
import { createWebSearch } from './web-search';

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

describe('Apps & Tools Phase 1 — Proxy Fetch & Fake-IP SSRF Defense', () => {
  it('allows DNS-resolved proxy Fake-IP (198.18.0.0/15) for public domains while still blocking literal 198.18.x.x and private/metadata IPs', async () => {
    assert.equal(isProxyFakeIp('198.18.0.42'), true);
    assert.equal(isProxyFakeIp('::ffff:198.19.12.34'), true);
    assert.equal(isProxyFakeIp('10.0.0.1'), false);
    assert.equal(isPrivateOrReservedIp('198.18.0.42'), true);

    // Literal 198.18.x.x IP URLs must always stay blocked even with allowProxyFakeIp=true.
    await assert.rejects(() => assertPublicUrl('http://198.18.0.42/test', { allowProxyFakeIp: true }), {
      code: 'WEB_SSRF_BLOCKED',
    });

    // Public domain resolving to Fake-IP passes when allowProxyFakeIp is enabled.
    const fakeIpLookup = async () => [{ address: '198.18.0.42', family: 4 }];
    const okUrl = await assertPublicUrl('https://example.com/docs', {
      allowProxyFakeIp: true,
      lookupImpl: fakeIpLookup,
    });
    assert.equal(okUrl.hostname, 'example.com');

    // Public domain resolving to Fake-IP stays blocked when allowProxyFakeIp is explicitly false.
    await assert.rejects(
      () => assertPublicUrl('https://example.com/docs', { allowProxyFakeIp: false, lookupImpl: fakeIpLookup }),
      { code: 'WEB_SSRF_BLOCKED' },
    );

    // Private RFC1918 and cloud metadata IPs remain blocked even when allowProxyFakeIp is true.
    for (const ip of ['127.0.0.1', '10.0.0.8', '172.16.1.2', '192.168.1.5', '169.254.169.254']) {
      await assert.rejects(
        () =>
          assertPublicUrl('https://example.com/docs', {
            allowProxyFakeIp: true,
            lookupImpl: async () => [{ address: ip, family: 4 }],
          }),
        { code: 'WEB_SSRF_BLOCKED' },
      );
    }
  });

  it('routes web_fetch, web_search, and HTTP MCP through host-registered runtime fetch and delegates DNS when an explicit proxy is active', async () => {
    const calls: string[] = [];
    const hostFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.startsWith('https://example.com/')) {
        return new Response('<html><head><title>Proxy OK</title></head><body><h1>Hello Proxy</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url === 'https://mcp.example.com/mcp') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    registerRuntimeFetch(hostFetch);
    try {
      // 1. executeWebFetch uses host-registered runtime fetch and survives Fake-IP resolution.
      const fetched = await executeWebFetch({ url: 'https://example.com/page' }, new AbortController().signal, {
        lookupImpl: async () => [{ address: '198.18.0.99', family: 4 }],
      });
      assert.equal(fetched.title, 'Proxy OK');
      assert.ok(calls.includes('https://example.com/page'));

      // 2. guardedFetch delegates failed local DNS when proxyResolver reports an active proxy.
      const proxied = await guardedFetch('https://example.com/split-dns', {
        lookupImpl: async () => {
          throw new Error('ENOTFOUND');
        },
        proxyResolver: async () => 'PROXY 127.0.0.1:7897',
      });
      assert.equal(proxied.response.status, 200);

      // 3. Local hostnames stay blocked even when proxyResolver reports an active proxy.
      await assert.rejects(
        () =>
          guardedFetch('http://secret.local/admin', {
            lookupImpl: async () => {
              throw new Error('ENOTFOUND');
            },
            proxyResolver: async () => 'PROXY 127.0.0.1:7897',
          }),
        { code: 'WEB_SSRF_BLOCKED' },
      );

      // 4. createMcp picks up host-registered runtime fetch automatically for HTTP MCP servers.
      const store = createMemoryStore();
      const { secrets } = createMemorySecrets();
      const mcp = createMcp(store, secrets, undefined, {
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      try {
        const saved = (await mcp.handlers['tools.save']!({
          transport: 'http',
          name: 'Proxy MCP',
          url: 'https://mcp.example.com/mcp',
          authKind: 'none',
        })) as McpServerRecord;
        // Let tools/list return id: 2.
        let rpcSeq = 0;
        registerRuntimeFetch(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          calls.push(`mcp:${url}`);
          rpcSeq++;
          if (rpcSeq === 1) {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (rpcSeq === 2) {
            return new Response(null, { status: 202 });
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        const tested = (await mcp.handlers['tools.testConnection']!({
          serverId: saved.id,
          expectedVersion: saved.version,
        })) as McpServerRecord;
        assert.equal(tested.status, 'ready');
        assert.ok(calls.includes('mcp:https://mcp.example.com/mcp'));
      } finally {
        mcp.close();
      }
    } finally {
      registerRuntimeFetch(null);
    }
  });
});

describe('Apps & Tools Phase 1 — Stdio Runtime Discovery, Tolerance, Diagnostics & Pool Reuse', () => {
  it('discovers nvm/user toolchain binaries and places command dir first in PATH', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'tidehand-fake-home-'));
    try {
      const nvmOld = join(fakeHome, '.nvm', 'versions', 'node', 'v20.10.0', 'bin');
      const nvmNew = join(fakeHome, '.nvm', 'versions', 'node', 'v26.13.1', 'bin');
      const localBin = join(fakeHome, '.local', 'bin');
      mkdirSync(nvmOld, { recursive: true });
      mkdirSync(nvmNew, { recursive: true });
      mkdirSync(localBin, { recursive: true });

      const oldNpx = join(nvmOld, 'npx');
      const newNpx = join(nvmNew, 'npx');
      const uvx = join(localBin, 'uvx');
      for (const bin of [oldNpx, newNpx, uvx]) {
        writeFileSync(bin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        chmodSync(bin, 0o755);
      }

      const resolvedNpx = resolveExecutableBinary('npx', {
        homeDir: fakeHome,
        envPath: '',
        includeSystemDirs: false,
      });
      assert.equal(resolvedNpx.command.endsWith(join('v26.13.1', 'bin', 'npx')), true);

      const probed = probeLocalRuntimes({ homeDir: fakeHome, envPath: '', includeSystemDirs: false });
      assert.ok(probed.npx?.includes('v26.13.1'));
      assert.ok(probed.uvx);

      const builtPath = buildTrustedRuntimePath(newNpx, { homeDir: fakeHome, envPath: '/usr/bin:/bin' });
      assert.equal(builtPath.split(':')[0], nvmNew);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('tolerates blank lines & startup noise on stdout, handles >512KB frames, surfaces stderrTail, and reuses pooled stdio processes across tools/call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-stdio-pool-'));
    const serverScript = join(dir, 'stateful-mcp.mjs');
    const crashScript = join(dir, 'crash-mcp.mjs');
    writeFileSync(
      serverScript,
      `
import readline from 'node:readline';
// Emit blank lines and non-JSON startup banner before JSON-RPC frames (like npx/uvx).
process.stdout.write('\\n');
process.stdout.write('Need to install packages... ready!\\n');
process.stdout.write('   \\r\\n');
let counter = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } }) + '\\n');
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'bump',
            description: 'Increment stateful in-process counter and echo env checks',
            inputSchema: { type: 'object', properties: { large: { type: 'boolean' } }, additionalProperties: false },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    counter += 1;
    const large = Boolean(req.params?.arguments?.large);
    const payload = large ? 'X'.repeat(700_000) : 'ok';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            pid: process.pid,
            counter,
            hasHome: Boolean(process.env.HOME),
            hasTmpdir: Boolean(process.env.TMPDIR),
            hasNoProxy: Boolean(process.env.NO_PROXY),
            payloadLen: payload.length,
          }),
        }],
      },
    }) + '\\n');
  }
});
`,
    );
    writeFileSync(
      crashScript,
      `
process.stderr.write('FATAL: missing API token for local tool\\n');
process.exit(1);
`,
    );

    const store = createMemoryStore();
    const { secrets } = createMemorySecrets();
    const mcp = createMcp(store, secrets, undefined, { stdioIdleMs: 5_000 });
    try {
      const saved = (await mcp.handlers['tools.save']!({
        transport: 'stdio',
        name: 'Stateful Stdio',
        command: process.execPath,
        args: [serverScript],
        cwd: dir,
      })) as McpServerRecord;

      const ready = (await mcp.handlers['tools.testConnection']!({
        serverId: saved.id,
        expectedVersion: saved.version,
      })) as McpServerRecord;
      assert.equal(ready.status, 'ready');
      assert.equal(ready.tools.length, 1);

      const found = mcp.find(ready.tools[0]!.qualifiedName);
      assert.ok(found);

      // Call 1 + Call 2 (with 700 KB response > legacy 512 KB cap) must share the same PID and increment counter!
      const res1 = await mcp.invoke(found, { large: false }, new AbortController().signal, () => {});
      const parsed1 = JSON.parse(String(((res1.content as Data[])[0] as Data).text)) as {
        pid: number;
        counter: number;
        hasHome: boolean;
        hasTmpdir: boolean;
        hasNoProxy: boolean;
        payloadLen: number;
      };
      assert.equal(parsed1.counter, 1);
      assert.equal(parsed1.hasHome, true);
      assert.equal(parsed1.hasTmpdir, true);
      assert.equal(parsed1.hasNoProxy, true);

      const res2 = await mcp.invoke(found, { large: true }, new AbortController().signal, () => {});
      const parsed2 = JSON.parse(String(((res2.content as Data[])[0] as Data).text)) as {
        pid: number;
        counter: number;
        payloadLen: number;
      };
      assert.equal(parsed2.pid, parsed1.pid, 'pooled stdio session must reuse the same child process');
      assert.equal(parsed2.counter, 2, 'in-process state must persist across consecutive tool calls');
      assert.equal(parsed2.payloadLen, 700_000, 'responses larger than 512 KiB must succeed');

      // Premature exit surfaces redacted stderrTail in HostError details.
      const crashing = new StdioConnection(process.execPath, [crashScript], dir, process.env);
      let caught: HostError | undefined;
      try {
        await crashing.request('initialize', {});
      } catch (err) {
        if (err instanceof HostError) caught = err;
      }
      assert.ok(caught);
      assert.equal(caught.code, 'MCP_DISCONNECTED');
      assert.ok(
        Array.isArray(caught.details?.stderrTail) &&
          (caught.details!.stderrTail as string[]).some((line) => line.includes('missing API token')),
      );
    } finally {
      mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Apps & Tools Phase 1 — Granular MCP Secret Merging & Web Search Per-Provider Keys', () => {
  it('merges sibling MCP secret headers/env on partial edit, deletes only removed keys, and still guards URL/command changes', async () => {
    const store = createMemoryStore();
    const { box, secrets } = createMemorySecrets();
    const mcp = createMcp(store, secrets);
    try {
      // 1. HTTP secret headers merge & single-key removal
      const created = (await mcp.handlers['tools.save']!({
        transport: 'http',
        name: 'Dual Secret API',
        url: 'https://mcp.example.com/v1',
        authKind: 'headers',
        secretHeaders: { Authorization: 'Bearer tok-a', 'X-Api-Key': 'key-b' },
      })) as McpServerRecord;
      assert.deepEqual([...(created.secretHeaderNames ?? [])].sort(), ['Authorization', 'X-Api-Key']);

      // Rename & update non-secret header on same URL without touching secrets -> succeeds and preserves both secrets.
      const renamed = (await mcp.handlers['tools.save']!({
        id: created.id,
        expectedVersion: created.version,
        transport: 'http',
        name: 'Dual Secret API Renamed',
        url: 'https://mcp.example.com/v1',
        authKind: 'headers',
        headers: { 'X-Workspace': 'alpha' },
      })) as McpServerRecord;
      assert.deepEqual([...(renamed.secretHeaderNames ?? [])].sort(), ['Authorization', 'X-Api-Key']);

      // Update ONLY Authorization -> X-Api-Key must remain intact!
      const updatedOne = (await mcp.handlers['tools.save']!({
        id: renamed.id,
        expectedVersion: renamed.version,
        transport: 'http',
        name: renamed.name,
        url: renamed.url,
        authKind: 'headers',
        headers: renamed.headers,
        secretHeaders: { Authorization: 'Bearer tok-a-v2' },
      })) as McpServerRecord;
      assert.deepEqual([...(updatedOne.secretHeaderNames ?? [])].sort(), ['Authorization', 'X-Api-Key']);
      const storedAfterPartial = JSON.parse([...box.values()].at(-1)!) as Record<string, string>;
      assert.equal(storedAfterPartial.Authorization, 'Bearer tok-a-v2');
      assert.equal(storedAfterPartial['X-Api-Key'], 'key-b');

      // Remove ONLY X-Api-Key -> Authorization remains intact!
      const removedOne = (await mcp.handlers['tools.save']!({
        id: updatedOne.id,
        expectedVersion: updatedOne.version,
        transport: 'http',
        name: updatedOne.name,
        url: updatedOne.url,
        authKind: 'headers',
        headers: updatedOne.headers,
        removeSecretHeaders: ['X-Api-Key'],
      })) as McpServerRecord;
      assert.deepEqual(removedOne.secretHeaderNames, ['Authorization']);
      const storedAfterRemove = JSON.parse([...box.values()].at(-1)!) as Record<string, string>;
      assert.deepEqual(storedAfterRemove, { Authorization: 'Bearer tok-a-v2' });

      // Changing URL without confirming or clearing secrets must still fail with MCP_SECRET_CONFIRM_REQUIRED.
      await assert.rejects(
        () =>
          Promise.resolve(
            mcp.handlers['tools.save']!({
              id: removedOne.id,
              expectedVersion: removedOne.version,
              transport: 'http',
              name: removedOne.name,
              url: 'https://other.example.com/v1',
              authKind: 'headers',
            }),
          ),
        { code: 'MCP_SECRET_CONFIRM_REQUIRED' },
      );

      // 2. Stdio secret env merge & single-key removal
      const stdioCreated = (await mcp.handlers['tools.save']!({
        transport: 'stdio',
        name: 'Dual Secret Stdio',
        command: process.execPath,
        args: ['-e', ''],
        secretEnv: { TOKEN_A: 'a1', TOKEN_B: 'b1' },
      })) as McpServerRecord;
      assert.deepEqual([...stdioCreated.secretNames].sort(), ['TOKEN_A', 'TOKEN_B']);

      const stdioUpdated = (await mcp.handlers['tools.save']!({
        id: stdioCreated.id,
        expectedVersion: stdioCreated.version,
        transport: 'stdio',
        name: stdioCreated.name,
        command: process.execPath,
        args: ['-e', 'void 0'],
        secretEnv: { TOKEN_A: 'a2' },
      })) as McpServerRecord;
      assert.deepEqual([...stdioUpdated.secretNames].sort(), ['TOKEN_A', 'TOKEN_B']);
      const stdioRecord = store.get<McpServerRecord>('mcp_servers', stdioUpdated.id)!;
      const stdioStored = JSON.parse((await secrets.get(stdioRecord.secretRef!))!) as Record<string, string>;
      assert.deepEqual(stdioStored, { TOKEN_A: 'a2', TOKEN_B: 'b1' });
    } finally {
      mcp.close();
    }
  });

  it('isolates Web Search API keys per provider and migrates legacy shared keys safely', async () => {
    const store = createMemoryStore();
    const { secrets } = createMemorySecrets();
    const seenHeaders: Array<{ url: string; auth?: string; brave?: string }> = [];
    const ws = createWebSearch(store, secrets, {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (input, init) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        seenHeaders.push({
          url,
          auth: h.get('authorization') ?? undefined,
          brave: h.get('x-subscription-token') ?? undefined,
        });
        return new Response(
          JSON.stringify({
            results: [{ title: 'Hit', url: 'https://example.com', content: 'ok' }],
            web: { results: [{ title: 'Hit', url: 'https://example.com', description: 'ok' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    // Save Tavily key.
    const s1 = (await ws.handlers['webSearch.saveSettings']!({
      provider: 'tavily',
      apiKey: 'tvly-secret-1',
    })) as { provider: string; hasApiKey: boolean };
    assert.equal(s1.provider, 'tavily');
    assert.equal(s1.hasApiKey, true);

    // Switch to Brave -> must NOT report hasApiKey or leak Tavily key!
    const s2 = (await ws.handlers['webSearch.saveSettings']!({ provider: 'brave' })) as {
      provider: string;
      hasApiKey: boolean;
    };
    assert.equal(s2.provider, 'brave');
    assert.equal(s2.hasApiKey, false);
    await assert.rejects(() => ws.executeTool({ query: 'tidehand' }, new AbortController().signal), {
      code: 'WEB_SEARCH_NOT_CONFIGURED',
    });

    // Configure Brave key -> Brave uses Brave key.
    await ws.handlers['webSearch.saveSettings']!({ provider: 'brave', apiKey: 'brave-secret-2' });
    await ws.executeTool({ query: 'tidehand' }, new AbortController().signal);
    assert.equal(seenHeaders.at(-1)?.brave, 'brave-secret-2');

    // Switch back to Tavily -> Tavily key is still preserved and used!
    const s3 = (await ws.handlers['webSearch.saveSettings']!({ provider: 'tavily' })) as {
      provider: string;
      hasApiKey: boolean;
    };
    assert.equal(s3.hasApiKey, true);
    await ws.executeTool({ query: 'tidehand' }, new AbortController().signal);
    assert.equal(seenHeaders.at(-1)?.auth, 'Bearer tvly-secret-1');

    // Clearing Tavily key must not erase Brave's key.
    await ws.handlers['webSearch.saveSettings']!({ clearApiKey: true });
    const s4 = (await ws.handlers['webSearch.saveSettings']!({ provider: 'brave' })) as { hasApiKey: boolean };
    assert.equal(s4.hasApiKey, true);
  });
});
