import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError } from '../../shared/host';
import {
  createModelOutboundTransport,
  findLoopbackRefusedEndpoint,
  parseChromiumProxyDirective,
  parseOutboundProxyUrl,
  redactProxyUrl,
} from './outbound-transport';
import { createPi } from './pi';
import { piProxy } from './pi-proxy';
import { createUsageTap } from './pi-proxy-usage-tap';
import { ChildProcesses } from './process';
import { registerModelNetworkFetch } from './proxy-env';
import { socks5Connect } from './socks5-connector';
import {
  classifyPiProxyStreamFailure,
  computeTransientRetryDelayMs,
  isLocalProxyUnreachableError,
  isTransientUpstreamStreamError,
} from './stream-resilience';
import { buildRunErrorDetail } from '../runtime/run-error-detail';
import { RunError, type Connection } from './types';

/**
 * Minimal in-process RFC 1928 / RFC 1929 SOCKS5 test proxy for verifying
 * tunneled TCP requests without external binaries or network access.
 */
async function startTestSocks5Server(auth?: { username: string; password: string }) {
  let connectCount = 0;
  const server = net.createServer((client) => {
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | undefined;

    const fail = () => {
      upstream?.destroy();
      client.destroy();
    };

    client.on('data', (chunk) => {
      if (stage === 'tunnel') {
        upstream?.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nmethods = buf[1]!;
        if (buf.length < 2 + nmethods) return;
        const methods = [...buf.subarray(2, 2 + nmethods)];
        buf = buf.subarray(2 + nmethods);
        if (auth) {
          if (!methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0xff]));
            fail();
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1]!;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString('utf8');
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buf = buf.subarray(3 + ulen + plen);
        if (user !== auth?.username || pass !== auth?.password) {
          client.write(Buffer.from([0x01, 0x01]));
          fail();
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }

      if (stage === 'request') {
        if (buf.length < 5) return;
        const atyp = buf[3]!;
        let host: string;
        let offset: number;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join('.');
          offset = 8;
        } else if (atyp === 0x03) {
          const dlen = buf[4]!;
          if (buf.length < 5 + dlen + 2) return;
          host = buf.subarray(5, 5 + dlen).toString('utf8');
          offset = 5 + dlen;
        } else {
          fail();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const remainder = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        connectCount += 1;
        // Route synthetic test hostname to local loopback target.
        const connectHost = host === 'socks-target.test' ? '127.0.0.1' : host;
        upstream = net.connect({ host: connectHost, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 'tunnel';
          if (remainder.length > 0) upstream?.write(remainder);
        });
        upstream.on('data', (uChunk) => client.write(uChunk));
        upstream.on('end', () => client.end());
        upstream.on('error', fail);
      }
    });
    client.on('end', () => upstream?.end());
    client.on('error', fail);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    port: addr.port,
    connectCount: () => connectCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('outbound proxy directive and URL parsing handle PROXY, SOCKS5, DIRECT, and credentials', () => {
  assert.equal(
    parseChromiumProxyDirective('PROXY 127.0.0.1:7897; SOCKS5 127.0.0.1:7898; DIRECT'),
    'http://127.0.0.1:7897',
  );
  assert.equal(parseChromiumProxyDirective('SOCKS5 127.0.0.1:1080; DIRECT'), 'socks5://127.0.0.1:1080');
  assert.equal(parseChromiumProxyDirective('DIRECT; PROXY 127.0.0.1:7897'), undefined);

  const httpTarget = parseOutboundProxyUrl('http://alice:s3cr3t@127.0.0.1:7897');
  assert.equal(httpTarget?.kind, 'http');
  assert.equal(httpTarget?.url, 'http://127.0.0.1:7897');
  assert.equal(httpTarget?.authHeader, `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`);

  const socksTarget = parseOutboundProxyUrl('socks5h://bob:pw@127.0.0.1:1080');
  assert.equal(socksTarget?.kind, 'socks5');
  assert.equal(socksTarget?.host, '127.0.0.1');
  assert.equal(socksTarget?.port, 1080);
  assert.equal(socksTarget?.username, 'bob');
  assert.equal(socksTarget?.password, 'pw');

  assert.equal(parseOutboundProxyUrl('ftp://127.0.0.1:21'), undefined);
  assert.equal(redactProxyUrl('socks5://alice:secret@127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(redactProxyUrl('http://alice:secret@127.0.0.1:7897/path'), 'http://127.0.0.1:7897');
});

test('createModelOutboundTransport supports manual redirects, HTTP proxy routing, SOCKS5 tunneling, and loopback proxy diagnostics', async (t) => {
  // 1. Direct target with 307 redirect: manual returns status + Location without following.
  const targetServer = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(307, { Location: 'https://example.invalid/elsewhere' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    targetServer.close();
    targetServer.closeAllConnections();
  });
  const targetAddr = targetServer.address();
  assert.ok(targetAddr && typeof targetAddr !== 'string');

  const directTransport = createModelOutboundTransport({
    resolveProxy: async () => 'PROXY 127.0.0.1:1',
    env: {},
    scutilOutput: '',
  });
  t.after(() => directTransport.close());

  // Loopback target bypasses proxy and preserves manual 307 response.
  const redirectRes = await directTransport.fetch(`http://127.0.0.1:${targetAddr.port}/redirect`, {
    redirect: 'manual',
  });
  assert.equal(redirectRes.status, 307);
  assert.equal(redirectRes.headers.get('location'), 'https://example.invalid/elsewhere');

  // 2. HTTP proxy routing via resolveProxy callback.
  let httpProxyHits = 0;
  const httpProxy = createServer((req, res) => {
    httpProxyHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ via: 'http-proxy', url: req.url }));
  });
  await new Promise<void>((resolve) => httpProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    httpProxy.close();
    httpProxy.closeAllConnections();
  });
  const proxyAddr = httpProxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== 'string');

  const httpProxiedTransport = createModelOutboundTransport({
    resolveProxy: async () => `PROXY 127.0.0.1:${proxyAddr.port}`,
    env: {},
    scutilOutput: '',
  });
  t.after(() => httpProxiedTransport.close());
  const proxiedRes = await httpProxiedTransport.fetch('http://model-api.test/v1/messages');
  assert.equal(proxiedRes.status, 200);
  assert.deepEqual(await proxiedRes.json(), { via: 'http-proxy', url: 'http://model-api.test/v1/messages' });
  assert.equal(httpProxyHits, 1);

  // 3. SOCKS5 proxy with username/password authentication.
  const socks5 = await startTestSocks5Server({ username: 'th', password: 'secret' });
  t.after(() => socks5.close());
  const socksTransport = createModelOutboundTransport({
    env: { HTTP_PROXY: `socks5://th:secret@127.0.0.1:${socks5.port}` },
    scutilOutput: '',
  });
  t.after(() => socksTransport.close());
  const socksRes = await socksTransport.fetch(`http://socks-target.test:${targetAddr.port}/v1/chat`);
  assert.equal(socksRes.status, 200);
  assert.deepEqual(await socksRes.json(), { ok: true, path: '/v1/chat' });
  assert.equal(socks5.connectCount(), 1);

  // 4. Stopped local loopback proxy produces structured LOCAL_PROXY_UNREACHABLE error.
  const deadPortServer = createServer();
  await new Promise<void>((resolve) => deadPortServer.listen(0, '127.0.0.1', resolve));
  const deadAddr = deadPortServer.address();
  assert.ok(deadAddr && typeof deadAddr !== 'string');
  const deadPort = deadAddr.port;
  await new Promise<void>((resolve) => deadPortServer.close(() => resolve()));

  const deadProxyTransport = createModelOutboundTransport({
    resolveProxy: async () => `PROXY 127.0.0.1:${deadPort}`,
    env: {},
    scutilOutput: '',
  });
  t.after(() => deadProxyTransport.close());
  await assert.rejects(deadProxyTransport.fetch('https://model-api.test/v1/messages'), (err: unknown) => {
    assert.equal(isLocalProxyUnreachableError(err), true);
    assert.ok(findLoopbackRefusedEndpoint(err));
    assert.match(err instanceof Error ? err.message : '', new RegExp(`127\\.0\\.0\\.1:${deadPort}`));
    return true;
  });
});

