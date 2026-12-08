import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { translateForShared } from '@tidehand/i18n/shared';
import type { Data, Execution, Item } from '../../shared/host';
import {
  safeJsonStringify,
  sanitizeJsonSurrogateEscapes,
  sanitizeLoneSurrogates,
} from '../../shared/json-surrogate-sanitizer';
import { createDomains } from '../domains';
import { endpoint } from '../models/network';
import { createPi } from '../models/pi';
import { ChildProcesses } from '../models/process';
import { registerModelNetworkFetch } from '../models/proxy-env';
import { type Connection, RunError } from '../models/types';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import {
  buildRedactedInputPreview,
  formatToolStepSummary,
  redactSummary,
  unwrapDeferredToolInput,
} from '../tools/redaction';
import { buildAttentionPresentation } from './attention-presenter';
import { createRuntime } from './runs';

test('schedule_run_now forwards rule id, expectedVersion, and preserved caller origin to scheduler.runNow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-sched-run-now-fix-'));
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const scheduler = createScheduler(store, runtime, domains);

    // Mirror host.ts scheduleRunNowHook wiring.
    domains.bindRuntimePorts?.({
      scheduleRunNowHook: (id, requestId, options) => scheduler.runNow(id, requestId, options),
    });

    const bot = domains.handlers['bots.save']({
      name: 'Domain Scanner',
      role: 'Scan expired domains',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const session = domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Daily Domain Scan',
    }) as { id: string };

    store.put('schedules', {
      id: 'sched-domain-1',
      version: 3,
      owner: { kind: 'bot', id: bot.id },
      name: 'Daily Domain Scan',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Scan expired domains',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });

    const parentRun = runtime.runs.start({
      requestId: 'parent-manual-trigger-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'Trigger morning schedule manually' },
      origin: { kind: 'desktop', principalId: 'owner' },
    });
    const prepared = await domains.prepare(parentRun);
    const execCtx: Execution = {
      run: parentRun,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    const result = (await domains.callTool(execCtx, 'att-1', 'tc-run-now-1', 'tool_call', {
      name: 'schedule_run_now',
      arguments: { scheduleId: 'sched-domain-1' },
    })) as { started: boolean; scheduleId: string; runId: string };

    assert.equal(result.started, true);
    assert.equal(result.scheduleId, 'sched-domain-1');
    assert.ok(result.runId, 'schedule_run_now must return the newly started schedule_trial runId');

    const startedRun = runtime.runs.get(result.runId);
    assert.ok(startedRun, 'triggered run must exist in runtime');
    assert.equal(startedRun?.request.trigger, 'schedule_trial');
    assert.equal(startedRun?.request.origin?.scheduleId, 'sched-domain-1');
    assert.equal(startedRun?.request.origin?.principalId, 'owner');

    // Non-owner origin forwarded through scheduler.runNow preserves principalId and isolates session.
    store.put('schedules', {
      id: 'sched-domain-auto-session',
      version: 1,
      owner: { kind: 'bot', id: bot.id },
      name: 'Daily Domain Scan (Auto Session)',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Scan expired domains',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    const nonOwnerTriggered = scheduler.runNow('sched-domain-auto-session', 'non-owner-req-1', {
      expectedVersion: 1,
      origin: { kind: 'remote', principalId: 'member-1' },
    });
    const nonOwnerRun = runtime.runs.get(nonOwnerTriggered.runId ?? nonOwnerTriggered.id ?? '');
    assert.ok(nonOwnerRun, 'non-owner run must exist');
    assert.equal(nonOwnerRun?.request.origin?.principalId, 'member-1');
    assert.notEqual(nonOwnerRun?.request.target.sessionId, session.id);
    const isolatedSession = store.get<Item & { ownerPrincipalId?: string; visibility?: string }>(
      'bot_sessions',
      String(nonOwnerRun?.request.target.sessionId),
    );
    assert.equal(isolatedSession?.ownerPrincipalId, 'member-1');
    assert.equal(isolatedSession?.visibility, 'private');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi rejects single-turn and multi-turn truncated empty output, unsolicited abort, and mid-thinking EOF while keeping normal stops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-pi-truncation-'));
  const fakePi = join(dir, 'fake-pi-trunc');

  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const readline = require('node:readline');
const mode = process.env.TEST_PI_MODE || 'length_empty';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    if (mode === 'multiturn_thinking_eof') {
      // Turn 1: tool call ends with stopReason=toolUse.
      process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'web_fetch' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }) + '\\n');
      // Turn 2: reasoning starts, stream cuts off before message_end or visible text.
      process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Summarizing 100 tool calls...' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'multiturn_prefill_then_length') {
      // Turn 1: transitional text before tool call.
      process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Checking those domains now.' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'web_fetch' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }) + '\\n');
      // Turn 2: reasoning hits max output tokens before generating any final visible text.
      process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Preparing final table...' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'length', errorMessage: 'max_tokens reached during reasoning' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    if (mode === 'length_empty') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Long reasoning cut off at limit...' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'unsolicited_aborted') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking...' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted', errorMessage: 'upstream closed early' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'thinking_eof') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'cut off without message_end' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'normal_silent_stop') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'No update needed.' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'length_with_text') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Partial visible reply' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  const processes = new ChildProcesses();
  try {
    const pi = createPi(processes, join(dir, 'rt'), async () => fakePi);
    const conn: Connection = {
      id: '22222222-2222-4222-8222-222222222222',
      version: 1,
      identityEpoch: 1,
      name: 'Direct Bedrock Test',
      kind: 'pi',
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
      protocol: 'bedrock-converse-stream',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const runWithMode = (mode: string) =>
      pi.run({
        connection: conn,
        credentials: { apiKey: 'test-key', envVars: { TEST_PI_MODE: mode } },
        modelId: 'anthropic.claude-sonnet-4-5',
        protocol: 'bedrock-converse-stream',
        sessionMode: 'new_ephemeral',
        messages: [{ role: 'user', content: 'run scan' }],
        tools: [],
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        reasoningDelta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });

    await assert.rejects(
      () => runWithMode('length_empty'),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_OUTPUT_TRUNCATED' && err.outcome === 'failed',
    );

    await assert.rejects(
      () => runWithMode('multiturn_thinking_eof'),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_OUTPUT_TRUNCATED' && err.outcome === 'failed',
    );

    await assert.rejects(
      () => runWithMode('multiturn_prefill_then_length'),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_OUTPUT_TRUNCATED' &&
        err.outcome === 'failed' &&
        String(err.details?.protocolMessage ?? '').includes('max_tokens reached during reasoning'),
    );

    await assert.rejects(
      () => runWithMode('unsolicited_aborted'),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_PROVIDER_FAILED' &&
        err.outcome === 'failed' &&
        String(err.details?.protocolMessage ?? '').includes('upstream closed early'),
    );

    await assert.rejects(
      () => runWithMode('thinking_eof'),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_OUTPUT_TRUNCATED' && err.outcome === 'failed',
    );

    // Normal stop with empty text (e.g. silent scheduled run) must still succeed.
    const silent = await runWithMode('normal_silent_stop');
    assert.equal(silent.text, '');

    // Length stop after visible final-turn text was produced preserves the visible answer.
    const partial = await runWithMode('length_with_text');
    assert.equal(partial.text, 'Partial visible reply');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('json-surrogate-sanitizer and endpoint() clean lone UTF-16 surrogates in values, object keys, and raw JSON escapes', async () => {
  const loneHigh = `hello ${'🚀'.slice(0, 1)} world`;
  const loneLow = `hello ${'🚀'.slice(1)} world`;
  const validEmoji = 'hello 🚀 𠮷 world';

  assert.equal(sanitizeLoneSurrogates(loneHigh), 'hello \uFFFD world');
  assert.equal(sanitizeLoneSurrogates(loneLow), 'hello \uFFFD world');
  assert.equal(sanitizeLoneSurrogates(validEmoji), validEmoji);

  // safeJsonStringify sanitizes both string values AND object keys containing lone surrogates.
  const badKey = `bad${'🚀'.slice(0, 1)}key`;
  const serialized = safeJsonStringify({ a: loneHigh, b: loneLow, c: validEmoji, [badKey]: 'ok' });
  assert.ok(!/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(serialized));
  assert.deepEqual(JSON.parse(serialized), {
    a: 'hello \uFFFD world',
    b: 'hello \uFFFD world',
    c: validEmoji,
    'bad\uFFFDkey': 'ok',
  });

  // sanitizeJsonSurrogateEscapes handles raw JSON containing hex-escaped lone surrogates,
  // valid surrogate escape pairs, and literal escaped backslashes (`\\ud83d`).
  const rawWithEscapes =
    '{"loneHigh":"a\\ud83db","loneLow":"c\\ude80d","pair":"\\ud83d\\ude80","literal":"\\\\ud83d","mix":"\\ud83d\\ud83d\\ude80"}';
  const cleaned = sanitizeJsonSurrogateEscapes(rawWithEscapes);
  const parsed = JSON.parse(cleaned) as Record<string, string>;
  assert.equal(parsed.loneHigh, 'a\uFFFDb');
  assert.equal(parsed.loneLow, 'c\uFFFDd');
  assert.equal(parsed.pair, '🚀');
  assert.equal(parsed.literal, '\\ud83d');
  assert.equal(parsed.mix, '\uFFFD🚀');

  // endpoint() automatically sanitizes outbound request body before calling fetchImpl.
  let capturedBody: string | undefined;
  registerModelNetworkFetch(async (_url, init) => {
    capturedBody = typeof init?.body === 'string' ? init.body : undefined;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  try {
    await endpoint(
      'https://api.example.com/v1',
      'chat/completions',
      { apiKey: 'test-key' },
      {
        protocol: 'openai-chat',
        body: JSON.stringify({ messages: [{ role: 'user', content: loneHigh }] }),
      },
    );
    assert.ok(capturedBody, 'fetchImpl must receive sanitized body');
    assert.ok(!/\\ud83d/i.test(capturedBody!), 'lone leading surrogate escape must be sanitized');
    assert.deepEqual(JSON.parse(capturedBody!), { messages: [{ role: 'user', content: 'hello \uFFFD world' }] });
  } finally {
    registerModelNetworkFetch(undefined);
  }
});

test('formatToolStepSummary unwraps deferred tool_call wrappers, preserves malformed payloads, and caps recursion depth', () => {
  const scriptInput: Data = {
    name: 'browser_run_script',
    arguments: {
      script:
        "const out = [];\nfor (const d of ['alpha.example.com','beta.example.com']) {\n  await goto('https://search.example.com/domain?q=' + d);\n}\nreturn out;",
    },
  };
  const unwrapped = unwrapDeferredToolInput('tool_call', scriptInput);
  assert.equal(unwrapped.effectiveName, 'browser_run_script');
  assert.equal(typeof unwrapped.effectiveInput.script, 'string');

  const scriptSummary = formatToolStepSummary('tool_call', scriptInput);
  assert.ok(scriptSummary);
  assert.ok(!scriptSummary!.includes('{"name":"browser_run_script"'), 'must not leak outer tool_call wrapper JSON');
  assert.ok(!scriptSummary!.includes('\n'), 'must collapse multiline scripts to single line');
  assert.ok(scriptSummary!.includes('alpha.example.com'));

  const fetchSummary = formatToolStepSummary('tool_call', {
    name: 'web_fetch',
    arguments: { url: 'https://rdap.example.com/com/v1/domain/alpha.example.com', maxChars: 2000 },
  });
  assert.equal(fetchSummary, 'https://rdap.example.com/com/v1/domain/alpha.example.com');

  // Malformed tool_call payload (stringified arguments) must preserve raw input for debugging instead of wiping to {}.
  const malformedInput: Data = { name: 'browser_run_script', arguments: '{"script":"test"}' };
  const malformedUnwrapped = unwrapDeferredToolInput('tool_call', malformedInput);
  assert.equal(malformedUnwrapped.effectiveName, 'browser_run_script');
  assert.deepEqual(malformedUnwrapped.effectiveInput, malformedInput);
  assert.ok(buildRedactedInputPreview(malformedUnwrapped.effectiveInput)?.includes('browser_run_script'));
  assert.ok(
    formatToolStepSummary(malformedUnwrapped.effectiveName, malformedUnwrapped.effectiveInput)?.includes('script'),
  );

  // Recursion depth guard terminates safely on deeply nested wrappers.
  let nested: Data = { url: 'https://deep.example.com' };
  for (let i = 0; i < 8; i += 1) {
    nested = { name: 'tool_call', arguments: nested };
  }
  const guarded = unwrapDeferredToolInput('tool_call', nested);
  assert.equal(guarded.effectiveName, 'tool_call');

  // Truncation on emoji-heavy inputs must never leave a lone UTF-16 surrogate.
  const emojiSummary = redactSummary({ text: '🚀'.repeat(250) });
  assert.ok(emojiSummary);
  assert.equal(emojiSummary, emojiSummary!.toWellFormed());
});

test('buildAttentionPresentation surfaces distinct safety-floor intent titles for sensitive browser script evaluations', () => {
  const cookieRes = buildAttentionPresentation(
    {
      type: 'controlled_browser',
      toolName: 'browser_evaluate',
      riskLevel: 'high',
      destructive: true,
      reason: 'BROWSER_EVAL_PASSWORD_ACCESS',
      url: 'https://search.example.com/domain?q=alpha.example.com',
      botName: 'Domain Scanner',
    },
    'approval',
    { rawInput: { expression: 'document.cookie' } },
  );
  assert.equal(cookieRes.presentation.intentTitle.key, 'attention.intent.browserScriptCredentials');
  assert.equal(translateForShared('zh-CN')(cookieRes.presentation.intentTitle.key), '浏览器脚本读取 Cookie 或凭据');

  const paymentFieldRes = buildAttentionPresentation(
    {
      type: 'controlled_browser',
      toolName: 'browser_evaluate',
      riskLevel: 'high',
      destructive: true,
      reason: 'BROWSER_EVAL_PAYMENT_ACCESS',
      url: 'https://shop.example.com/cart',
      botName: 'Shopper',
    },
    'approval',
    { rawInput: { expression: 'document.querySelector("input[name=cc-number]").value' } },
  );
  assert.equal(paymentFieldRes.presentation.intentTitle.key, 'attention.intent.browserScriptPayment');

  const paymentPageRes = buildAttentionPresentation(
    {
      type: 'controlled_browser',
      toolName: 'browser_evaluate',
      riskLevel: 'high',
      destructive: true,
      reason: 'BROWSER_EVAL_PAYMENT_PAGE',
      url: 'https://shop.example.com/checkout',
      botName: 'Shopper',
    },
    'approval',
    { rawInput: { expression: 'document.title' } },
  );
  assert.equal(paymentPageRes.presentation.intentTitle.key, 'attention.intent.browserScriptPaymentPage');

  const normalScriptRes = buildAttentionPresentation(
    {
      type: 'controlled_browser',
      toolName: 'browser_run_script',
      riskLevel: 'medium',
      destructive: false,
      reason: 'BROWSER_SCRIPT_REVIEW',
      url: 'https://search.example.com/domain',
      botName: 'Domain Scanner',
    },
    'approval',
    { rawInput: { script: 'return await read({});' } },
  );
  assert.equal(normalScriptRes.presentation.intentTitle.key, 'attention.intent.browserScript');
});
