import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { Data, ToolDefinition } from '../../shared/host';
import { createAcpToolBridge } from './acp/http-mcp-bridge';
import { loadModelShim } from './shims/loader';

function encodeLspFrame(payload: unknown): string {
  const json = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
}

function createLspReader(stream: NodeJS.ReadableStream): {
  nextFrame(): Promise<Data>;
  close(): void;
} {
  let buffer = Buffer.alloc(0);
  const queue: Data[] = [];
  const waiters: Array<(frame: Data) => void> = [];

  const drain = () => {
    while (buffer.length > 0) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const headerText = buffer.subarray(0, headerEnd).toString('utf8');
      const match = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
      if (!match) return;
      const bodyLen = Number.parseInt(match[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + bodyLen) return;
      const bodyText = buffer.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
      buffer = buffer.subarray(bodyStart + bodyLen);
      const frame = JSON.parse(bodyText) as Data;
      const waiter = waiters.shift();
      if (waiter) waiter(frame);
      else queue.push(frame);
    }
  };

  const onData = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, buf]);
    drain();
  };
  stream.on('data', onData);

  return {
    nextFrame() {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<Data>((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      stream.off('data', onData);
    },
  };
}

test('stdio-mcp-bridge preserves native MCP image content blocks over NDJSON and Content-Length framing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-stdio-image-'));
  const bridge = await createAcpToolBridge({
    signal: new AbortController().signal,
    tools: [
      {
        name: 'read_image',
        description: 'Read an image file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    callTool: async (_callId, name) => {
      assert.equal(name, 'read_image');
      return {
        content: [
          { type: 'text', text: 'Screenshot captured' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        ],
        structuredContent: { width: 100, height: 50 },
      };
    },
  });

  try {
    const exposed = bridge.exposedNameFor('read_image')!;
    const scriptPath = await bridge.ensureStdioScript(dir);

    // 1. Standard newline-delimited JSON-RPC stdio
    {
      const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      const rl = createInterface({ input: child.stdout });
      const nextLine = () =>
        new Promise<Data>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for stdio NDJSON reply')), 5_000);
          rl.once('line', (line) => {
            clearTimeout(timer);
            resolve(JSON.parse(line) as Data);
          });
        });
      try {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: exposed, arguments: { path: '/tmp/shot.png' } },
          })}\n`,
        );
        const reply = await nextLine();
        const result = reply.result as { isError?: boolean; content: Array<Record<string, unknown>> };
        assert.notEqual(result.isError, true);
        assert.deepEqual(result.content, [
          { type: 'text', text: 'Screenshot captured' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify({ width: 100, height: 50 }) },
        ]);
      } finally {
        rl.close();
        child.kill('SIGTERM');
      }
    }

    // 2. Content-Length LSP-framed stdio
    {
      const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      const reader = createLspReader(child.stdout);
      const nextWithTimeout = () =>
        Promise.race([
          reader.nextFrame(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Timed out waiting for stdio Content-Length reply')), 5_000),
          ),
        ]);
      try {
        child.stdin.write(encodeLspFrame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }));
        const initReply = await nextWithTimeout();
        assert.equal(initReply.id, 10);
        assert.ok((initReply.result as Data)?.capabilities);

        child.stdin.write(encodeLspFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
        child.stdin.write(encodeLspFrame({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }));
        const listReply = await nextWithTimeout();
        assert.equal(listReply.id, 11);
        const listed = ((listReply.result as Data).tools as Array<{ name: string }>).map((t) => t.name);
        assert.ok(listed.includes(exposed));

        child.stdin.write(
          encodeLspFrame({
            jsonrpc: '2.0',
            id: 12,
            method: 'tools/call',
            params: { name: exposed, arguments: { path: '/tmp/shot.png' } },
          }),
        );
        const callReply = await nextWithTimeout();
        assert.equal(callReply.id, 12);
        const result = callReply.result as { isError?: boolean; content: Array<Record<string, unknown>> };
        assert.notEqual(result.isError, true);
        assert.deepEqual(result.content, [
          { type: 'text', text: 'Screenshot captured' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify({ width: 100, height: 50 }) },
        ]);
      } finally {
        reader.close();
        child.kill('SIGTERM');
      }
    }
  } finally {
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio-mcp-bridge preserves hostDescribeOverflow when hybrid tool_describe spills on the host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-stdio-overflow-'));
  const bigDesc = 'x'.repeat(800);
  const tools: ToolDefinition[] = [
    {
      name: 'tool_search',
      description: 'Search tools',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'tool_describe',
      description: 'Describe tools',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, names: { type: 'array', items: { type: 'string' } } },
      },
    },
    {
      name: 'tool_call',
      description: 'Call a deferred tool',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
    },
    {
      name: 'eager_one',
      description: `Eager tool ${bigDesc}`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'overflow_deploy_helper',
      description: `Bridge overflow tool ${bigDesc}`,
      inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
    },
  ];

  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools,
      callTool: async (_callId, name, input) => {
        if (name === 'tool_describe') {
          assert.deepEqual(input, { names: ['host_spilled_tool'] });
          return {
            overflowTruncated: true,
            resultId: 'res-spill-42',
            totalChars: 64_000,
            preview: '{"tools":[{"name":"host_spilled_tool"',
            nextOffset: 4_000,
            hint: 'Use read_tool_result to page remaining schema.',
          };
        }
        return { ok: true };
      },
    },
    { maxEagerBytes: 2_200 },
  );

  try {
    assert.ok(bridge.deferredCount > 0, 'test requires bridge-deferred overflow tool');
    const describeExposed = bridge.exposedNameFor('tool_describe')!;
    const scriptPath = await bridge.ensureStdioScript(dir);
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout });
    const nextLine = () =>
      new Promise<Data>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for hybrid tool_describe reply')), 5_000);
        rl.once('line', (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Data);
        });
      });

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: describeExposed,
            arguments: { names: ['overflow_deploy_helper', 'host_spilled_tool'] },
          },
        })}\n`,
      );
      const reply = await nextLine();
      const result = reply.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(result.content[0]!.text) as {
        tools: Array<{ name: string }>;
        hostDescribeOverflow?: Record<string, unknown>;
        notFound?: string[];
      };
      assert.deepEqual(
        payload.tools.map((t) => t.name),
        ['overflow_deploy_helper'],
      );
      assert.deepEqual(payload.hostDescribeOverflow, {
        overflowTruncated: true,
        resultId: 'res-spill-42',
        totalChars: 64_000,
        preview: '{"tools":[{"name":"host_spilled_tool"',
        nextOffset: 4_000,
        hint: 'Use read_tool_result to page remaining schema.',
      });
      assert.equal(payload.notFound, undefined, 'spilled host tool must not be reported as notFound');
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  } finally {
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-sdk-worker honors frame.mcpHttp in SDK and CLI modes and keeps stdio fallback when mcpHttp is absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-worker-http-'));
  const workerPath = join(dir, 'claude-sdk-worker.mjs');
  writeFileSync(workerPath, loadModelShim('claude-sdk-worker.mjs'), { mode: 0o600 });

  const runWorkerAndCapture = async (
    argv: string[],
    startFrame: Record<string, unknown>,
    captureFile: string,
  ): Promise<Data> => {
    const child = spawn(process.execPath, [workerPath, ...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout });
    const events: Data[] = [];
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Worker timed out. stderr=${stderr}`)), 5_000);
      rl.on('line', (line) => {
        const msg = JSON.parse(line) as Data;
        events.push(msg);
        if (msg.type === 'ended' || msg.type === 'failed') {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    try {
      child.stdin.write(`${JSON.stringify({ type: 'start', id: 1, ...startFrame })}\n`);
      await completed;
      const failed = events.find((e) => e.type === 'failed');
      assert.equal(failed, undefined, `Worker unexpectedly failed: ${JSON.stringify(failed)} stderr=${stderr}`);
      return JSON.parse(readFileSync(captureFile, 'utf8')) as Data;
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  };

  try {
    // 1. SDK mode with mcpHttp present -> passes HTTP MCP config instead of stdio fallback
    const sdkCaptureHttp = join(dir, 'sdk-capture-http.json');
    const fakeSdkPath = join(dir, 'fake-sdk.mjs');
    writeFileSync(
      fakeSdkPath,
      `import { writeFileSync } from 'node:fs';
export function query({ options }) {
  writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ mcpServers: options.mcpServers }));
  return (async function* () {
    yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' };
  })();
}
`,
    );

    const prevCaptureEnv = process.env.CAPTURE_FILE;
    try {
      process.env.CAPTURE_FILE = sdkCaptureHttp;
      const sdkHttpCaptured = await runWorkerAndCapture(
        [fakeSdkPath],
        {
          prompt: 'hello',
          model: 'claude-sonnet-4-5',
          mcpScript: '/tmp/fallback-stdio-bridge.mjs',
          mcpHttp: {
            url: 'http://127.0.0.1:41234/mcp',
            headers: { Authorization: 'Bearer test-run-token' },
          },
        },
        sdkCaptureHttp,
      );
      assert.deepEqual(sdkHttpCaptured.mcpServers, {
        tidehand: {
          type: 'http',
          url: 'http://127.0.0.1:41234/mcp',
          headers: { Authorization: 'Bearer test-run-token' },
        },
      });

      // 2. SDK mode without mcpHttp -> falls back to stdio mcpScript
      const sdkCaptureStdio = join(dir, 'sdk-capture-stdio.json');
      process.env.CAPTURE_FILE = sdkCaptureStdio;
      const sdkStdioCaptured = await runWorkerAndCapture(
        [fakeSdkPath],
        {
          prompt: 'hello',
          model: 'claude-sonnet-4-5',
          mcpScript: '/tmp/fallback-stdio-bridge.mjs',
        },
        sdkCaptureStdio,
      );
      assert.deepEqual(sdkStdioCaptured.mcpServers, {
        tidehand: {
          command: process.execPath,
          args: ['/tmp/fallback-stdio-bridge.mjs'],
        },
      });

      // 3. CLI mode with mcpHttp present -> writes HTTP MCP server entry into --mcp-config
      const cliCaptureHttp = join(dir, 'cli-capture-http.json');
      const fakeCliPath = join(dir, 'fake-claude-cli.mjs');
      writeFileSync(
        fakeCliPath,
        `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const idx = process.argv.indexOf('--mcp-config');