test('transient stream error classification and backoff helper enforce strict boundaries', () => {
  assert.equal(isTransientUpstreamStreamError(new Error('net::ERR_NETWORK_CHANGED')), true);
  assert.equal(isTransientUpstreamStreamError(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })), true);
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('terminated', { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) }),
    ),
    true,
  );
  assert.equal(isTransientUpstreamStreamError(new DOMException('Stream idle timeout', 'TimeoutError')), true);

  // Non-retryable categories must never match.
  assert.equal(isTransientUpstreamStreamError(new DOMException('Request timeout', 'TimeoutError')), false);
  assert.equal(isTransientUpstreamStreamError(new DOMException('Aborted', 'AbortError')), false);
  assert.equal(isTransientUpstreamStreamError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), false);
  assert.equal(
    isTransientUpstreamStreamError(Object.assign(new Error('local proxy down'), { code: 'LOCAL_PROXY_UNREACHABLE' })),
    false,
  );
  assert.equal(
    isTransientUpstreamStreamError(Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' })),
    false,
  );
  assert.equal(isTransientUpstreamStreamError(new HostError('MODEL_AUTH_FAILED')), false);
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('fetch failed', { cause: new Error('Proxy response (407) !== 200 when HTTP Tunneling') }),
    ),
    false,
  );
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('fetch failed', { cause: new Error('SOCKS5 username/password authentication failed') }),
    ),
    false,
  );
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('terminated', {
        cause: Object.assign(new Error('wrong version'), { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }),
      }),
    ),
    false,
  );
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('fetch failed', { cause: new Error('unexpected non-network failure') }),
    ),
    false,
  );
  assert.equal(
    isTransientUpstreamStreamError(
      new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
    ),
    true,
  );
  assert.equal(isTransientUpstreamStreamError(new TypeError('terminated')), true);

  assert.equal(
    computeTransientRetryDelayMs(1, () => 0.5),
    1_500,
  );
  assert.equal(
    computeTransientRetryDelayMs(2, () => 0.5),
    3_500,
  );
});

