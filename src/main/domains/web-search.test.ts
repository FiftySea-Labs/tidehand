import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Data } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from '../runtime/runs';
import { createDomains } from './index';
import { assertPublicUrl, isCloudMetadataIp, isPrivateOrReservedIp } from './net-guard';
import { executeWebFetch, htmlToMarkdown } from './web-fetch';
import { createWebSearch } from './web-search';
import { dispatch } from '../models/dispatch';
import { modelSupportsTools, TABLE } from '../models/routes';
import { resolveNativeApiWebSearchTool } from '../models/web-search-native';
import type { Connection, Kind, Model, Runtime, RuntimeInput } from '../models/types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function memorySecrets() {
  const map = new Map<string, string>();
  return {
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
    async remove(id: string) {
      map.delete(id);
    },
  };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('Net Guard & SSRF Defense', () => {
  it('blocks private, loopback, metadata, NAT64, IPv4-mapped IPv6, and local hostnames', async () => {
    assert.equal(isCloudMetadataIp('169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('::ffff:169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('fd00:ec2::254'), true);
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(isPrivateOrReservedIp('172.16.4.1'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.1'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('64:ff9b::10.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

    for (const blocked of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com/secret',
      'http://127.0.0.1:8080/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:3000/',
      'http://internal.local/api',
      'http://db.internal/health',
    ]) {
      await assert.rejects(
        () => assertPublicUrl(blocked, { lookupImpl: publicLookup }),
        (err: unknown) =>
          err instanceof HostError && (err.code === 'WEB_SSRF_BLOCKED' || err.code === 'WEB_URL_BLOCKED'),
        `Expected ${blocked} to be blocked`,
      );
    }

    // DNS rebinding to private IP must be blocked.
    await assert.rejects(
      () =>
        assertPublicUrl('https://rebind.example.com/', {
          lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      { code: 'WEB_SSRF_BLOCKED' },
    );

    // Loopback allowed ONLY when explicitly opted in (SearXNG), while metadata remains blocked.
    const localSearx = await assertPublicUrl('http://127.0.0.1:8080/search', {
      allowLoopback: true,
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.equal(localSearx.hostname, '127.0.0.1');
    await assert.rejects(
      () => assertPublicUrl('http://169.254.169.254/', { allowLoopback: true, lookupImpl: publicLookup }),
      { code: 'WEB_SSRF_BLOCKED' },
    );
  });
});

describe('Web Fetch Tool', () => {
  it('converts HTML to clean Markdown, strips scripts and unsafe links, blocks SSRF redirects, and paginates', async () => {
    const html = `<!doctype html><html><head><title>TideHand &amp; Docs</title><style>.x{color:red}</style></head>
      <body>
        <script>alert("xss")</script>
        <h1>Hello World</h1>
        <p>Visit <a href="/guide">Guide</a> or <a href="javascript:evil()">Bad</a>.</p>
        <ul><li>Item A</li><li>Item B</li></ul>
        <pre><code>const x = 1;</code></pre>
      </body></html>`;

    const converted = htmlToMarkdown(html, 'https://example.com/start');
    assert.equal(converted.title, 'TideHand & Docs');
    assert.match(converted.markdown, /# Hello World/);
    assert.match(converted.markdown, /\[Guide\]\(https:\/\/example\.com\/guide\)/);
    assert.doesNotMatch(converted.markdown, /javascript:/);
    assert.doesNotMatch(converted.markdown, /alert\("xss"\)/);
    assert.match(converted.markdown, /const x = 1;/);

    const res = await executeWebFetch(
      { url: 'https://example.com/start', maxChars: 500 },
      new AbortController().signal,
      {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      },
    );
    assert.equal(res.title, 'TideHand & Docs');
    assert.equal(res.finalUrl, 'https://example.com/start');
    assert.equal(res.hasMore, false);

    // Cross-hop redirect to private IP must be blocked.
    await assert.rejects(
      () =>
        executeWebFetch({ url: 'https://example.com/redirect' }, new AbortController().signal, {
          lookupImpl: publicLookup,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://169.254.169.254/latest/meta-data/' },
            }),
        }),
      { code: 'WEB_SSRF_BLOCKED' },
    );
  });
});

describe('Unified Web Search Service', () => {
  it('reuses DeepSeek official /v1/tools/search first in auto mode, then falls back to Exa keyless MCP and Codex delegate', async () => {
    const dir = makeTempDir('tidehand-web-search-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      await secrets.set('ds-secret', JSON.stringify({ apiKey: 'sk-ds-test-key' }));
      store.put(TABLE.connection, {
        id: 'conn-ds',
        version: 1,
        name: 'DeepSeek',
        kind: 'pi',
        presetId: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        protocol: 'openai-chat',
        secretId: 'ds-secret',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });

      const seenUrls: string[] = [];
      let deepSeekStatus = 200;
      let exaStatus = 200;
      let codexCalled = 0;

      const ws = createWebSearch(store, secrets, {
        lookupImpl: publicLookup,
        fetchImpl: async (input) => {
          const url = String(input);
          seenUrls.push(url);
          if (url.startsWith('https://api.deepseek.com/v1/tools/search')) {
            if (deepSeekStatus !== 200) return new Response('not enabled', { status: deepSeekStatus });
            return new Response(
              JSON.stringify({
                results: [{ title: 'DeepSeek News', url: 'https://deepseek.com/news', snippet: 'Latest release info' }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === 'https://mcp.exa.ai/mcp') {
            if (exaStatus !== 200) return new Response('rate limited', { status: exaStatus });
            return new Response(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: 'Title: Exa Hit\nURL: https://exa.ai/blog\nPublished: 2026-11-29\nHighlights:\nFresh search snippet',
                    },
                  ],
                },
              })}\n\n`,
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          }
          return new Response('not found', { status: 404 });
        },
        codexSearchDelegate: async (query) => {
          codexCalled++;
          return {
            query,
            provider: 'codex',
            answer: 'Codex live summary',
            results: [{ title: 'Codex Source', url: 'https://openai.com', snippet: '' }],
          };
        },
      });

      // 1. DeepSeek search succeeds first.
      const res1 = await ws.executeTool({ query: 'latest DeepSeek release' }, new AbortController().signal);
      assert.equal(res1.provider, 'deepseek');
      assert.equal((res1.results as Data[]).length, 1);

      // 2. When DeepSeek /v1/tools/search returns 404, auto mode transparently falls back to Exa keyless MCP.
      deepSeekStatus = 404;
      const res2 = await ws.executeTool({ query: 'TideHand search test' }, new AbortController().signal);
      assert.equal(res2.provider, 'exa_keyless');
      assert.equal((res2.results as Data[])[0]!.url, 'https://exa.ai/blog');
      assert.equal((res2.results as Data[])[0]!.snippet, 'Fresh search snippet');
      assert.equal((res2.results as Data[])[0]!.publishedAt, '2026-11-29');

      // 3. When Exa also fails and an authenticated Codex connection exists, Codex side delegate handles it.
      store.put(TABLE.connection, {
        id: 'conn-codex',
        version: 1,
        name: 'Codex',
        kind: 'codex',
        accountFingerprint: 'fp-codex',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });
      exaStatus = 429;
      const res3 = await ws.executeTool({ query: 'fallback to codex' }, new AbortController().signal);
      assert.equal(res3.provider, 'codex');
      assert.equal(codexCalled, 1);
      assert.ok(seenUrls.includes('https://api.deepseek.com/v1/tools/search'));
      assert.ok(seenUrls.includes('https://mcp.exa.ai/mcp'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors BYO provider settings without leaking keys and never silently falls back on BYO errors', async () => {
    const dir = makeTempDir('tidehand-web-search-byo-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      let tavilyStatus = 200;
      const ws = createWebSearch(store, secrets, {
        lookupImpl: publicLookup,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url === 'https://api.tavily.com/search') {
            if (tavilyStatus !== 200) return new Response('bad key', { status: tavilyStatus });
            const parsed = JSON.parse(String(init?.body ?? '{}')) as Data;
            assert.equal(parsed.api_key, 'tvly-secret-123');
            return new Response(
              JSON.stringify({
                answer: 'Sunny 24C',
                results: [{ title: 'Weather', url: 'https://weather.example.com', content: 'Clear skies' }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          throw new Error(`Unexpected fallback fetch to ${url}`);
        },
      });

      const saved = (await ws.handlers['webSearch.saveSettings']({
        provider: 'tavily',
        apiKey: 'tvly-secret-123',
      })) as Data;
      assert.equal(saved.provider, 'tavily');
      assert.equal(saved.hasApiKey, true);
      assert.equal(JSON.stringify(saved).includes('tvly-secret-123'), false);

      const okRes = await ws.executeTool({ query: 'weather today', limit: 3 }, new AbortController().signal);
      assert.equal(okRes.provider, 'tavily');
      assert.equal(okRes.answer, 'Sunny 24C');

      // Explicit BYO failure must throw WEB_SEARCH_AUTH_FAILED and NOT fall back to Exa/Codex.
      tavilyStatus = 401;
      await assert.rejects(() => ws.executeTool({ query: 'weather today' }, new AbortController().signal), {
        code: 'WEB_SEARCH_AUTH_FAILED',
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Foundational Web Search Integration Across Runtimes & Pi DeepSeek', () => {
  it('enables web search by default for BOT/Task runs, unlocks tools on Pi DeepSeek presets, and deduplicates web_search on native runtimes', async () => {
    const dir = makeTempDir('tidehand-web-integration-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, secrets, undefined, { root: dir });

      // 1. BOT & Task runs enable web search by default with zero toggles.
      const bot = domains.handlers['bots.save']({
        name: 'General Assistant',
        role: 'Helpful assistant',
      }) as { id: string };
      const session = domains.handlers['conversations.create']({ botId: bot.id, title: 'Chat' }) as { id: string };
      const sent = domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        text: 'What happened today?',
        requestId: 'req-web-default-1',
      }) as { runId: string };
      const botRun = runtime.runs.get(sent.runId)!;
      const botPrepared = await domains.prepare(botRun);
      assert.equal(botPrepared.metadata?.allowWebSearch, true);
      assert.ok((botPrepared.tools ?? []).some((t) => t.name === 'web_search'));
      assert.ok(((botPrepared.metadata?.deferredToolNames as string[]) ?? []).includes('web_fetch'));

      // 2. DeepSeek Pi connection supports tools even when legacy catalog row has tools: false.
      const dsConn: Connection = {
        id: 'conn-ds-1',
        version: 1,
        name: 'DeepSeek',
        kind: 'pi',
        presetId: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        protocol: 'openai-chat',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      };
      const dsModel: Model = {
        id: 'model-ds-1',
        connectionId: dsConn.id,
        identityEpoch: 1,
        modelId: 'deepseek-flash',
        modelKey: 'deepseek/deepseek-flash',
        name: 'DeepSeek V4.1 Flash',
        source: 'catalog',
        available: true,
        verified: true,
        configured: true,
        tools: false,
        efforts: ['low', 'high'],
      };
      store.put(TABLE.connection, dsConn);
      store.put(TABLE.model, dsModel);
      assert.equal(modelSupportsTools(dsConn, dsModel), true);

      // Unknown custom local endpoint still requires explicit tools flag.
      const unknownLocal: Connection = {
        ...dsConn,
        id: 'conn-local-unknown',
        presetId: undefined,
        baseUrl: 'http://127.0.0.1:9999/v1',
      };
      assert.equal(modelSupportsTools(unknownLocal, { ...dsModel, connectionId: unknownLocal.id }), false);

      // 3. Dispatch to DeepSeek Pi delivers BOTH web_search and web_fetch + allowWebSearch: true.
      const capturedInputs: Array<{ kind: Kind; input: RuntimeInput }> = [];
      const stubRuntime = (kind: Kind): Runtime => ({
        tools: true,
        async run(input) {
          capturedInputs.push({ kind, input });
          input.sent();
          input.accepted();
          input.delta('ok');
          return { text: 'ok' };
        },
      });
      const runtimes: Record<Kind, Runtime> = {
        codex: stubRuntime('codex'),
        pi: stubRuntime('pi'),
        opencode: stubRuntime('opencode'),
        claude: stubRuntime('claude'),
        antigravity: stubRuntime('antigravity'),
        'acp-plugin': stubRuntime('acp-plugin'),
      };

      const makeExec = (selection: { kind: 'direct'; connectionId: string; modelId: string }) => ({
        run: botRun,
        prepared: { ...botPrepared, selection },
        signal: new AbortController().signal,
        attempt: () => 'att-web',
        phase() {},
        delta() {},
        ask: async () => ({ decision: 'allow' }),
        callTool: async () => ({}),
      });

      await dispatch(
        store,
        secrets,
        runtimes,
        makeExec({ kind: 'direct', connectionId: dsConn.id, modelId: dsModel.modelId }),
      );
      const piCall = capturedInputs.at(-1)!;
      assert.equal(piCall.kind, 'pi');
      assert.equal(piCall.input.allowWebSearch, true);
      assert.ok(piCall.input.tools.some((t) => t.name === 'web_search'));
      assert.ok(piCall.input.tools.some((t) => t.name === 'tool_call'));

      // 4. Dispatch to Codex (native search runtime) in auto mode strips duplicate web_search but keeps web_fetch.
      const codexConn: Connection = {
        id: 'conn-codex-1',
        version: 1,
        name: 'Codex',
        kind: 'codex',
        accountFingerprint: 'fp-1',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      };
      const codexModel: Model = {
        id: 'model-codex-1',
        connectionId: codexConn.id,
        identityEpoch: 1,
        modelId: 'gpt-6.2-sol',
        modelKey: 'openai/gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        source: 'catalog',
        available: true,
        verified: true,
        configured: true,
        tools: true,
        efforts: [],
      };
      store.put(TABLE.connection, codexConn);
      store.put(TABLE.model, codexModel);

      await dispatch(
        store,
        secrets,
        runtimes,
        makeExec({ kind: 'direct', connectionId: codexConn.id, modelId: codexModel.modelId }),
      );
      const codexCall = capturedInputs.at(-1)!;
      assert.equal(codexCall.kind, 'codex');
      assert.equal(codexCall.input.allowWebSearch, true);
      assert.equal(
        codexCall.input.tools.some((t) => t.name === 'web_search'),
        false,
      );
      assert.ok(codexCall.input.tools.some((t) => t.name === 'tool_call'));

      // 5. Native API tool descriptors resolve for official OpenAI Responses and Anthropic Messages.
      assert.deepEqual(
        resolveNativeApiWebSearchTool(
          { ...dsConn, presetId: 'openai-api', baseUrl: 'https://api.openai.com/v1' },
          'openai-responses',
        ),
        { type: 'web_search' },
      );
      assert.deepEqual(
        resolveNativeApiWebSearchTool(
          { ...dsConn, presetId: 'anthropic-api', baseUrl: 'https://api.anthropic.com' },
          'anthropic-messages',
        ),
        { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
