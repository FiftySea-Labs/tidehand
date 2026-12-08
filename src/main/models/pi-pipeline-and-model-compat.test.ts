import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { providerPreset } from '../../shared/provider-presets';
import { normalizeGenericUsage } from '../../shared/usage-normalize';
import type { Data } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { normalizeChatGptResponsesRequest } from './chatgpt-siwc-adapter';
import { applyAnthropicCompat, applyOpenAiChatCompat, parseRetryAfterMs, resolveProviderCompat } from './model-compat';
import { createPi } from './pi';
import { piProxy } from './pi-proxy';
import { ChildProcesses } from './process';
import { registerModelNetworkFetch } from './proxy-env';
import { resolve, TABLE } from './routes';
import type { Connection, Model } from './types';

test('pi.ts runs resume_owned with --session-dir/--session-id, compact sentinel prompt, compat/thinkingLevelMap, and accumulates fallbackUsage without double-subtracting cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-phase2-pi-'));
  const capturePath = join(dir, 'captured.json');
  const fakePi = join(dir, 'fake-pi');

  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const modelsJson = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
const record = { argv: process.argv.slice(2), modelsJson, prompts: [] };
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    record.prompts.push(req.message);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(record));
    // Hit the local proxy once so proxy.started() becomes true
    const baseUrl = modelsJson.providers.tidehand.baseUrl;
    await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-reasoner', messages: [{ role: 'user', content: req.message }], stream: false }),
    });
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: { input: 500, output: 100, cacheRead: 400, cacheWrite: 50 } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 0 } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  try {
    const pi = createPi(new ChildProcesses(), dir, async () => fakePi);
    const connId = '11111111-1111-4111-8111-111111111111';
    const handle = '22222222-2222-4222-8222-222222222222';
    const out = await pi.run({
      connection: {
        id: connId,
        version: 1,
        name: 'DeepSeek',
        kind: 'pi',
        presetId: 'deepseek',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-chat',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      credentials: { apiKey: 'sk-ds' },
      modelId: 'deepseek-reasoner',
      protocol: 'openai-chat',
      effort: 'xhigh',
      sessionMode: 'resume_owned',
      handle,
      messages: [
        { role: 'user', content: 'turn 1 huge message' },
        { role: 'assistant', content: 'turn 1 reply' },
        { role: 'user', content: 'turn 2 question' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    assert.equal(out.text, 'ok');
    assert.equal(out.handle, handle);
    assert.equal(out.usage?.inputTokens, 700);
    assert.equal(out.usage?.outputTokens, 150);
    assert.equal(out.usage?.cacheReadTokens, 500);

    const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      argv: string[];
      modelsJson: { providers: { tidehand: { models: Array<Data> } } };
      prompts: string[];
    };
    assert.equal(captured.argv.includes('--no-session'), false);
    assert.ok(captured.argv.includes('--session-dir'));
    assert.ok(captured.argv.includes('--session-id'));
    assert.equal(captured.argv[captured.argv.indexOf('--session-id') + 1], handle);
    assert.deepEqual(captured.prompts, ['[tidehand-turn]']);

    const modelEntry = captured.modelsJson.providers.tidehand.models[0]!;
    assert.deepEqual(modelEntry.input, ['text', 'image']);
    assert.equal(modelEntry.contextWindow, 128_000);
    assert.equal(modelEntry.maxTokens, 16_384);
    assert.equal((modelEntry.compat as Data).maxTokensField, 'max_tokens');
    assert.equal((modelEntry.compat as Data).requiresReasoningContentOnAssistantMessages, true);
    assert.equal((modelEntry.thinkingLevelMap as Data).xhigh, 'xhigh');
  } finally {
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openai-responses preserves include reasoning.encrypted_content, recovers from missing rs_* 404, and SIWC strips max_output_tokens/temperature', async () => {
  // 1. SIWC adapter strips max_output_tokens, temperature, top_p
  const siwcNorm = normalizeChatGptResponsesRequest({
    payload: {
      model: 'gpt-5.4',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      max_output_tokens: 4096,
      temperature: 0.7,
      top_p: 0.9,
      prompt_cache_retention: '24h',
    },
    messages: [{ role: 'user', content: 'hi' }],
    incomingHeaders: {},
  });
  assert.equal('max_output_tokens' in siwcNorm.body, false);
  assert.equal('temperature' in siwcNorm.body, false);
  assert.equal('top_p' in siwcNorm.body, false);
  assert.equal('prompt_cache_retention' in siwcNorm.body, false);

  // 2. Non-SIWC Responses preserves include + tool_choice and recovers from rs_* 404
  const seenBodies: Data[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    seenBodies.push(parsed);
    if (seenBodies.length === 1) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: "Item with id 'rs_stale_99' not found. Items are not persisted when store is set to false.",
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'resp_2', output: [], usage: { input_tokens: 20, output_tokens: 5 } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: {
      id: 'conn-openai',
      version: 1,
      name: 'OpenAI',
      kind: 'pi',
      presetId: 'openai-api',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-responses',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    credentials: { apiKey: 'sk-oai' },
    modelId: 'gpt-5.4',
    protocol: 'openai-responses',
    sessionMode: 'new_ephemeral',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.4',
        stream: false,
        tool_choice: 'auto',
        input: [
          { type: 'reasoning', id: 'rs_stale_99', summary: [] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[tidehand-turn]' }] },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(seenBodies.length, 2);
    assert.deepEqual(seenBodies[0]?.include, ['reasoning.encrypted_content']);
    assert.equal(seenBodies[0]?.tool_choice, 'auto');
    const retryInput = Array.isArray(seenBodies[1]?.input) ? (seenBodies[1].input as Data[]) : [];
    assert.equal(
      retryInput.some((item) => item.type === 'reasoning'),
      false,
    );
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('model-compat transforms Mistral/DeepSeek/Qwen/Zhipu/MiniMax/Anthropic payloads, merges anthropic-beta, and omits empty Anthropic text block', async () => {
  // Unit assertions on resolveProviderCompat + applyOpenAiChatCompat + applyAnthropicCompat
  const mistral = resolveProviderCompat({
    presetId: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    modelId: 'mistral-large-latest',
    protocol: 'openai-chat',
  });
  const mistralPayload = applyOpenAiChatCompat({ max_completion_tokens: 2048, messages: [] }, mistral);
  assert.equal(mistralPayload.max_tokens, 2048);
  assert.equal('max_completion_tokens' in mistralPayload, false);

  const deepseek = resolveProviderCompat({
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-reasoner',
    protocol: 'openai-chat',
  });
  const dsPayload = applyOpenAiChatCompat(
    {
      max_completion_tokens: 1024,
      messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] }],
    },
    deepseek,
  );
  assert.equal(dsPayload.max_tokens, 1024);
  assert.equal((dsPayload.messages as Data[])[0]?.reasoning_content, '');

  const zhipu = resolveProviderCompat({
    presetId: 'zhipu-glm-cn',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelId: 'glm-5',
    protocol: 'openai-chat',
  });
  const zhipuPayload = applyOpenAiChatCompat({ reasoning_effort: 'high', messages: [] }, zhipu, 'high');
  assert.equal('reasoning_effort' in zhipuPayload, false);
  assert.deepEqual(zhipuPayload.thinking, { type: 'enabled' });

  const qwen = resolveProviderCompat({
    presetId: 'aliyun-bailian-coding',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    modelId: 'qwen3-max',
    protocol: 'openai-chat',
  });
  assert.equal(applyOpenAiChatCompat({ messages: [] }, qwen, 'medium').enable_thinking, true);

  const miniMaxAnthropic = resolveProviderCompat({
    presetId: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    modelId: 'MiniMax-M2.5',
    protocol: 'anthropic-messages',
  });
  const strippedThinking = applyAnthropicCompat(
    { thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' } },
    miniMaxAnthropic,
  );
  assert.deepEqual(strippedThinking.thinking, { type: 'enabled', budget_tokens: 2048 });

  const officialClaude5 = resolveProviderCompat({
    presetId: 'anthropic-api',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-opus-5',
    protocol: 'anthropic-messages',
  });
  assert.equal(officialClaude5.forceAdaptiveThinking, true);
  assert.equal(officialClaude5.stripAnthropicThinkingDisplay, false);

  // Live piProxy Anthropic test: image-only message omits empty text block + forwards incoming anthropic-beta
  const dir = mkdtempSync(join(tmpdir(), 'th-phase2-anth-'));
  const imgPath = join(dir, 'pixel.png');
  // Valid 1x1 PNG
  writeFileSync(
    imgPath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  let seenBody: Data | undefined;
  let seenBeta: string | undefined;
  const upstream = createServer(async (req, res) => {
    seenBeta = String(req.headers['anthropic-beta'] ?? '');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'saw image' }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: {
      id: 'conn-anth',
      version: 1,
      name: 'Anthropic Compat',
      kind: 'pi',
      presetId: 'minimax-cn',
      baseUrl: `http://127.0.0.1:${port}`,
      protocol: 'anthropic-messages',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    credentials: { apiKey: 'sk-test' },
    modelId: 'MiniMax-M2.5',
    protocol: 'anthropic-messages',
    sessionMode: 'new_ephemeral',
    messages: [
      {
        role: 'user',
        content: '   ',
        parts: [{ type: 'image', attachmentId: 'att-px', path: imgPath, mimeType: 'image/png', name: 'pixel.png' }],
      },
    ],
    tools: [],
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
      },
      body: JSON.stringify({
        model: 'MiniMax-M2.5',
        stream: false,
        max_tokens: 1024,
        thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized' },
        messages: [{ role: 'user', content: '[tidehand-turn]' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.ok(seenBeta?.includes('interleaved-thinking-2025-05-14'));
    assert.deepEqual(seenBody?.thinking, { type: 'enabled', budget_tokens: 1024 });
    const anthMessages = Array.isArray(seenBody?.messages) ? (seenBody.messages as Data[]) : [];
    const firstUserBlocks = (anthMessages[0]?.content as Data[] | undefined) ?? [];
    assert.equal(
      firstUserBlocks.some((b) => b.type === 'text' && String(b.text).trim() === ''),
      false,
    );
    assert.equal(
      firstUserBlocks.some((b) => b.type === 'image'),
      true,
    );
  } finally {
    proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('piProxy preserves upstream error detail, sets rejectionProven + MODEL_UPSTREAM_TEMPORARY + retryAfterMs on 529, and fixes cache usage double-subtraction', async () => {
  // 1. Usage double-subtraction fix
  const norm = normalizeGenericUsage({ input: 500, output: 100, cacheRead: 400, cacheWrite: 50 });
  assert.equal(norm?.inputTokens, 500);
  assert.equal(norm?.cacheReadTokens, 400);
  assert.equal(norm?.cacheWriteTokens, 50);

  // 2. Retry-After parser
  assert.equal(parseRetryAfterMs('45'), 45_000);
  assert.equal(parseRetryAfterMs('0'), undefined);

  // 3. HTTP 529 overloaded maps to MODEL_UPSTREAM_TEMPORARY, sets rejectionProven=true, preserves protocolMessage & retryAfterMs
  const upstream = createServer((_req, res) => {
    res.writeHead(529, { 'content-type': 'application/json', 'retry-after': '30' });
    res.end(JSON.stringify({ error: { type: 'overloaded_error', message: 'Upstream overloaded' } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: {
      id: 'conn-529',
      version: 1,
      name: 'Overloaded',
      kind: 'pi',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    credentials: { apiKey: 'sk-test' },
    modelId: 'demo',
    protocol: 'openai-chat',
    sessionMode: 'new_ephemeral',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'demo', messages: [{ role: 'user', content: '[tidehand-turn]' }] }),
    });
    assert.equal(res.status, 529);
    assert.equal(proxy.error(), 'MODEL_UPSTREAM_TEMPORARY');
    assert.equal(proxy.rejectedBeforeExecution(), true);
    assert.equal(proxy.errorDetail()?.retryAfterMs, 30_000);
    assert.ok(proxy.errorDetail()?.protocolMessage?.includes('Upstream overloaded'));
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('pi.catalog parses { models } pagination & bare arrays, presets expose efforts/images/maxOutput, and routes prefer model.images', async () => {
  // 1. Presets expose efforts, images, maxOutput, and sub2api openai-responses
  const openai = providerPreset('openai-api');
  const gpt55 = openai?.models.find((m) => m.modelId === 'gpt-5.5');
  assert.ok(gpt55?.efforts?.includes('xhigh'));
  assert.equal(gpt55?.images, true);
  assert.equal(gpt55?.maxOutput, 128_000);
  assert.equal(providerPreset('sub2api')?.protocol, 'openai-responses');

  // 2. Multi-format + paginated catalog parsing
  const urls: string[] = [];
  registerModelNetworkFetch(async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('page_token=p2')) {
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-3-pro', displayName: 'Gemini 3 Pro' }] }), {
        status: 200,
      });
    }
    if (url.includes('/bare/')) {
      return new Response(JSON.stringify([{ id: 'bare-model-1', name: 'Bare Model' }]), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' }],
        next_page_token: 'p2',
      }),
      { status: 200 },
    );
  });

  const dir = mkdtempSync(join(tmpdir(), 'th-phase2-routes-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));

  try {
    const pi = createPi(new ChildProcesses(), dir);
    const connBase: Connection = {
      id: 'conn-cat',
      version: 1,
      name: 'Cat',
      kind: 'pi',
      baseUrl: 'https://example.invalid/v1',
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'passed',
    };
    const paginated = await pi.catalog!(connBase, { apiKey: 'k' });
    assert.deepEqual(
      paginated.map((m) => m.modelId),
      ['gemini-2.5-pro', 'gemini-3-pro'],
    );
    assert.equal(urls.length, 2);

    const bare = await pi.catalog!({ ...connBase, baseUrl: 'https://example.invalid/bare/v1' }, { apiKey: 'k' });
    assert.deepEqual(
      bare.map((m) => m.modelId),
      ['bare-model-1'],
    );

    // 3. routes.ts preferImages honors model.images === true without overrides.images
    store.put(TABLE.connection, {
      ...connBase,
      id: 'c1',
      name: 'Conn 1',
      catalogStatus: 'passed',
    } satisfies Connection);
    store.put(TABLE.model, {
      id: 'c1:text-only',
      connectionId: 'c1',
      identityEpoch: 1,
      modelId: 'text-only',
      modelKey: 'c1:text-only',
      name: 'Text Only',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: false,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.model, {
      id: 'c1:vision-model',
      connectionId: 'c1',
      identityEpoch: 1,
      modelId: 'vision-model',
      modelKey: 'c1:vision-model',
      name: 'Vision Model',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: true,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.route, {
      id: 'r-vision',
      version: 1,
      name: 'Vision Route',
      kind: 'modelRoute',
      strategy: 'priority',
      preferImages: true,
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'c1', modelId: 'text-only', enabled: true },
        { connectionId: 'c1', modelId: 'vision-model', enabled: true },
      ],
    });
    const resolved = resolve(store, { kind: 'modelRoute', routeId: 'r-vision' }, { images: true });
    assert.equal(resolved.candidates[0]?.model?.modelId, 'vision-model');
    assert.equal(resolved.picked, resolved.candidates[0]?.key);
  } finally {
    registerModelNetworkFetch(undefined);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