test('piProxy grants bounded single-step retry on pure mid-stream disconnect and recovers without duplicate dispatch', async (t) => {
  let upstreamCalls = 0;
  const server = createServer((_request, response) => {
    upstreamCalls += 1;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (upstreamCalls === 1) {
      response.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"working..."}}\n\n',
      );
      setTimeout(() => response.socket?.destroy(), 15);
      return;
    }
    response.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Recovered answer"}}\n\n',
    );
    response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const proxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${addr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {},
    ask: async () => ({}),
  });
  t.after(() => proxy.close());

  const reqBody = JSON.stringify({
    model: 'MiniMax-M3.1-Flash',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });

  // Attempt 1 drops mid-thinking stream.
  await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(proxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(proxy.canTransientRetry(), true);

  // Authorized retry #1 with same continuation succeeds and clears error state.
  const retryRes = await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  });
  assert.equal(retryRes.status, 200);
  const text = await retryRes.text();
  assert.match(text, /Recovered answer/);
  assert.equal(proxy.error(), undefined);
  assert.equal(proxy.canTransientRetry(), false);
  assert.equal(proxy.transientRetryCount(), 1);
  assert.equal(upstreamCalls, 2);
});

test('piProxy caps retries at step budget (2), retries incomplete client tool_use drops, and fails closed on server_tool_use', async (t) => {
  // Part A: Exhaust retry budget (initial + 2 retries = 3 drops).
  let dropCalls = 0;
  const dropServer = createServer((_req, res) => {
    dropCalls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"drop"}}\n\n',
    );
    setTimeout(() => res.socket?.destroy(), 10);
  });
  await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    dropServer.close();
    dropServer.closeAllConnections();
  });
  const dropAddr = dropServer.address();
  assert.ok(dropAddr && typeof dropAddr !== 'string');

  const dropProxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${dropAddr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {},
    ask: async () => ({}),
  });
  t.after(() => dropProxy.close());

  const reqBody = JSON.stringify({
    model: 'MiniMax-M3.1-Flash',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });

  for (let i = 0; i < 3; i += 1) {
    await fetch(dropProxy.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody,
    })
      .then((r) => r.text())
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 35));
  }

  assert.equal(dropCalls, 3);
  assert.equal(dropProxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(dropProxy.canTransientRetry(), false);
  assert.equal(dropProxy.transientRetryCount(), 2);
  assert.match(dropProxy.errorDetail()?.reason ?? '', /after 2 retries/u);

  // 4th call must be rejected by MODEL_DUPLICATE_DISPATCH.
  const fourth = await fetch(dropProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  });
  assert.equal(fourth.status, 502);
  const fourthJson = (await fourth.json()) as { error?: { code?: string } };
  assert.equal(fourthJson.error?.code, 'MODEL_DUPLICATE_DISPATCH');

  // Part B: Stream drops mid-client-side `tool_use` before completion with zero `/tool` calls ->
  // MODEL_STREAM_INTERRUPTED & bounded single-step retry authorized.
  let clientToolDropCalls = 0;
  const toolDropServer = createServer((_req, res) => {
    clientToolDropCalls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (clientToolDropCalls === 1) {
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"write_file"}}\n\n',
      );
      setTimeout(() => res.socket?.destroy(), 10);
      return;
    }
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Recovered after incomplete tool_use"}}\n\n',
    );
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => toolDropServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    toolDropServer.close();
    toolDropServer.closeAllConnections();
  });
  const toolAddr = toolDropServer.address();
  assert.ok(toolAddr && typeof toolAddr !== 'string');

  const toolProxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${toolAddr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {},
    ask: async () => ({}),
  });
  t.after(() => toolProxy.close());

  await fetch(toolProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 35));

  assert.equal(toolProxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(toolProxy.canTransientRetry(), true);

  const recoveredToolStep = await fetch(toolProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  });
  assert.equal(recoveredToolStep.status, 200);
  assert.match(await recoveredToolStep.text(), /Recovered after incomplete tool_use/);
  assert.equal(toolProxy.error(), undefined);
  assert.equal(toolProxy.transientRetryCount(), 1);

  // Part C: Remote `server_tool_use` before disconnect -> EXECUTION_UNKNOWN & zero retry allowed.
  const serverToolDropServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search"}}\n\n',
    );
    setTimeout(() => res.socket?.destroy(), 10);
  });
  await new Promise<void>((resolve) => serverToolDropServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    serverToolDropServer.close();
    serverToolDropServer.closeAllConnections();
  });
  const serverToolAddr = serverToolDropServer.address();
  assert.ok(serverToolAddr && typeof serverToolAddr !== 'string');

  const serverToolProxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${serverToolAddr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {},
    ask: async () => ({}),
  });
  t.after(() => serverToolProxy.close());

  await fetch(serverToolProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 35));

  assert.equal(serverToolProxy.error(), 'EXECUTION_UNKNOWN');
  assert.equal(serverToolProxy.canTransientRetry(), false);

  // Part D: `Stream idle timeout` during mid-stream thinking/tool_use classifies as MODEL_STREAM_INTERRUPTED + retry.
  const idleClassified = classifyPiProxyStreamFailure({
    streamStage: 'upstream_stream',
    upstreamStreamError: new DOMException('Stream idle timeout', 'TimeoutError'),
    caughtError: new DOMException('Stream idle timeout', 'TimeoutError'),
    responseDestroyed: true,
    accepted: true,
    emittedToolCall: true,
    emittedServerToolUse: false,
    stepToolDispatched: false,
    emittedVisibleText: false,
    inFlightToolCalls: 0,
    transientStepRetries: 0,
    transientRunRetries: 0,
    bytesForwarded: 43307,
  });
  assert.equal(idleClassified.providerError, 'MODEL_STREAM_INTERRUPTED');
  assert.equal(idleClassified.grantTransientRetry, true);
  assert.match(idleClassified.reason, /UPSTREAM_STREAM_INTERRUPTED \(TimeoutError\)/u);

  // Part E: Legacy callers providing only `emittedToolCall: true` (omitting new flags) remain fail-closed.
  const legacyClassified = classifyPiProxyStreamFailure({
    streamStage: 'upstream_stream',
    upstreamStreamError: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    caughtError: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    responseDestroyed: true,
    accepted: true,
    emittedToolCall: true,
    inFlightToolCalls: 0,
    transientStepRetries: 0,
    transientRunRetries: 0,
    bytesForwarded: 128,
  });
  assert.equal(legacyClassified.providerError, 'EXECUTION_UNKNOWN');
  assert.equal(legacyClassified.grantTransientRetry, false);

  // Part F: Anthropic `mcp_tool_use` server-side tool triggers onServerToolUse -> fail-closed EXECUTION_UNKNOWN.
  let sawMcpServerTool = false;
  const mcpTap = createUsageTap(
    'anthropic-messages',
    'text/event-stream',
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => {
      sawMcpServerTool = true;
    },
  );
  mcpTap.stream.write(
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"mcp_tool_use","id":"mcptoolu_1","name":"search"}}\n\n',
  );
  mcpTap.stream.end();
  assert.equal(sawMcpServerTool, true);
});

