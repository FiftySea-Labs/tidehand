import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Data, ToolDefinition } from '../../shared/host';
import { createAcpToolBridge } from './acp/http-mcp-bridge';
import { bridgeSource } from './pi';
import { loadModelShim } from './shims/loader';

test('S2.2a: pi-host-bridge.mjs loads as standalone shim and preserves structured error payloads', async () => {
  const shim = loadModelShim('pi-host-bridge.mjs');
  assert.match(shim, /export function registerPiHostTools/);

  const server = createServer((req, res) => {
    if (req.url === '/tool' && req.method === 'POST') {
      res.writeHead(403, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          code: 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN',
          message: 'Cannot self-widen permissionPolicy.',
          hint: 'Use open_settings_link to guide the user.',
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dir = mkdtempSync(join(tmpdir(), 'th-s2-pi-shim-'));
  try {
    const extPath = join(dir, 'pi-bridge-ext.mjs');
    writeFileSync(
      extPath,
      bridgeSource(baseUrl, [{ name: 'update_bot', description: 'Update bot', inputSchema: { type: 'object' } }]),
      'utf8',
    );
    const mod = (await import(pathToFileURL(extPath).href)) as {
      default: (pi: {
        registerTool: (tool: {
          name: string;
          execute: (id: string, input: Data, signal?: AbortSignal) => Promise<unknown>;
        }) => void;
      }) => void;
    };
    const registered: Array<{
      name: string;
      execute: (id: string, input: Data, signal?: AbortSignal) => Promise<unknown>;
    }> = [];
    mod.default({ registerTool: (tool) => registered.push(tool) });
    assert.equal(registered.length, 1);

    await assert.rejects(
      registered[0]!.execute('call-1', { permissionPolicy: 'trusted' }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('SETTINGS_PERMISSION_WIDEN_FORBIDDEN') &&
        err.message.includes('open_settings_link'),
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2.2b: ACP bridge deduplicates tidehand_describe/run_tool when canonical tool_describe and tool_call exist', async () => {
  const invoked: Array<{ name: string; input: Data }> = [];
  const tools: ToolDefinition[] = [
    {
      name: 'tool_search',
      description: 'Search deferred tools',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'tool_describe',
      description: 'Describe a deferred tool',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
    {
      name: 'tool_call',
      description: 'Call a deferred tool',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, arguments: { type: 'object' } },
        required: ['name'],
      },
    },
    {
      name: 'alpha_tool',
      description: 'Alpha tool with a long description '.repeat(12),
      inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    },
    {
      name: 'beta_tool',
      description: 'Beta tool with a long description '.repeat(12),
      inputSchema: { type: 'object', properties: { y: { type: 'number' } } },
    },
  ];

  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools,
      callTool: async (_id, name, input) => {
        invoked.push({ name, input });
        return { ok: true, name, input };
      },
    },
    { maxEagerTools: 4 },
  );

  try {
    // 1. Canonical discovery tools stay eager; competing tidehand_describe/run_tool are NOT advertised.
    assert.ok(bridge.deferredCount >= 1);
    assert.equal(bridge.exposedNames.has('tidehand_describe_tool'), false);
    assert.equal(bridge.exposedNames.has('tidehand_run_tool'), false);

    const listRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string; description: string }> } };
    const listedNames = listJson.result.tools.map((t) => t.name);
    assert.equal(listedNames.includes('tidehand_describe_tool'), false);
    assert.equal(listedNames.includes('tidehand_run_tool'), false);

    const describeExposed = bridge.exposedNameFor('tool_describe')!;
    const callExposed = bridge.exposedNameFor('tool_call')!;
    assert.ok(listedNames.includes(describeExposed));
    assert.ok(listedNames.includes(callExposed));

    // 2. Calling canonical tool_describe resolves bridge-overflow beta_tool directly.
    const descRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: describeExposed, arguments: { name: 'beta_tool' } },
      }),
    });
    const descJson = (await descRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(descJson.result.content[0]!.text, /beta_tool/);

    // 3. Calling canonical tool_call invokes bridge-overflow beta_tool seamlessly (both object and JSON-string args).
    const callRes = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: callExposed, arguments: { name: 'beta_tool', arguments: '{"y":42}' } },
      }),
    });
    const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(callJson.result.content[0]!.text, /"y":42/);
    assert.deepEqual(invoked, [{ name: 'beta_tool', input: { y: 42 } }]);

    // 4. Stdio fallback bridge also intercepts canonical tool_describe / tool_call for bridge-overflow tools.
    const stdioDir = mkdtempSync(join(tmpdir(), 'th-s2-stdio-dedup-'));
    try {
      const scriptPath = await bridge.ensureStdioScript(stdioDir);
      const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      const rl = createInterface({ input: child.stdout });
      const pending = new Map<number, (frame: Record<string, unknown>) => void>();
      rl.on('line', (line) => {
        const frame = JSON.parse(line) as { id?: number };
        if (typeof frame.id === 'number') {
          pending.get(frame.id)?.(frame);
          pending.delete(frame.id);
        }
      });
      const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve) => {
          pending.set(id, resolve);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      try {
        const stdioDesc = (await rpc(10, 'tools/call', {
          name: describeExposed,
          arguments: { name: 'beta_tool' },
        })) as { result: { content: Array<{ text: string }> } };
        assert.match(stdioDesc.result.content[0]!.text, /beta_tool/);

        const stdioCall = (await rpc(11, 'tools/call', {
          name: callExposed,
          arguments: { name: 'beta_tool', arguments: '{"y":99}' },
        })) as { result: { content: Array<{ text: string }> } };
        assert.match(stdioCall.result.content[0]!.text, /"y":99/);
        assert.deepEqual(invoked[1], { name: 'beta_tool', input: { y: 99 } });
      } finally {
        rl.close();
        child.kill();
      }
    } finally {
      rmSync(stdioDir, { recursive: true, force: true });
    }
  } finally {
    bridge.close();
  }
});
