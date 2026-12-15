import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, RunUsage } from '../../shared/host';
import {
  CACHE_EXPIRY_COMPACTION_MIN_TTL_MS,
  CACHE_EXPIRY_FIRE_AT_TTL_SHARE,
  CACHE_EXPIRY_LATE_LIMIT_MS,
  CacheExpiryCompactionScheduler,
  cacheExpiryMinTokens,
  resolveObservedCacheTtlMs,
} from '../domains/cache-expiry-compaction';
import { openWorkspace } from '../storage/sqlite';
import { normalizeAnthropicUsage } from '../usage/normalize';
import {
  cacheCompatRouteKey,
  classifyCacheOptionRejection,
  createCacheCompatPort,
  EXPLICIT_CACHE_REJECTION_TTL_MS,
  OPAQUE_CACHE_REJECTION_TTL_MS,
  readPromptCachePreferences,
  savePromptCachePreferences,
} from './cache-compat';
import { piProxy } from './pi-proxy';
import type { Connection } from './types';

test('PR 3: classifyCacheOptionRejection distinguishes explicit cache/TTL rejections, opaque 400s, and unrelated business errors', () => {
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"message":"Unsupported parameter(s): prompt_cache_key"}}'),
    { scope: 'prompt_cache', evidence: 'explicit' },
  );
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"code":"UNKNOWN_FIELD","data":{"field":"prompt_cache_retention"}}}'),
    { scope: 'prompt_cache', evidence: 'explicit' },
  );
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"message":"extended-cache-ttl is not supported on this endpoint"}}'),
    { scope: 'extended_ttl', evidence: 'explicit' },
  );
  assert.deepEqual(classifyCacheOptionRejection(400, '{"error":{"message":"Bad request"}}'), {
    scope: 'any',
    evidence: 'opaque',
  });
  // Unrelated business/auth/overflow 400s must NEVER trigger cache stripping or negative memory
  assert.equal(
    classifyCacheOptionRejection(
      400,
      '{"error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens"}}',
    ),
    undefined,
  );
  assert.equal(
    classifyCacheOptionRejection(400, '{"error":{"param":"temperature","message":"invalid value for temperature"}}'),
    undefined,
  );
  assert.equal(classifyCacheOptionRejection(500, 'Internal Server Error'), undefined);
});