test('piProxy revokes pending transient retry when a late /tool call arrives (in-flight or throwing EXECUTION_UNKNOWN)', async (t) => {
  let upstreamCalls = 0;
  const server = createServer((_req, res) => {
    upstreamCalls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"working"}}\n\n',
    );
    setTimeout(() => res.socket?.destroy(), 10);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  let releaseInFlightTool: (() => void) | undefined;
  let toolBehavior: 'hang' | 'unknown' = 'unknown';
  const proxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${addr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'write_file', description: 'Write', inputSchema: { type: 'object', properties: {} } }],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {
      if (toolBehavior === 'unknown') {
        throw new HostError('EXECUTION_UNKNOWN');
      }
      await new Promise<void>((resolve) => {
        releaseInFlightTool = resolve;
      });
      return { ok: true };
    },
    ask: async () => ({}),
  });
  t.after(() => {
    releaseInFlightTool?.();
    proxy.close();
  });

  const reqBody = JSON.stringify({
    model: 'MiniMax-M3.1-Flash',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });

  // Case A: Stream drops -> transient retry pending -> late /tool throws EXECUTION_UNKNOWN -> retry MUST be rejected and EXECUTION_UNKNOWN preserved.
  await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(proxy.canTransientRetry(), true);

  const lateToolRes = await fetch(proxy.baseUrl + '/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'late-tool-1', name: 'write_file', input: {} }),
  });
  assert.equal(lateToolRes.status, 502);
  assert.equal(proxy.canTransientRetry(), false);
  assert.equal(proxy.error(), 'EXECUTION_UNKNOWN');

  const blockedRetry = await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  });
  assert.equal(blockedRetry.status, 502);
  assert.equal(upstreamCalls, 1);
  assert.equal(proxy.error(), 'EXECUTION_UNKNOWN');

  // Case B: Fresh proxy where late /tool is still in-flight -> retry MUST be rejected immediately.
  toolBehavior = 'hang';
  const proxy2 = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${addr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'write_file', description: 'Write', inputSchema: { type: 'object', properties: {} } }],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {
      await new Promise<void>((resolve) => {
        releaseInFlightTool = resolve;
      });
      return { ok: true };
    },
    ask: async () => ({}),
  });
  t.after(() => {
    releaseInFlightTool?.();
    proxy2.close();
  });

  await fetch(proxy2.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(proxy2.canTransientRetry(), true);

  const inFlightToolPromise = fetch(proxy2.baseUrl + '/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'late-tool-hang', name: 'write_file', input: {} }),
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(proxy2.canTransientRetry(), false);

  const blockedWhileInFlight = await fetch(proxy2.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqBody,
  });
  assert.equal(blockedWhileInFlight.status, 502);
  assert.equal(upstreamCalls, 2);
  releaseInFlightTool?.();
  await inFlightToolPromise;
});

