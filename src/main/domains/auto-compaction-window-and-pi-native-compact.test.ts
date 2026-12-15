import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Models, PreparedRun, Run, SystemSegments } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createHostCompactionSummarizer } from '../core/host/compaction-summarizer';
import { computeHarnessSessionKey } from '../context/session-keys';
import { promptBlock } from '../context/segments';
import { createPi } from '../models/pi';
import { ChildProcesses } from '../models/process';
import type { Connection } from '../models/types';
import { openWorkspace } from '../storage/sqlite';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { computeBotContextFingerprint, type Bot, type Message, type Session } from './bots/types';
import {
  readCompactionGuard,
  reconcileCompactionGuardUsage,
  SESSION_COMPACTION_GUARDS_TABLE,
} from './compaction-guard';
import { inspectSessionContext, latestCompaction, persistCompaction, resolveContextWindow } from './context';

function setupTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'th-autocompact-pi-'));
  const store = openWorkspace(dir);
  return { dir, store };
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: overrides.id ?? 'bot-default-win',
    version: 1,
    name: 'Helper',
    role: 'General assistant.',
    archived: false,
    historyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeSession(botId: string, id = 'sess-1'): Session {
  return {
    id,
    version: 1,
    botId,
    title: 'Main',
    purpose: 'chat',
    nextSeq: 20,
    completedSeq: 19,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeMessages(botId: string, sessionId: string, count = 6): Message[] {
  const out: Message[] = [];
  for (let i = 1; i <= count; i += 1) {
    out.push({
      id: `m-${i}`,
      botId,
      sessionId,
      seq: i,
      role: i % 2 === 1 ? 'user' : 'assistant',
      text:
        i % 2 === 1
          ? `User message ${i}: summarize our progress on task #${i} and verify outputs.`
          : `Assistant reply ${i}: completed step #${i} with verified files and updated configuration cleanly.`,
      createdAt: i * 1000,
    });
  }
  return out;
}

test('P0-1: resolveContextWindow falls back to workspace default model, enforces 500K soft cap, and respects allowExtendedContextWindow', async () => {
  const { dir, store } = setupTempStore();
  try {
    const connId = randomUUID();
    store.put(STORE_TABLES.model_connections, {
      id: connId,
      name: 'DeepSeek',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai-chat',
    });
    store.put(STORE_TABLES.models, {
      id: 'model-1m',
      connectionId: connId,
      modelId: 'deepseek-flash',
      modelKey: `${connId}/deepseek-flash`,
      contextWindow: 1_048_576,
    });
    store.put(STORE_TABLES.model_settings, {
      id: 'default',
      selection: { kind: 'direct', connectionId: connId, modelId: 'deepseek-flash' },
    });

    // BOT has NO explicit `selection` -> inherits workspace default 1M model.
    const bot = store.put<Bot>(STORE_TABLES.bots, makeBot({ id: 'bot-inherit-1m' }));
    const session = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-inherit-1m'));
    const messages = makeMessages(bot.id, session.id, 6);

    assert.equal(resolveContextWindow(store, bot.selection), 1_048_576);

    const breakdownDefault = inspectSessionContext(store, {
      botId: bot.id,
      sessionId: session.id,
      botName: bot.name,
      botRole: bot.role,
      selection: bot.selection,
      memories: [],
      messages,
      lastReportedContextTokens: 350_000,
    });
    assert.equal(breakdownDefault.windowTokens, 1_048_576);
    assert.equal(breakdownDefault.effectiveAutoCompactWindow, 500_000);
    assert.equal(breakdownDefault.autoCompactAtTokens, 400_000);
    assert.equal(breakdownDefault.allowExtendedContextWindow, false);

    let reported = 350_000;
    let summarizeCalls = 0;
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => messages,
      latestSessionReportedTokens: () => reported,
      writeMessage: (sess, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => async () => {
        summarizeCalls += 1;
        return 'Goals: verify default window. Decisions: 500K soft cap active.';
      },
    });

    // At 350K (< 400K soft-cap threshold), compaction must NOT trigger!
    await compactor.runAutoCompactAsync(bot.id, session.id);
    assert.equal(summarizeCalls, 0, '350K must not prematurely compact on 1M default model (400K threshold)');

    // Opting into extended context raises effective window to full 1M (838.8K threshold).
    store.put<Bot>(STORE_TABLES.bots, { ...bot, allowExtendedContextWindow: true });
    const breakdownExtended = inspectSessionContext(store, {
      botId: bot.id,
      sessionId: session.id,
      botName: bot.name,
      botRole: bot.role,
      selection: bot.selection,
      memories: [],
      messages,
      lastReportedContextTokens: 410_000,
    });
    assert.equal(breakdownExtended.effectiveAutoCompactWindow, 1_048_576);
    assert.equal(breakdownExtended.autoCompactAtTokens, Math.floor(1_048_576 * 0.8));
    assert.equal(breakdownExtended.allowExtendedContextWindow, true);

    reported = 410_000;
    await compactor.runAutoCompactAsync(bot.id, session.id);
    assert.equal(summarizeCalls, 0, 'allowExtendedContextWindow=true must defer compaction at 410K on 1M model');

    // Turning extended context back off triggers compaction at 410K (>= 400K).
    store.put<Bot>(STORE_TABLES.bots, { ...bot, allowExtendedContextWindow: false });
    await compactor.runAutoCompactAsync(bot.id, session.id);
    assert.equal(summarizeCalls, 1, '410K should trigger auto-compaction under default 500K soft cap');

    // Models <= 500K (e.g. 400K) use their full physical window without soft-capping.
    store.put(STORE_TABLES.models, {
      id: 'model-400k',
      connectionId: connId,
      modelId: 'gpt-400k',
      modelKey: `${connId}/gpt-400k`,
      contextWindow: 400_000,
    });
    const breakdown400k = inspectSessionContext(store, {
      botId: bot.id,
      sessionId: session.id,
      botName: bot.name,
      botRole: bot.role,
      selection: { kind: 'direct', connectionId: connId, modelId: 'gpt-400k' },
      memories: [],
      messages,
      lastReportedContextTokens: 250_000,
    });
    assert.equal(breakdown400k.windowTokens, 400_000);
    assert.equal(breakdown400k.effectiveAutoCompactWindow, 400_000);
    assert.equal(breakdown400k.autoCompactAtTokens, 320_000);

    // Also verify maybeAutoCompact forwards completedRun.request.modelOverride (e.g., 32K model override).
    const smallConnId = randomUUID();
    store.put(STORE_TABLES.model_connections, {
      id: smallConnId,
      name: 'Small',
      kind: 'opencode',
      enabled: true,
      identityEpoch: 1,
    });
    store.put(STORE_TABLES.models, {
      id: 'model-32k',
      connectionId: smallConnId,
      modelId: 'small-32k',
      modelKey: `${smallConnId}/small-32k`,
      contextWindow: 32_768,
    });
    const sess2 = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-override-32k'));
    const msgs2 = makeMessages(bot.id, sess2.id, 6);
    let overrideCompacted = 0;
    const compactor2 = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => msgs2,
      latestSessionReportedTokens: () => 28_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => async () => {
        overrideCompacted += 1;
        return 'Goals: verify modelOverride window resolution on 32K model.';
      },
    });
    const fakeRun: Run = {
      id: 'run-override-32k',
      request: {
        requestId: 'req-override-32k',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: sess2.id },
        modelOverride: { kind: 'direct', connectionId: smallConnId, modelId: 'small-32k' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: 'ok',
      usage: { contextTokens: 28_000 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    compactor2.maybeAutoCompact(bot, sess2, fakeRun);
    await new Promise((r) => setTimeout(r, 30));
    await compactor2.awaitInFlight(sess2.id);
    assert.equal(overrideCompacted, 1, 'maybeAutoCompact must honor completedRun.request.modelOverride (28K/32K)');

    compactor.dispose();
    compactor2.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2 & P0-3: host compaction computes same-dimension afterTokens, preserves low-yield guard on tiny chats, and reconciles stale guards', async () => {
  const { dir, store } = setupTempStore();
  try {
    const bot = store.put<Bot>(STORE_TABLES.bots, makeBot({ id: 'bot-accounting' }));
    const session = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-accounting'));
    const messages = makeMessages(bot.id, session.id, 6);

    // High tool-trace turn: upstream reported 110K, static base + kept recent messages is only ~21K.
    const committed = persistCompaction(store, {
      botId: bot.id,
      sessionId: session.id,
      messages: messages.slice(0, 4),
      beforeTokens: 110_000,
      minReductionRatio: 0.15,
      summaryOverride: 'Goals: migrated scheduled workflows and verified run records cleanly.',
      postCompactionBaseTokens: 21_200,
    });
    assert.equal(committed.beforeTokens, 110_000);
    assert.ok(
      committed.afterTokens >= 21_200 && committed.afterTokens < 25_000,
      `Expected post-compaction estimate around ~21K-25K instead of apples-vs-oranges ~106K, got ${committed.afterTokens}`,
    );
    assert.equal(committed.afterTokensEstimated, true);

    // Genuine low-yield compaction on a tiny conversation must still reject with COMPACTION_LOW_YIELD.
    assert.throws(
      () =>
        persistCompaction(store, {
          botId: bot.id,
          sessionId: 'sess-tiny',
          messages: [
            { id: 't1', seq: 1, role: 'user', text: 'hi', createdAt: 1 },
            { id: 't2', seq: 2, role: 'assistant', text: 'hello', createdAt: 2 },
          ],
          beforeTokens: 2_000,
          minReductionRatio: 0.15,
          summaryOverride: 'This summary is intentionally much longer than the two tiny messages being compacted.',
          postCompactionBaseTokens: 1_950,
        }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'COMPACTION_LOW_YIELD',
    );

    // Stale guard from prior inflated estimates heals once real low usage is observed.
    store.put(SESSION_COMPACTION_GUARDS_TABLE, {
      id: session.id,
      lastCompactedTokens: 106_012,
      ineffectiveCompactions: 2,
      failedCompactions: 0,
      trippedReason: 'ineffective',
      updatedAt: Date.now() - 10_000,
    });
    // NaN windowTokens must be ignored safely without resetting guard state.
    reconcileCompactionGuardUsage(store, session.id, {
      usedTokens: 42_000,
      windowTokens: Number.NaN,
      threshold: 0.8,
    });
    assert.equal(readCompactionGuard(store, session.id).ineffectiveCompactions, 2);

    reconcileCompactionGuardUsage(store, session.id, {
      usedTokens: 42_000,
      windowTokens: 200_000,
      threshold: 0.8,
    });
    const healed = readCompactionGuard(store, session.id);
    assert.equal(healed.ineffectiveCompactions, 0);
    assert.equal(healed.trippedReason, undefined);
    assert.equal(healed.lastCompactedTokens, 42_000);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: pi.compactSession invokes native compact RPC via zero-tool proxy, reads get_session_stats, and classifies nothing-to-compact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-pi-compact-rpc-'));
  const runtimeRoot = join(dir, 'runtimes');
  const processes = new ChildProcesses();

  // Mock upstream OpenAI-compatible server
  const upstreamCalls: Data[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    upstreamCalls.push(parsed);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl-1',
        choices: [{ message: { role: 'assistant', content: 'Compacted summary from upstream.' } }],
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  // Fake Pi RPC script exercising compact proxy zero-tool guard + summarization + get_session_stats
  const fakePi = join(dir, 'fake-pi.mjs');
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const cfg = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
const baseUrl = cfg.providers.tidehand.baseUrl;
const modelId = cfg.providers.tidehand.models[0].id;
const mode = process.env.FAKE_PI_MODE || 'ok';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'set_model', success: true, data: { id: msg.modelId, provider: msg.provider } }) + '\\n');
    return;
  }
  if (msg.type === 'set_auto_retry' || msg.type === 'set_auto_compaction') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: msg.type, success: true }) + '\\n');
    return;
  }
  if (msg.type === 'compact') {
    if (mode === 'noop') {
      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'compact', success: false, error: 'Nothing to compact (session too small)' }) + '\\n');
      return;
    }
    // 1. Verify compact proxy strictly blocks declared tools (403).
    const denied = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'summarize' }], tools: [{ type: 'function', function: { name: 'shell' } }] }),
    });
    if (denied.status !== 403) {
      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'compact', success: false, error: 'Expected 403 for tool declaration, got ' + denied.status }) + '\\n');
      return;
    }
    // 2. Send valid tool-less summarization request through compact proxy.
    const ok = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Compact focus: ' + (msg.customInstructions || 'default') }] }),
    });
    if (!ok.ok) {
      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'compact', success: false, error: 'Upstream failed: ' + ok.status }) + '\\n');
      return;
    }
    const body = await ok.json();
    const summary = body.choices[0].message.content;
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'compact', success: true, data: { summary, firstKeptEntryId: 'e-1', tokensBefore: 110000, estimatedTokensAfter: 19500 } }) + '\\n');
    return;
  }
  if (msg.type === 'get_session_stats') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'get_session_stats', success: true, data: { contextUsage: { tokens: 18400, contextWindow: 1048576 } } }) + '\\n');
  }
});
`,
    'utf8',
  );
  chmodSync(fakePi, 0o755);

  try {
    const connId = randomUUID();
    const handle = randomUUID();
    const connection: Connection = {
      id: connId,
      version: 1,
      name: 'PiMock',
      kind: 'pi',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      protocol: 'openai-chat',
    };
    const pi = createPi(processes, runtimeRoot, async () => fakePi);

    // 1. Missing history dir returns session_missing cleanly.
    const missing = await pi.compactSession!({
      connection,
      modelId: 'deepseek-flash',
      handle,
      credentials: { apiKey: 'sk-test' },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(missing.status, 'session_missing');

    // 2. Seed session JSONL and verify full native compact + get_session_stats.
    const historyDir = join(runtimeRoot, connId, '1', handle, 'history');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(join(historyDir, `${handle}.jsonl`), '{"type":"session"}\n', 'utf8');

    const compacted = await pi.compactSession!({
      connection,
      modelId: 'deepseek-flash',
      handle,
      contextWindow: 1_048_576,
      maxOutput: 16_384,
      credentials: { apiKey: 'sk-test' },
      instructions: 'Preserve flow migration notes',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(compacted.status, 'compacted');
    assert.equal(compacted.summary, 'Compacted summary from upstream.');
    assert.equal(compacted.updatedHandle, handle);
    assert.equal(compacted.usage?.contextTokens, 18_400);
    assert.equal(upstreamCalls.length, 1);

    // 3. String Pi error ("Nothing to compact") maps to unsupported.
    const noop = await pi.compactSession!({
      connection,
      modelId: 'deepseek-flash',
      handle,
      credentials: { apiKey: 'sk-test', envVars: { FAKE_PI_MODE: 'noop' } },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(noop.status, 'unsupported');
    assert.equal(noop.reason, 'nothing_to_compact');
  } finally {
    await processes.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Orchestrator: pi regular auto-compaction invokes native compact and advances fingerprint while preExpiry keeps warmPrefix priority', async () => {
  const { dir, store } = setupTempStore();
  try {
    const connId = randomUUID();
    store.put(STORE_TABLES.model_connections, {
      id: connId,
      name: 'DeepSeek',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
    });
    store.put(STORE_TABLES.models, {
      id: 'm-1',
      connectionId: connId,
      modelId: 'deepseek-flash',
      modelKey: `${connId}/deepseek-flash`,
      contextWindow: 1_048_576,
    });

    const bot = store.put<Bot>(
      STORE_TABLES.bots,
      makeBot({
        id: 'bot-pi-native',
        selection: { kind: 'direct', connectionId: connId, modelId: 'deepseek-flash' },
      }),
    );
    const session = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-pi-native'));
    const messages = makeMessages(bot.id, session.id, 6);
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    const initialFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      planMode: false,
    });
    store.put(STORE_TABLES.harness_sessions, {
      id: harnessKey,
      connectionId: connId,
      identityEpoch: 1,
      modelId: 'deepseek-flash',
      fingerprint: initialFp,
      handle: randomUUID(),
    });

    let nativeCompactCalls = 0;
    const warmExecuteCalls: PreparedRun[] = [];
    const fakeModels: Models = {
      handlers: {},
      async compactNativeSession(req) {
        nativeCompactCalls += 1;
        assert.equal(req.harnessSessionKey, harnessKey);
        assert.equal(req.expectedFingerprint, initialFp);
        return {
          status: 'compacted',
          summary: 'Native Pi summary capturing all tool call outcomes and migration rules.',
          usage: { contextTokens: 19_200 },
        };
      },
      async execute(execution: Execution) {
        warmExecuteCalls.push(execution.prepared);
        return { text: 'Warm pre-expiry summary reusing 1h cached prompt prefix cleanly.' };
      },
    };

    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => messages,
      latestSessionReportedTokens: () => 410_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => createHostCompactionSummarizer(fakeModels),
    });

    const wireSystem: SystemSegments = {
      stable: [promptBlock('bot:identity', 'identity', 'You are Helper.')!],
      context: [],
      volatile: [],
    };
    compactor.recordWarmPrefixSnapshot(session.id, {
      botId: bot.id,
      compactionId: 'root',
      connectionId: connId,
      modelId: 'deepseek-flash',
      promptCacheKey: 'th_pi_warm_key',
      systemSegments: wireSystem,
      messages: messages.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.text, maxSeq: m.seq })),
    });

    // 1. Regular auto-compaction prioritizes Pi native compactSession RPC!
    await compactor.runAutoCompactAsync(bot.id, session.id);
    assert.equal(nativeCompactCalls, 1);
    assert.equal(warmExecuteCalls.length, 0);

    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest);
    assert.equal(latest.beforeTokens, 410_000);
    assert.equal(latest.afterTokens, 19_200);
    assert.equal(latest.afterTokensEstimated, undefined);
    // Critical Pi invariant: nativeInPlace stays undefined so next pi.run() still injects summary for piProxy.
    assert.equal(latest.nativeInPlace, undefined);

    const updatedHarness = store.get<{ id: string; fingerprint?: string }>(STORE_TABLES.harness_sessions, harnessKey);
    assert.notEqual(
      updatedHarness?.fingerprint,
      initialFp,
      'Pi handle fingerprint must advance to keep compacted JSONL',
    );
    const guard = readCompactionGuard(store, session.id);
    assert.equal(guard.ineffectiveCompactions, 0);

    // 2. On a fresh session with preExpiry=true and a live warmPrefix, warm cache reuse stays priority 1!
    const sessPre = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-pi-preexpiry'));
    const msgsPre = makeMessages(bot.id, sessPre.id, 6);
    const harnessKeyPre = computeHarnessSessionKey(bot.id, sessPre.id);
    store.put(STORE_TABLES.harness_sessions, {
      id: harnessKeyPre,
      connectionId: connId,
      identityEpoch: 1,
      modelId: 'deepseek-flash',
      fingerprint: initialFp,
      handle: randomUUID(),
    });
    const compactorPre = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => msgsPre,
      latestSessionReportedTokens: () => 340_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-pre-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => createHostCompactionSummarizer(fakeModels),
    });
    compactorPre.recordWarmPrefixSnapshot(sessPre.id, {
      botId: bot.id,
      compactionId: 'root',
      connectionId: connId,
      modelId: 'deepseek-flash',
      promptCacheKey: 'th_pi_pre_key',
      systemSegments: wireSystem,
      messages: msgsPre.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.text, maxSeq: m.seq })),
    });
    await compactorPre.runAutoCompactAsync(bot.id, sessPre.id, { preExpiry: true });
    assert.equal(nativeCompactCalls, 1, 'preExpiry with live warmPrefix must reuse warm cache ahead of native compact');
    assert.equal(warmExecuteCalls.length, 1);
    assert.equal(warmExecuteCalls[0]?.metadata?.warmCacheReuse, true);

    compactor.dispose();
    compactorPre.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-MidTurn: pi.run writes settings.json reserveTokens, enables auto-compaction, handles mid-turn compaction via proxy, and persists summary', async () => {
  const { dir, store } = setupTempStore();
  const runtimeRoot = join(dir, 'runtimes');
  const processes = new ChildProcesses();

  const upstreamRequests: Data[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    upstreamRequests.push(parsed);
    const idx = upstreamRequests.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (idx === 2) {
      res.end(
        JSON.stringify({
          id: 'sum-1',
          choices: [{ message: { role: 'assistant', content: 'Mid-turn summary preserving all 44 tool outcomes.' } }],
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        id: `ans-${idx}`,
        choices: [
          { message: { role: 'assistant', content: idx === 1 ? 'Step 1' : 'Final answer after mid-turn compact.' } },
        ],
        usage: {
          prompt_tokens: idx === 1 ? 162_000 : 21_500,
          completion_tokens: 120,
          total_tokens: idx === 1 ? 162_120 : 21_620,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  let observedSettings: Data | undefined;
  let observedAutoCompactEnabled: boolean | undefined;
  const fakePi = join(dir, 'fake-pi-midturn.mjs');
  const captureFile = join(dir, 'captured.json');
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const piDir = process.env.PI_CODING_AGENT_DIR;
const cfg = JSON.parse(readFileSync(join(piDir, 'models.json'), 'utf8'));
const settings = JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'));
const baseUrl = cfg.providers.tidehand.baseUrl;
const modelId = cfg.providers.tidehand.models[0].id;
let autoCompactEnabled = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'set_model', success: true, data: { id: msg.modelId, provider: msg.provider } }) + '\\n');
    return;
  }
  if (msg.type === 'set_auto_retry') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'set_auto_retry', success: true }) + '\\n');
    return;
  }
  if (msg.type === 'set_auto_compaction') {
    autoCompactEnabled = msg.enabled;
    writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ settings, autoCompactEnabled }));
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'set_auto_compaction', success: true }) + '\\n');
    return;
  }
  if (msg.type === 'prompt') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'started' } }) + '\\n');
    // Step 1: initial turn call
    const r1 = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: msg.message }] }),
    });
    if (!r1.ok) throw new Error('Step 1 failed: ' + r1.status);
    await r1.json();

    // Step 2: mid-turn native compaction starts, calls proxy without tools, emits compaction_end
    process.stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\\n');
    const r2 = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Summarize mid-turn history' }] }),
    });
    if (!r2.ok) throw new Error('Mid-turn compaction call failed: ' + r2.status);
    const sumBody = await r2.json();
    const summary = sumBody.choices[0].message.content;
    process.stdout.write(JSON.stringify({
      type: 'compaction_end',
      reason: 'threshold',
      result: { summary, tokensBefore: 162000, estimatedTokensAfter: 21000 },
    }) + '\\n');

    // Step 3: resumed post-compaction LLM call in the same turn
    const r3 = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Continue after compaction' }] }),
    });
    if (!r3.ok) throw new Error('Post-compaction resume call failed: ' + r3.status);
    const ansBody = await r3.json();
    const finalText = ansBody.choices[0].message.content;
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: finalText } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
    'utf8',
  );
  chmodSync(fakePi, 0o755);

  try {
    const connId = randomUUID();
    const connection: Connection = {
      id: connId,
      version: 1,
      name: 'PiMidTurn',
      kind: 'pi',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      protocol: 'openai-chat',
    };
    const pi = createPi(processes, runtimeRoot, async () => fakePi);

    const out = await pi.run({
      connection,
      modelId: 'deepseek-flash',
      contextWindow: 1_048_576,
      maxOutput: 16_384,
      protocol: 'openai-chat',
      credentials: { apiKey: 'sk-test' },
      messages: [
        { role: 'system', content: 'You are Helper.' },
        { role: 'user', content: 'Old turn 1' },
        { role: 'assistant', content: 'Old reply 1' },
        { role: 'user', content: 'Run long migration task' },
      ],
      tools: [],
      sessionMode: 'new_owned',
      autoCompactTargetTokens: 400_000,
      signal: AbortSignal.timeout(10_000),
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        throw new Error('no tools');
      },
      async ask() {
        throw new Error('no ask');
      },
    });

    const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      settings: Data;
      autoCompactEnabled: boolean;
    };
    observedSettings = captured.settings;
    observedAutoCompactEnabled = captured.autoCompactEnabled;

    assert.equal(observedAutoCompactEnabled, true);
    assert.deepEqual(observedSettings.compaction, {
      enabled: true,
      reserveTokens: 1_048_576 - 400_000,
    });
    assert.equal(out.text, 'Final answer after mid-turn compact.');
    assert.equal(out.nativeCompactions?.length, 1);
    assert.equal(out.nativeCompactions?.[0]?.beforeTokens, 162_000);
    assert.equal(out.nativeCompactions?.[0]?.afterTokens, 21_000);
    assert.equal(out.nativeCompactions?.[0]?.summary, 'Mid-turn summary preserving all 44 tool outcomes.');

    // Verify Step 3 upstream payload shrunk old history and injected the mid-turn summary!
    assert.equal(upstreamRequests.length, 3);
    const step3Msgs = upstreamRequests[2]?.messages as Array<{ role: string; content: string }>;
    assert.ok(
      step3Msgs.some(
        (m) => m.role === 'system' && m.content.includes('Mid-turn summary preserving all 44 tool outcomes.'),
      ),
      'Resumed post-compaction step must inject mid-turn summary into system prompt',
    );
    assert.equal(
      step3Msgs.some((m) => m.content === 'Old turn 1'),
      false,
      'Resumed post-compaction step must drop pre-compaction historical turns',
    );

    // Verify recordMidTurnNativeCompactions persists the mid-turn compaction & advances fingerprint cleanly.
    const bot = store.put<Bot>(STORE_TABLES.bots, makeBot({ id: 'bot-midturn' }));
    const session = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-midturn'));
    const msgs = makeMessages(bot.id, session.id, 6);
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    const oldFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      planMode: false,
    });
    store.put(STORE_TABLES.harness_sessions, {
      id: harnessKey,
      connectionId: connId,
      identityEpoch: 1,
      modelId: 'deepseek-flash',
      fingerprint: oldFp,
      handle: out.handle ?? randomUUID(),
    });
    const writtenDividers: Array<{ beforeTokens?: number; afterTokens?: number }> = [];
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => msgs,
      latestSessionReportedTokens: () => 21_500,
      writeMessage: (sess, role, body, fields) => {
        if (fields?.kind === 'compaction' && fields.compaction) {
          writtenDividers.push(fields.compaction);
        }
        return {
          id: `sys-${Date.now()}`,
          botId: bot.id,
          sessionId: sess.id,
          seq: 99,
          role,
          text: body,
          createdAt: Date.now(),
        };
      },
    });
    const run: Run = {
      id: 'run-midturn',
      request: {
        requestId: 'req-midturn',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: out.text ?? '',
      usage: out.usage,
      result: { nativeCompactions: out.nativeCompactions },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const recorded = compactor.recordMidTurnNativeCompactions(bot, session, run, out.nativeCompactions!, {
      currentTurnStartSeq: 5,
      expectedFingerprint: oldFp,
      expectedBotVersion: bot.version,
    });
    assert.equal(recorded.recorded, true);
    assert.equal(recorded.needsFollowUpCheck, false);
    assert.equal(writtenDividers.length, 1);
    assert.equal(writtenDividers[0]?.beforeTokens, 162_000);
    assert.equal(writtenDividers[0]?.afterTokens, 21_000);
    const savedHarness = store.get<{ id: string; fingerprint?: string }>(STORE_TABLES.harness_sessions, harnessKey);
    assert.notEqual(savedHarness?.fingerprint, oldFp);
    assert.equal(readCompactionGuard(store, session.id).ineffectiveCompactions, 0);

    // P0 #4 regression: Turn 1 (only [user #1, assistant #2]) must NOT cover Turn 1's own final answer.
    const turn1Session = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-turn1'));
    const turn1Msgs = makeMessages(bot.id, turn1Session.id, 2);
    const turn1Compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => turn1Msgs,
      latestSessionReportedTokens: () => 25_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
    });
    const turn1Res = turn1Compactor.recordMidTurnNativeCompactions(bot, turn1Session, run, out.nativeCompactions!, {
      currentTurnStartSeq: 1,
    });
    assert.equal(turn1Res.recorded, false, 'Turn 1 mid-turn compaction must not erase Turn 1 final answer');
    assert.equal(latestCompaction(store, bot.id, turn1Session.id), undefined);
    turn1Compactor.dispose();

    // P0 #4 regression: switchOnce must NOT advance harness_sessions.fingerprint.
    const switchSession = store.put<Session>(STORE_TABLES.bot_sessions, makeSession(bot.id, 'sess-switch'));
    const switchHarnessKey = computeHarnessSessionKey(bot.id, switchSession.id);
    store.put(STORE_TABLES.harness_sessions, {
      id: switchHarnessKey,
      connectionId: connId,
      identityEpoch: 1,
      modelId: 'deepseek-flash',
      fingerprint: oldFp,
      handle: randomUUID(),
    });
    const switchCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => makeMessages(bot.id, switchSession.id, 6),
      latestSessionReportedTokens: () => 25_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
    });
    const switchRes = switchCompactor.recordMidTurnNativeCompactions(bot, switchSession, run, out.nativeCompactions!, {
      currentTurnStartSeq: 5,
      expectedFingerprint: oldFp,
      expectedBotVersion: bot.version,
      switchOnce: true,
    });
    assert.equal(switchRes.recorded, true);
    assert.equal(
      store.get<{ id: string; fingerprint?: string }>(STORE_TABLES.harness_sessions, switchHarnessKey)?.fingerprint,
      oldFp,
      'switchOnce must leave owned harness_sessions fingerprint untouched',
    );
    switchCompactor.dispose();
    compactor.dispose();
  } finally {
    await processes.close();
    upstream.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: mid-turn overflow recovery, non-poisoning compact failure, endpoint override, empty summary rejection, and legacy functions block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-pi-cr-regressions-'));
  const runtimeRoot = join(dir, 'runtimes');
  const processes = new ChildProcesses();

  // Upstream server supporting overflow on call 1 -> compact on call 2 -> retry success on call 3,
  // plus custom endpoint path verification for compactSession.
  let mainAttempts = 0;
  let customEndpointHits = 0;
  let forceCompact500 = false;
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const url = req.url ?? '';
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role?: string; content?: string }>;
        tools?: unknown[];
      };
      if (url.startsWith('/custom-ep/')) {
        customEndpointHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ep',
            object: 'chat.completion',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'Custom endpoint summary.' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
        return;
      }
      const isCompact =
        !payload.tools &&
        (payload.messages ?? []).some(
          (m) => typeof m.content === 'string' && m.content.includes('Summarize this session'),
        );
      if (isCompact) {
        if (forceCompact500) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":{"message":"upstream compact failure"}}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-overflow-compact',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Recovered overflow summary.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 4000, completion_tokens: 60, total_tokens: 4060 },
          }),
        );
        return;
      }
      mainAttempts += 1;
      if (mainAttempts === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'This model maximum context length exceeded (context_length_exceeded)' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-recovered',
          object: 'chat.completion.chunk',
          choices: [
            { index: 0, delta: { role: 'assistant', content: 'Recovered after overflow.' }, finish_reason: null },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-recovered',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 18_000, completion_tokens: 25, total_tokens: 18_025 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  // Fake Pi script simulating:
  // - mode=overflow: call 1 -> 400 overflow -> message_end(error) -> compaction_start -> compact call -> compaction_end(reason:'overflow', willRetry:true) -> retry -> success
  // - mode=compact_fail: compaction_start -> compact call gets 500 -> compaction_end(aborted:true) -> normal call succeeds
  // - mode=empty_compact: compact RPC returns empty summary
  // - mode=functions_probe: compact RPC sends legacy `functions` array (must get 403)
  const fakePi = join(dir, 'fake-pi-cr.mjs');
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_PI_MODE || 'overflow';
const configDir = process.env.PI_CODING_AGENT_DIR;
const modelsCfg = JSON.parse(readFileSync(join(configDir, 'models.json'), 'utf8'));
const provider = modelsCfg.providers.tidehand;
const modelId = provider.models[0].id;
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') return send({ type: 'response', id: req.id, command: req.type, success: true, data: { id: modelId, provider: 'tidehand' } });
  if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction') return send({ type: 'response', id: req.id, command: req.type, success: true, data: {} });
  if (req.type === 'compact') {
    if (mode === 'empty_compact') {
      return send({ type: 'response', id: req.id, command: req.type, success: true, data: { summary: '   ' } });
    }
    if (mode === 'functions_probe') {
      const r = await fetch(provider.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Summarize' }], functions: [{ name: 'run_shell' }] }),
      });
      return send({ type: 'response', id: req.id, command: req.type, success: false, error: 'gateway_status_' + r.status });
    }
    const r = await fetch(provider.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Summarize this session' }] }),
    });
    const j = await r.json();
    return send({ type: 'response', id: req.id, command: req.type, success: true, data: { summary: j.choices[0].message.content } });
  }
  if (req.type === 'get_session_stats') {
    return send({ type: 'response', id: req.id, command: req.type, success: true, data: { contextUsage: { tokens: null } } });
  }
  if (req.type === 'prompt') {
    send({ type: 'response', id: req.id, command: req.type, success: true, data: {} });
    if (mode === 'overflow') {
      const r1 = await fetch(provider.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], stream: true }),
      });
      if (r1.status === 400) {
        send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'context_length_exceeded' } });
        send({ type: 'compaction_start', reason: 'overflow' });
        const rc = await fetch(provider.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Summarize this session' }] }),
        });
        const jc = await rc.json();
        const summary = jc.choices[0].message.content;
        send({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true, result: { summary, tokensBefore: 205000, estimatedTokensAfter: 18000 } });
        const r2 = await fetch(provider.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], stream: true }),
        });
        await r2.text();
        send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Recovered after overflow.' } });
      }
      send({ type: 'agent_settled' });
      return;
    }
    if (mode === 'compact_fail') {
      send({ type: 'compaction_start', reason: 'threshold' });
      const rc = await fetch(provider.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Summarize this session' }] }),
      });
      await rc.text();
      send({ type: 'compaction_end', reason: 'threshold', aborted: true, willRetry: false });
      const r2 = await fetch(provider.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], stream: true }),
      });
      await r2.text();
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Recovered after overflow.' } });
      send({ type: 'agent_settled' });
    }
  }
});
`,
    { mode: 0o755 },
  );

  try {
    const connId = randomUUID();
    const handle = randomUUID();
    const historyDir = join(runtimeRoot, connId, '1', handle, 'history');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(join(historyDir, `${handle}.jsonl`), '{"type":"session"}\n');

    const conn: Connection = {
      id: connId,
      version: 1,
      name: 'DeepSeek CR',
      kind: 'pi',
      provider: 'deepseek',
      authMode: 'api-key',
      protocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      executable: fakePi,
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
      updatedAt: Date.now(),
    };
    const runtime = createPi(processes, runtimeRoot);

    // 1. P0 #1: Mid-turn overflow recovery succeeds cleanly.
    const overflowOut = await runtime.run({
      connection: conn,
      modelId: 'deepseek-flash',
      protocol: 'openai-chat',
      contextWindow: 1_048_576,
      autoCompactTargetTokens: 400_000,
      sessionMode: 'resume_owned',
      handle,
      credentials: { apiKey: 'test', envVars: { FAKE_PI_MODE: 'overflow' } },
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'hi' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(overflowOut.text, 'Recovered after overflow.');
    assert.equal(overflowOut.nativeCompactions?.length, 1);

    // 2. P0 #3: Failed mid-turn compaction (500) must NOT poison the main turn.
    forceCompact500 = true;
    const failCompactOut = await runtime.run({
      connection: conn,
      modelId: 'deepseek-flash',
      protocol: 'openai-chat',
      contextWindow: 1_048_576,
      autoCompactTargetTokens: 400_000,
      sessionMode: 'resume_owned',
      handle,
      credentials: { apiKey: 'test', envVars: { FAKE_PI_MODE: 'compact_fail' } },
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'hi' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(failCompactOut.text, 'Recovered after overflow.');
    forceCompact500 = false;

    // 3. P0 #5: compactSession honors model.endpoint override and rejects empty summary.
    const epRes = await runtime.compactSession!({
      connection: conn,
      modelId: 'deepseek-flash',
      handle,
      endpoint: `http://127.0.0.1:${upstreamPort}/custom-ep`,
      protocol: 'openai-chat',
      credentials: { apiKey: 'test', envVars: { FAKE_PI_MODE: 'custom_ep' } },
      signal: new AbortController().signal,
    });
    assert.equal(epRes.status, 'compacted');
    assert.equal(epRes.summary, 'Custom endpoint summary.');
    assert.equal(customEndpointHits, 1);

    const emptyRes = await runtime.compactSession!({
      connection: conn,
      modelId: 'deepseek-flash',
      handle,
      protocol: 'openai-chat',
      credentials: { apiKey: 'test', envVars: { FAKE_PI_MODE: 'empty_compact' } },
      signal: new AbortController().signal,
    });
    assert.equal(emptyRes.status, 'failed');
    assert.equal(emptyRes.reason, 'empty_summary');

    // 4. P1 #6: compactProxy blocks legacy OpenAI `functions` array with 403.
    const fnRes = await runtime.compactSession!({
      connection: conn,
      modelId: 'deepseek-flash',
      handle,
      protocol: 'openai-chat',
      credentials: { apiKey: 'test', envVars: { FAKE_PI_MODE: 'functions_probe' } },
      signal: new AbortController().signal,
    });
    assert.equal(fnRes.status, 'failed');
    assert.match(fnRes.reason ?? '', /MODEL_TOOL_DENIED|gateway_status_403/);
  } finally {
    await processes.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