test('PR 3: route-level negative cache persists explicit (7d) and opaque (1d) rejections, expires cleanly, and prevents repeat 400 RTTs in piProxy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p3-cache-compat-'));
  const store = openWorkspace(dir);
  const compat = createCacheCompatPort(store);

  const recorded: Array<{ headers: IncomingHttpHeaders; body: Data }> = [];
  const mockUpstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
      recorded.push({ headers: req.headers, body });

      if (req.url?.endsWith('/chat/completions')) {
        if ('prompt_cache_key' in body) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":{"message":"Unsupported parameter(s): prompt_cache_key"}}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          '{"id":"c1","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}',
        );
        return;
      }

      if (req.url?.endsWith('/v1/messages')) {
        // Reject 1h TTL on Anthropic, accept 5m ephemeral + native web_search!
        const has1h = JSON.stringify(body).includes('"ttl":"1h"');
        if (has1h) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":{"message":"ttl 1h is not supported on this gateway"}}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'm1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: 100,
              output_tokens: 12,
              cache_creation_input_tokens: 800,
              cache_creation: { ephemeral_5m_input_tokens: 800, ephemeral_1h_input_tokens: 0 },
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockUpstream.address();
  assert.ok(addr && typeof addr !== 'string');
  const upstreamBase = `http://127.0.0.1:${addr.port}`;

  try {
    // 1) OpenAI Chat route: Turn 1 hits 400 -> retries without prompt_cache_key -> learns 7d explicit block;
    //    Turn 2 skips prompt_cache_key upfront with ZERO 400 RTT!
    const chatConn: Connection = {
      id: 'conn-openai-compat',
      version: 1,
      name: 'Legacy Compat',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: upstreamBase,
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const runChatTurn = async () => {
      const proxy = await piProxy({
        connection: chatConn,
        modelId: 'gpt-compat',
        protocol: 'openai-chat',
        credentials: { apiKey: 'k' },
        messages: [
          { role: 'system', content: 'System' },
          { role: 'user', content: 'Hello' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        promptCacheKey: 'th_chat_key_1',
        cacheCompat: compat,
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        async callTool() {
          return {};
        },
        async ask() {
          return {};
        },
      });
      try {
        const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-compat', stream: true, messages: [] }),
        });
        assert.equal(res.status, 200);
        await res.text();
      } finally {
        proxy.close();
      }
    };

    await runChatTurn();
    assert.equal(recorded.length, 2, 'Turn 1 should retry once after 400');
    assert.equal(recorded[0]!.body.prompt_cache_key, 'th_chat_key_1');
    assert.equal(Object.hasOwn(recorded[1]!.body, 'prompt_cache_key'), false);
    assert.deepEqual(recorded[1]!.body.stream_options, { include_usage: true }, 'must keep stream_options intact');

    await runChatTurn();
    assert.equal(recorded.length, 3, 'Turn 2 must skip prompt_cache_key upfront with zero 400 retry');
    assert.equal(Object.hasOwn(recorded[2]!.body, 'prompt_cache_key'), false);

    // Verify 7-day explicit TTL expiry
    const chatRouteKey = cacheCompatRouteKey({
      connectionId: chatConn.id,
      destination: upstreamBase,
      protocol: 'openai-chat',
      modelId: 'gpt-compat',
    });
    assert.equal(compat.readPolicy(chatRouteKey, Date.now()).allowPromptCache, false);
    assert.equal(
      compat.readPolicy(chatRouteKey, Date.now() + EXPLICIT_CACHE_REJECTION_TTL_MS + 1000).allowPromptCache,
      true,
    );

    // Verify opaque rejection expires after 1 day
    const opaqueKey = 'opaque-route-key';
    const t0 = 1_700_000_000_000;
    compat.recordRejection(opaqueKey, 'prompt_cache', 'opaque', t0);
    assert.equal(compat.readPolicy(opaqueKey, t0 + OPAQUE_CACHE_REJECTION_TTL_MS - 1000).allowPromptCache, false);
    assert.equal(compat.readPolicy(opaqueKey, t0 + OPAQUE_CACHE_REJECTION_TTL_MS + 1000).allowPromptCache, true);

    // 2) Anthropic 1h -> 5m stepped downgrade preserves 5m caching & native web_search, learns extended_ttl block
    const anthConn: Connection = {
      id: 'conn-anth-ttl',
      version: 1,
      name: 'Anthropic TTL Test',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: upstreamBase,
      presetId: 'anthropic-api',
      protocol: 'anthropic-messages',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const runAnthTurn = async () => {
      const proxy = await piProxy({
        connection: anthConn,
        modelId: 'claude-sonnet-4-5',
        protocol: 'anthropic-messages',
        allowWebSearch: true,
        promptCacheTtl: '1h',
        cacheCompat: compat,
        credentials: { apiKey: 'k' },
        messages: [
          { role: 'system', content: 'Stable sys' },
          { role: 'user', content: 'Ask' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        async callTool() {
          return {};
        },
        async ask() {
          return {};
        },
      });
      try {
        const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1024, messages: [] }),
        });
        assert.equal(res.status, 200);
        await res.text();
        return proxy.usage();
      } finally {
        proxy.close();
      }
    };

    const usage1 = await runAnthTurn();
    assert.equal(recorded.length, 5, 'Turn 1 steps down 1h -> 5m in one retry');
    assert.equal(recorded[3]!.headers['anthropic-beta'], 'extended-cache-ttl-2025-04-11');
    assert.equal(recorded[4]!.headers['anthropic-beta'], undefined);
    assert.ok(Array.isArray(recorded[4]!.body.tools) && recorded[4]!.body.tools.length === 1);
    assert.equal(usage1?.cacheWrite5mTokens, 800);

    // Turn 2 directly uses 5m ephemeral without attempting 1h!
    await runAnthTurn();
    assert.equal(recorded.length, 6, 'Turn 2 must go straight to 5m with zero 400 retry');
    assert.equal(recorded[5]!.headers['anthropic-beta'], undefined);
    assert.equal(JSON.stringify(recorded[5]!.body).includes('"type":"ephemeral"'), true);

    // 3) Preferences persistence defaults & updates
    assert.deepEqual(readPromptCachePreferences(store), { ttl: '5m', expiryCompactionEnabled: true });
    assert.deepEqual(savePromptCachePreferences(store, { ttl: '1h', expiryCompactionEnabled: false }), {
      ttl: '1h',
      expiryCompactionEnabled: false,
    });
    assert.deepEqual(readPromptCachePreferences(store), { ttl: '1h', expiryCompactionEnabled: false });
  } finally {
    mockUpstream.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 3: normalizeAnthropicUsage parses 5m/1h cache_creation tokens and CacheExpiryCompactionScheduler fires only on verified 1h warm caches', () => {
  const usage1h = normalizeAnthropicUsage({
    input_tokens: 50,
    output_tokens: 20,
    cache_creation_input_tokens: 150_000,
    cache_creation: { ephemeral_1h_input_tokens: 150_000, ephemeral_5m_input_tokens: 0 },
  });
  assert.equal(usage1h?.cacheWrite1hTokens, 150_000);
  assert.equal(usage1h?.cacheWrite5mTokens, undefined);
  assert.equal(resolveObservedCacheTtlMs(usage1h), CACHE_EXPIRY_COMPACTION_MIN_TTL_MS);

  const usage5m = normalizeAnthropicUsage({
    input_tokens: 50,
    output_tokens: 20,
    cache_creation_input_tokens: 10_000,
    cache_creation: { ephemeral_5m_input_tokens: 10_000 },
  });
  assert.equal(usage5m?.cacheWrite5mTokens, 10_000);
  assert.equal(resolveObservedCacheTtlMs(usage5m), 5 * 60_000);

  // Threshold scales cleanly for 200k, 500k soft-cap, and 1M extended windows
  assert.equal(cacheExpiryMinTokens(200_000), 130_000);
  assert.equal(cacheExpiryMinTokens(500_000), 325_000);
  assert.equal(cacheExpiryMinTokens(1_000_000), 500_000);

  // Fake clock & timer driver
  let now = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delayMs: number }>();
  const compacted: Array<{ botId: string; sessionId: string }> = [];
  let busy = false;
  let usedTokens = 140_000;

  const scheduler = new CacheExpiryCompactionScheduler({
    enabled: () => true,
    isSessionBusy: () => busy,
    getSessionBudget: () => ({ usedTokens, windowTokens: 200_000 }),
    onCompact: (botId, sessionId) => compacted.push({ botId, sessionId }),
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delayMs: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  // 1) 5m session never arms a pre-expiry compaction timer
  scheduler.observeUsage('s-5m', usage5m);
  scheduler.sessionIdle('b1', 's-5m');
  assert.equal(timers.size, 0);

  // 2) Verified 1h session arms timer at 90% TTL (54 minutes) and fires on time
  scheduler.observeUsage('s-1h', usage1h as RunUsage);
  scheduler.sessionIdle('b1', 's-1h');
  assert.equal(timers.size, 1);
  const [firstId, firstTimer] = [...timers.entries()][0]!;
  assert.equal(firstTimer.delayMs, Math.round(CACHE_EXPIRY_COMPACTION_MIN_TTL_MS * CACHE_EXPIRY_FIRE_AT_TTL_SHARE));
  now += firstTimer.delayMs + 1_000;
  timers.delete(firstId);
  firstTimer.fn();
  assert.deepEqual(compacted, [{ botId: 'b1', sessionId: 's-1h' }]);

  // 3) Host sleep past LATE_LIMIT_MS (>60s) aborts cold-cache compaction
  scheduler.sessionIdle('b1', 's-1h');
  const [secondId, secondTimer] = [...timers.entries()][0]!;
  now += secondTimer.delayMs + CACHE_EXPIRY_LATE_LIMIT_MS + 5_000;
  timers.delete(secondId);
  secondTimer.fn();
  assert.equal(compacted.length, 1, 'must NOT compact when timer fired late after host sleep');

  // 4) New turn cancels pending timer cleanly
  scheduler.sessionIdle('b1', 's-1h');
  assert.equal(timers.size, 1);
  scheduler.beginTurn('s-1h');
  assert.equal(timers.size, 0);

  // 5) Below token floor or busy session does not trigger compaction
  usedTokens = 50_000;
  scheduler.sessionIdle('b1', 's-1h');
  const [thirdId, thirdTimer] = [...timers.entries()][0]!;
  now += thirdTimer.delayMs;
  timers.delete(thirdId);
  thirdTimer.fn();
  assert.equal(compacted.length, 1);

  usedTokens = 150_000;
  busy = true;
  scheduler.sessionIdle('b1', 's-1h');
  const [fourthId, fourthTimer] = [...timers.entries()][0]!;
  now += fourthTimer.delayMs;
  timers.delete(fourthId);
  fourthTimer.fn();
  assert.equal(compacted.length, 1);

  scheduler.dispose();
});