test('piProxy transparently retries transient pre-header connect errors on accepted continuation turns', async (t) => {
  t.after(() => registerModelNetworkFetch(undefined));
  let upstreamAttempts = 0;
  registerModelNetworkFetch((async () => {
    upstreamAttempts += 1;
    if (upstreamAttempts === 1) {
      return new Response('data: {"choices":[{"delta":{"content":"step1"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (upstreamAttempts === 2) {
      throw Object.assign(new Error('socket reset before headers'), { code: 'ECONNRESET' });
    }
    return new Response('data: {"choices":[{"delta":{"content":"step2-ok"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as unknown as typeof fetch);

  const proxy = await piProxy(
    {
      connection: { baseUrl: 'https://model.example.test/v1', protocol: 'openai-chat' } as Connection,
      modelId: 'test-model',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({}),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => proxy.close());

  // Turn 1 succeeds.
  const first = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(first.status, 200);
  await first.text();

  // Tool call executes cleanly.
  const toolRes = await fetch(proxy.baseUrl + '/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'call_1', name: 'ping', input: {} }),
  });
  assert.equal(toolRes.status, 200);

  // Turn 2 fails once before headers with ECONNRESET, then retries transparently and succeeds.
  const second = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'test-model',
      stream: true,
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      ],
    }),
  });
  assert.equal(second.status, 200);
  assert.match(await second.text(), /step2-ok/);
  assert.equal(upstreamAttempts, 3);
  assert.equal(proxy.transientRetryCount(), 1);
  assert.equal(proxy.error(), undefined);
});

test('formatHostError provides dedicated EN and zh-CN copy for MODEL_STREAM_INTERRUPTED and LOCAL_PROXY_UNREACHABLE', () => {
  const enStream = formatHostError('MODEL_STREAM_INTERRUPTED', 'en');
  assert.match(enStream.message, /network change or reset/iu);
  assert.match(enStream.message, /safely retry/iu);

  const zhStream = formatHostError('MODEL_STREAM_INTERRUPTED', 'zh-CN');
  assert.match(zhStream.message, /网络连接/u);
  assert.match(zhStream.message, /直接重试/u);

  const enProxy = formatHostError('MODEL_ENDPOINT_FAILED', 'en', { reason: 'LOCAL_PROXY_UNREACHABLE' });
  assert.match(enProxy.message, /local outbound proxy/iu);

  const zhProxy = formatHostError('MODEL_ENDPOINT_FAILED', 'zh-CN', { reason: 'LOCAL_PROXY_UNREACHABLE' });
  assert.match(zhProxy.message, /本机出站代理/u);
});