const mcpConfig = idx >= 0 ? JSON.parse(readFileSync(process.argv[idx + 1], 'utf8')) : null;
writeFileSync(${JSON.stringify(cliCaptureHttp)}, JSON.stringify(mcpConfig));
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) + '\\n');
process.exit(0);
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCliPath, 0o755);

      const cliHttpCaptured = await runWorkerAndCapture(
        ['--cli', fakeCliPath],
        {
          prompt: 'hello',
          model: 'claude-sonnet-4-5',
          mcpScript: '/tmp/fallback-stdio-bridge.mjs',
          mcpHttp: {
            url: 'http://127.0.0.1:41235/mcp',
            headers: { Authorization: 'Bearer cli-run-token' },
          },
        },
        cliCaptureHttp,
      );
      assert.deepEqual(cliHttpCaptured, {
        mcpServers: {
          tidehand: {
            type: 'http',
            url: 'http://127.0.0.1:41235/mcp',
            headers: { Authorization: 'Bearer cli-run-token' },
          },
        },
      });
    } finally {
      if (prevCaptureEnv === undefined) delete process.env.CAPTURE_FILE;
      else process.env.CAPTURE_FILE = prevCaptureEnv;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio-mcp-bridge streams SSE notifications/progress and cancels in-flight calls over Content-Length framing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-stdio-sse-'));
  let aborted = false;
  let resolveAborted!: () => void;
  const abortedPromise = new Promise<void>((resolve) => {
    resolveAborted = resolve;
  });
  let resolveStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: [
        {
          name: 'slow_progress',
          description: 'Slow tool emitting progress keepalives',
          inputSchema: { type: 'object', properties: { mode: { type: 'string' } } },
        },
      ],
      callTool: async (_callId, _name, input, options) => {
        if (input.mode === 'cancel') {
          resolveStarted();
          return await new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolveAborted();
                reject(new Error('cancelled'));
              },
              { once: true },
            );
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 90));
        return { done: true };
      },
    },
    { progressKeepaliveMs: 25 },
  );

  try {
    const exposed = bridge.exposedNameFor('slow_progress')!;
    const scriptPath = await bridge.ensureStdioScript(dir);
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const reader = createLspReader(child.stdout);
    const nextWithTimeout = () =>
      Promise.race([
        reader.nextFrame(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for LSP frame')), 5_000),
        ),
      ]);

    try {
      // 1. SSE progress keepalive + final response forwarded over Content-Length framing
      child.stdin.write(
        encodeLspFrame({
          jsonrpc: '2.0',
          id: 30,
          method: 'tools/call',
          params: {
            name: exposed,
            arguments: { mode: 'complete' },
            _meta: { progressToken: 'tok-sse-1' },
          },
        }),
      );
      const seenProgress: Data[] = [];
      let finalReply: Data | undefined;
      while (!finalReply) {
        const frame = await nextWithTimeout();
        if (frame.method === 'notifications/progress') {
          seenProgress.push(frame);
        } else if (frame.id === 30) {
          finalReply = frame;
        }
      }
      assert.ok(seenProgress.length >= 1, 'expected at least one SSE notifications/progress frame over stdio');
      assert.equal((seenProgress[0]!.params as Data).progressToken, 'tok-sse-1');
      assert.deepEqual(JSON.parse(((finalReply.result as Data).content as Array<{ text: string }>)[0]!.text), {
        done: true,
      });

      // 2. notifications/cancelled over Content-Length framing aborts the in-flight host call
      child.stdin.write(
        encodeLspFrame({
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: exposed, arguments: { mode: 'cancel' } },
        }),
      );
      await startedPromise;
      child.stdin.write(
        encodeLspFrame({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 31 },
        }),
      );
      const cancelReply = await nextWithTimeout();
      await abortedPromise;
      assert.equal(cancelReply.id, 31);
      assert.equal((cancelReply.result as Data).isError, true);
      assert.equal(aborted, true);
    } finally {
      reader.close();
      child.kill('SIGTERM');
    }
  } finally {
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio-mcp-bridge emits JSON-RPC transport error immediately on empty-body non-2xx HTTP responses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-stdio-empty-non2xx-'));
  let nextStatus = 502;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(nextStatus);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const scriptPath = join(dir, 'stdio-mcp-bridge.mjs');
    const configPath = join(dir, 'tidehand-mcp-bridge-config.json');
    writeFileSync(scriptPath, loadModelShim('stdio-mcp-bridge.mjs'), { mode: 0o600 });
    writeFileSync(configPath, JSON.stringify({ mcpUrl: `http://127.0.0.1:${port}/mcp`, token: 'empty-non2xx-token' }), {
      mode: 0o600,
    });

    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout });
    const nextLine = () =>
      new Promise<Data>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for empty-body non-2xx error reply')),
          1_500,
        );
        rl.once('line', (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Data);
        });
      });

    try {
      // 1. Non-tool JSON-RPC request hitting empty-body 502 must return JSON-RPC error immediately.
      nextStatus = 502;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'tools/list', params: {} })}\n`);
      const reply502 = await nextLine();
      assert.equal(reply502.jsonrpc, '2.0');
      assert.equal(reply502.id, 41);
      assert.deepEqual(reply502.error, { code: -32000, message: 'MCP bridge HTTP 502' });

      // 2. tools/call hitting empty-body 500 must return an isError tool result immediately.
      nextStatus = 500;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'demo', arguments: {} } })}\n`,
      );
      const reply500 = await nextLine();
      assert.equal(reply500.jsonrpc, '2.0');
      assert.equal(reply500.id, 42);
      assert.deepEqual(reply500.result, {
        isError: true,
        content: [{ type: 'text', text: 'MCP bridge HTTP 500' }],
      });
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
