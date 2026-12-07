import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { computeHarnessSessionKey } from '../context/session-keys';
import { createHostCompactionSummarizer } from '../core/host/compaction-summarizer';
import { createClaude } from '../models/claude';
import { createModels } from '../models/index';
import { ChildProcesses } from '../models/process';
import type { OwnedSession, Runtime, RuntimeCompactionInput, Secrets } from '../models/types';
import { openWorkspace } from '../storage/sqlite';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { computeBotContextFingerprint, type Bot, type Message, type Session } from './bots/types';
import { latestCompaction } from './context';

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

function makeMessages(botId: string, sessionId: string): Message[] {
  return Array.from({ length: 6 }, (_, i) => ({
    id: `${sessionId}-m${i + 1}`,
    botId,
    sessionId,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Conversation turn ${i + 1} discussing project architecture, release steps, deployment checks, database schema invariants, and verification details across multiple modules and workspaces.`,
    createdAt: i + 1,
  }));
}

test('P1-A: native_cli warm compaction executes through createModels + summarizer and advances harness_sessions fingerprint in place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-native-compact-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  const compactCalls: RuntimeCompactionInput[] = [];
  const stubCodexRuntime: Runtime = {
    tools: true,
    async run() {
      throw new Error('cold run should not be called when native compaction succeeds');
    },
    async compactSession(input) {
      compactCalls.push(input);
      return {
        status: 'compacted',
        summary: 'Native Codex thread compacted: retained deployment rules and open verification items.',
        updatedHandle: 'acct-1:v2:thread-rotated-42',
        usage: { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 120 },
      };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { codex: stubCodexRuntime },
  });
  try {
    const bot: Bot = {
      id: 'bot-codex',
      name: 'Codex Bot',
      role: 'Engineer',
      version: 2,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-codex-1',
      version: 1,
      botId: bot.id,
      title: 'Codex Chat',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 3,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-codex',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'local',
      accountFingerprint: 'acct-1',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    const initialFingerprint = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: undefined,
      planMode: false,
    });
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-codex',
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      fingerprint: initialFingerprint,
      handle: 'acct-1:v2:thread-initial-1',
    });

    const summarizer = createHostCompactionSummarizer(models);
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 110_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => summarizer,
    });

    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });

    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0]!.handle, 'acct-1:v2:thread-initial-1');
    assert.equal(compactCalls[0]!.modelId, 'gpt-5.4');

    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest, 'compaction record should be persisted');
    assert.equal(latest.nativeInPlace, true);
    assert.match(latest.summary, /Native Codex thread compacted/);

    const updatedOwned = store.get<OwnedSession>('harness_sessions', harnessKey);
    assert.ok(updatedOwned, 'owned session must remain intact');
    assert.equal(updatedOwned.handle, 'acct-1:v2:thread-rotated-42');
    const expectedNextFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      compactionId: latest.id,
      planMode: false,
    });
    assert.equal(updatedOwned.fingerprint, expectedNextFp);
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: native_cli compaction falls back transparently to cold host summary when native compaction fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-fallback-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  let coldExecuted = 0;
  const stubClaudeRuntime: Runtime = {
    tools: true,
    async run(input) {
      coldExecuted += 1;
      input.sent();
      input.accepted();
      return { text: 'Cold summary fallback preserving all critical tasks, files, and user constraints cleanly.' };
    },
    async compactSession() {
      return { status: 'failed', reason: 'cli_timeout' };
    },
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes: { claude: stubClaudeRuntime },
  });
  try {
    const bot: Bot = {
      id: 'bot-claude-fb',
      name: 'Claude Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-claude', modelId: 'claude-sonnet-5' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-claude-fb',
      version: 1,
      botId: bot.id,
      title: 'Claude Fallback',
      visibility: 'private',
      purpose: 'chat',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    store.put('model_connections', {
      id: 'conn-claude',
      version: 1,
      name: 'Claude',
      kind: 'claude',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      secretId: 'sec-claude',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put('models', {
      id: 'conn-claude:claude-sonnet-5',
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      modelKey: 'anthropic/claude-sonnet-5',
      name: 'Claude Sonnet 5',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: ['low', 'medium', 'high'],
      contextWindow: 1_000_000,
    });
    await secrets.set('sec-claude', JSON.stringify({ apiKey: 'sk-ant-test' }));
    const initialFp = computeBotContextFingerprint({
      botId: bot.id,
      version: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionHistoryEpoch: 0,
      compactionId: undefined,
      planMode: false,
    });
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-5',
      fingerprint: initialFp,
      handle: 'claude-sess-1',
    });

    const summarizer = createHostCompactionSummarizer(models);
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_b, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 850_000,
      writeMessage: (sess, role, body) => ({
        id: `sys-${sess.id}`,
        botId: bot.id,
        sessionId: sess.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => summarizer,
    });

    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });

    assert.equal(coldExecuted, 1, 'should transparently fall back to cold host summary');
    const latest = latestCompaction(store, bot.id, session.id);
    assert.ok(latest);
    assert.equal(latest.nativeInPlace, undefined);
    assert.match(latest.summary, /Cold summary fallback/);
    // Owned session fingerprint remains at old value so next turn safely rotates rather than resuming uncompacted handle.
    assert.equal(store.get<OwnedSession>('harness_sessions', harnessKey)?.fingerprint, initialFp);
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: claude runtime compactSession executes /compact via claude-sdk-worker with tools disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1a-claude-worker-'));
  const processes = new ChildProcesses();
  try {
    const fakeSdkPath = join(dir, 'fake-claude-sdk.mjs');
    writeFileSync(
      fakeSdkPath,
      [
        'export async function* query({ prompt, options }) {',
        '  let receivedPrompt = "";',
        '  for await (const msg of prompt) {',
        '    receivedPrompt = msg?.message?.content ?? "";',
        '  }',
        '  if (options.persistSession !== true || options.resume !== "sess-orig-1") {',
        '    throw new Error("missing resume/persistSession");',
        '  }',
        '  if (!Array.isArray(options.tools) || options.tools.length !== 0 || options.strictMcpConfig !== true) {',
        '    throw new Error("tools/strictMcpConfig not isolated");',
        '  }',
        '  yield { type: "system", subtype: "init", session_id: "sess-compacted-2" };',
        '  yield { type: "system", subtype: "compact_boundary" };',
        '  yield { type: "result", subtype: "success", is_error: false, result: `Compacted via ${receivedPrompt}`, usage: { input_tokens: 500, cache_read_input_tokens: 450, output_tokens: 80 } };',
        '}',
      ].join('\n'),
      'utf8',
    );

    const claude = createClaude(processes, join(dir, 'profiles'));
    const result = await claude.compactSession!({
      connection: {
        id: 'conn-c1',
        version: 1,
        name: 'Claude API',
        kind: 'claude',
        enabled: true,
        identityEpoch: 1,
        authMode: 'api-key',
        executable: fakeSdkPath,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'claude-sonnet-5',
      handle: 'sess-orig-1',
      credentials: { apiKey: 'sk-ant-test-key' },
      instructions: 'preserve release checklist',
      signal: AbortSignal.timeout(15_000),
    });

    assert.equal(result.status, 'compacted');
    assert.equal(result.updatedHandle, 'sess-compacted-2');
    assert.equal(result.summary, 'Compacted via /compact preserve release checklist');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