test('pi.run enables auto_retry, recovers from mid-stream disconnect via auto_retry_start/auto_retry_end, and fails fast on pre-execution 503', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-pi-retry-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const capturePath = join(dir, 'settings-capture.json');
  const fakePi = join(dir, 'fake-pi');
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const cfgDir = process.env.PI_CODING_AGENT_DIR;
const modelsJson = JSON.parse(fs.readFileSync(path.join(cfgDir, 'models.json'), 'utf8'));
const settingsPath = path.join(cfgDir, 'settings.json');
const settingsJson = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null;
const captured = { autoRetryEnabled: null, settingsJson };
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry') {
    captured.autoRetryEnabled = req.enabled;
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured));
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_auto_retry', success: true }) + '\\n');
  } else if (req.type === 'set_auto_compaction' || req.type === 'set_thinking_level' || req.type === 'abort') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    const baseUrl = modelsJson.providers.tidehand.baseUrl;
    const body = JSON.stringify({ model: 'MiniMax-M3.1-Flash', stream: true, messages: [{ role: 'user', content: req.message }] });
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    let firstErr = null;
    try {
      const r1 = await fetch(baseUrl + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (!r1.ok) {
        firstErr = 'HTTP ' + r1.status;
      } else {
        await r1.text();
      }
    } catch (e) {
      firstErr = String(e);
    }
    if (firstErr) {
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: firstErr } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 20, errorMessage: firstErr }) + '\\n');
      await new Promise((r) => setTimeout(r, 25));
      const r2 = await fetch(baseUrl + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (r2.ok) {
        await r2.text();
        process.stdout.write(JSON.stringify({ type: 'auto_retry_end', success: true }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'recovered-from-pi-retry' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'end_turn' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ type: 'auto_retry_end', success: false, finalError: 'HTTP ' + r2.status }) + '\\n');
      }
    }
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  // Scenario 1: Mid-stream drop on attempt 1 -> succeeds on retry #1.
  let mode: 'drop-once' | 'reject-503' = 'drop-once';
  let hits = 0;
  const upstream = createServer((_req, res) => {
    hits += 1;
    if (mode === 'reject-503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"temporarily unavailable"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (hits === 1) {
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
      );
      setTimeout(() => res.socket?.destroy(), 15);
      return;
    }
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"recovered-from-pi-retry"}}\n\n',
    );
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== 'string');

  const processes = new ChildProcesses();
  t.after(() => processes.close());
  const pi = createPi(processes, dir, async () => fakePi);

  const retryEvents: Array<{ attempt: number; active: boolean }> = [];
  const out = await pi.run({
    connection: {
      id: '33333333-3333-4333-8333-333333333333',
      version: 1,
      name: 'MiniMax',
      kind: 'pi',
      presetId: 'minimax-cn',
      baseUrl: `http://127.0.0.1:${addr.port}`,
      protocol: 'anthropic-messages',
      authMode: 'api-key',
      poolMode: 'pooled',
      acceptTasks: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: Date.now(),
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    onRetryProgress(progress) {
      retryEvents.push({ attempt: progress.attempt, active: progress.active });
    },
    callTool: async () => {},
    ask: async () => ({}),
  });
  assert.equal(out.text, 'recovered-from-pi-retry');
  assert.equal(hits, 2);
  assert.deepEqual(retryEvents, [
    { attempt: 1, active: true },
    { attempt: 1, active: false },
  ]);
  const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
    autoRetryEnabled: boolean;
    settingsJson: { retry?: { enabled?: boolean; maxRetries?: number } };
  };
  assert.equal(captured.autoRetryEnabled, true);
  assert.equal(captured.settingsJson?.retry?.enabled, true);
  assert.equal(captured.settingsJson?.retry?.maxRetries, 2);

  // Scenario 2: Pre-execution HTTP 503 -> fails fast on auto_retry_start with unexecuted RunError.
  mode = 'reject-503';
  hits = 0;
  await assert.rejects(
    pi.run({
      connection: {
        id: '33333333-3333-4333-8333-333333333333',
        version: 1,
        name: 'MiniMax',
        kind: 'pi',
        presetId: 'minimax-cn',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        protocol: 'anthropic-messages',
        authMode: 'api-key',
        poolMode: 'pooled',
        acceptTasks: true,
        enabled: true,
        identityEpoch: 1,
        createdAt: Date.now(),
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      } as Connection,
      modelId: 'MiniMax-M3.1-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {},
      ask: async () => ({}),
    }),
    (err: unknown) => {
      assert.ok(err instanceof RunError);
      assert.equal(err.code, 'MODEL_UPSTREAM_TEMPORARY');
      assert.equal(err.outcome, 'unexecuted');
      assert.equal(err.retryable, true);
      return true;
    },
  );
  assert.equal(hits, 1);
});

test('piProxy allows post-tool and localError continuation retry after mid-thinking drop without MODEL_DUPLICATE_DISPATCH', async (t) => {
  // Part A: Post-tool continuation Turn 2 drops mid-thinking, then Pi retries Turn 2 and succeeds.
  let turn2Calls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: Array<{ role?: string }> };
      const hasToolResult = (parsed.messages ?? []).some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (!hasToolResult) {
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"ping","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
        );
        res.end();
        return;
      }
      turn2Calls += 1;
      if (turn2Calls === 1) {
        res.write('data: {"choices":[{"delta":{"reasoning_content":"analyzing tool output"}}]}\n\n');
        setTimeout(() => res.socket?.destroy(), 15);
        return;
      }
      res.write('data: {"choices":[{"delta":{"content":"post-tool-recovered"}}]}\n\ndata: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const proxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, protocol: 'openai-chat' } as Connection,
    modelId: 'test-model',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'run ping' }],
    tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => ({ ok: true }),
    ask: async () => ({}),
  });
  t.after(() => proxy.close());

  // Turn 1: model emits tool call.
  const turn1 = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'run ping' }] }),
  });
  assert.equal(turn1.status, 200);
  await turn1.text();

  // Host executes tool call_1 via /tool.
  const toolRes = await fetch(proxy.baseUrl + '/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'call_1', name: 'ping', input: {} }),
  });
  assert.equal(toolRes.status, 200);

  const turn2Body = JSON.stringify({
    model: 'test-model',
    stream: true,
    messages: [
      { role: 'user', content: 'run ping' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    ],
  });

  // Turn 2 attempt 1 drops mid-thinking.
  await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: turn2Body,
  })
    .then((r) => r.text())
    .catch(() => {});
  await proxy.waitInFlightSettled();

  assert.equal(proxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(proxy.canTransientRetry(), true);

  // Turn 2 retry must succeed (not 502 MODEL_DUPLICATE_DISPATCH).
  const turn2Retry = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: turn2Body,
  });
  assert.equal(turn2Retry.status, 200);
  assert.match(await turn2Retry.text(), /post-tool-recovered/);
  assert.equal(proxy.error(), undefined);
  assert.equal(turn2Calls, 2);

  // Part B: localError recovery turn drops mid-thinking, then retries cleanly.
  turn2Calls = 0;
  const localErrBody = JSON.stringify({
    model: 'test-model',
    stream: true,
    messages: [
      { role: 'user', content: 'run ping' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_bad', type: 'function', function: { name: 'ping', arguments: '{"bad":1}' } }],
      },
      { role: 'tool', tool_call_id: 'call_bad', content: 'Validation failed for tool "ping": invalid input' },
    ],
  });
  await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: localErrBody,
  })
    .then((r) => r.text())
    .catch(() => {});
  await proxy.waitInFlightSettled();
  assert.equal(proxy.canTransientRetry(), true);

  const localErrRetry = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: localErrBody,
  });
  assert.equal(localErrRetry.status, 200);
  assert.match(await localErrRetry.text(), /post-tool-recovered/);
});

test('piProxy blocks retry when visible text was already emitted, while keeping MODEL_STREAM_INTERRUPTED', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Partial visible answer"}}\n\n',
    );
    setTimeout(() => res.socket?.destroy(), 15);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const proxy = await piProxy({
    connection: { baseUrl: `http://127.0.0.1:${addr.port}`, protocol: 'anthropic-messages' } as Connection,
    modelId: 'MiniMax-M3.1-Flash',
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => {},
    ask: async () => ({}),
  });
  t.after(() => proxy.close());

  await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'MiniMax-M3.1-Flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
    .then((r) => r.text())
    .catch(() => {});
  await proxy.waitInFlightSettled();

  assert.equal(proxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(proxy.canTransientRetry(), false);

  // Verify usage tap detects visible text across Responses & Gemini (excluding Gemini thought) and legacy OpenAI function_call.
  let responsesText = false;
  const respTap = createUsageTap(
    'openai-responses',
    'text/event-stream',
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    () => {
      responsesText = true;
    },
  );
  respTap.stream.write('data: {"type":"response.output_text.delta","delta":"hello"}\n\n');
  assert.equal(responsesText, true);

  let geminiText = false;
  const gemTap = createUsageTap(
    'google-generative-ai',
    'text/event-stream',
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    () => {
      geminiText = true;
    },
  );
  gemTap.stream.write('data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"internal"}]}}]}\n\n');
  assert.equal(geminiText, false);
  gemTap.stream.write('data: {"candidates":[{"content":{"parts":[{"text":"visible"}]}}]}\n\n');
  assert.equal(geminiText, true);

  let legacyToolCall = false;
  const chatTap = createUsageTap(
    'openai-chat',
    'text/event-stream',
    () => {},
    undefined,
    undefined,
    undefined,
    () => {
      legacyToolCall = true;
    },
  );
  chatTap.stream.write('data: {"choices":[{"delta":{"function_call":{"name":"legacy_fn","arguments":"{}"}}}]}\n\n');
  assert.equal(legacyToolCall, true);
});

test('outbound transport respects DIRECT without scutil fallback, honors NO_PROXY, and skips cache when resolver is not ready', async (t) => {
  const scutilWithProxy = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;

  // 1. resolveProxy returning DIRECT must NOT fall back to scutil proxy.
  let resolveCalls = 0;
  const directTransport = createModelOutboundTransport({
    resolveProxy: async () => {
      resolveCalls += 1;
      return 'DIRECT';
    },
    env: {},
    scutilOutput: scutilWithProxy,
  });
  t.after(() => directTransport.close());
  assert.equal(await directTransport.resolveProxyTarget('https://api.example.test/v1/messages'), undefined);
  assert.equal(await directTransport.resolveProxyTarget('https://api.example.test/v1/messages'), undefined);
  assert.equal(resolveCalls, 1);

  // 2. NO_PROXY bypasses resolveProxy, HTTPS_PROXY, and scutil.
  let noProxyResolverCalls = 0;
  const noProxyTransport = createModelOutboundTransport({
    resolveProxy: async () => {
      noProxyResolverCalls += 1;
      return 'PROXY 127.0.0.1:7897';
    },
    env: { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '.example.test' },
    scutilOutput: scutilWithProxy,
  });
  t.after(() => noProxyTransport.close());
  assert.equal(await noProxyTransport.resolveProxyTarget('https://api.example.test/v1/messages'), undefined);
  assert.equal(noProxyResolverCalls, 0);

  // 3. isResolverReady() === false falls back to scutil without writing to 30s cache; once ready, calls resolver.
  let ready = false;
  let readyResolverCalls = 0;
  const readinessTransport = createModelOutboundTransport({
    isResolverReady: () => ready,
    resolveProxy: async () => {
      readyResolverCalls += 1;
      return 'PROXY 127.0.0.1:9999';
    },
    env: {},
    scutilOutput: scutilWithProxy,
  });
  t.after(() => readinessTransport.close());
  const beforeReady = await readinessTransport.resolveProxyTarget('https://api.example.test/v1/messages');
  assert.equal(beforeReady?.port, 7897);
  assert.equal(readyResolverCalls, 0);

  ready = true;
  const afterReady = await readinessTransport.resolveProxyTarget('https://api.example.test/v1/messages');
  assert.equal(afterReady?.port, 9999);
  assert.equal(readyResolverCalls, 1);
});

test('pre-header continuation connect exhaustion classifies as MODEL_STREAM_INTERRUPTED with retryAttempts preserved', () => {
  const classified = classifyPiProxyStreamFailure({
    streamStage: 'upstream_connect',
    caughtError: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    responseDestroyed: false,
    accepted: true,
    emittedToolCall: false,
    emittedVisibleText: false,
    inFlightToolCalls: 0,
    transientStepRetries: 2,
    transientRunRetries: 2,
    bytesForwarded: 0,
  });
  assert.equal(classified.providerError, 'MODEL_STREAM_INTERRUPTED');
  assert.equal(classified.grantTransientRetry, false);
  assert.equal(classified.retryAttempts, 2);
  assert.match(classified.reason, /UPSTREAM_CONNECT_FAILED \(ECONNRESET, after 2 retries\)/u);

  const runErrDetail = buildRunErrorDetail(
    new HostError('MODEL_STREAM_INTERRUPTED', {
      reason: classified.reason,
      protocolMessage: classified.protocolMessage,
      retryAttempts: classified.retryAttempts,
    }),
    'MODEL_STREAM_INTERRUPTED',
    { errRef: 'err/test' },
  );
  assert.equal(runErrDetail?.retryAttempts, 2);
});

test('socks5Connect rejects server-demanded userpass auth without credentials and handles IPv4-mapped IPv6 targets', async (t) => {
  // Server 1: maliciously replies 0x02 (USERPASS) even when client only offered 0x00.
  const demandingServer = net.createServer((client) => {
    client.once('data', () => {
      client.write(Buffer.from([0x05, 0x02]));
    });
  });
  await new Promise<void>((resolve) => demandingServer.listen(0, '127.0.0.1', resolve));
  t.after(() => demandingServer.close());
  const demandingAddr = demandingServer.address();
  assert.ok(demandingAddr && typeof demandingAddr !== 'string');

  await assert.rejects(
    socks5Connect({
      proxyHost: '127.0.0.1',
      proxyPort: demandingAddr.port,
      targetHost: 'example.com',
      targetPort: 443,
    }),
    /without credentials/iu,
  );

  // Server 2: verifies IPv4-mapped IPv6 target (`::ffff:127.0.0.1`) encodes cleanly as 16-byte ATYP=0x04.
  let capturedAtyp: number | undefined;
  let capturedAddrBytes: Buffer | undefined;
  const ipv6CheckServer = net.createServer((client) => {
    let stage = 0;
    client.on('data', (chunk) => {
      if (stage === 0) {
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 1) {
        stage = 2;
        capturedAtyp = chunk[3];
        capturedAddrBytes = Buffer.from(chunk.subarray(4, 20));
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      }
    });
  });
  await new Promise<void>((resolve) => ipv6CheckServer.listen(0, '127.0.0.1', resolve));
  t.after(() => ipv6CheckServer.close());
  const ipv6Addr = ipv6CheckServer.address();
  assert.ok(ipv6Addr && typeof ipv6Addr !== 'string');

  const sock = await socks5Connect({
    proxyHost: '127.0.0.1',
    proxyPort: ipv6Addr.port,
    targetHost: '::ffff:127.0.0.1',
    targetPort: 443,
  });
  sock.destroy();
  assert.equal(capturedAtyp, 0x04);
  assert.equal(capturedAddrBytes?.toString('hex'), '00000000000000000000ffff7f000001');
});
