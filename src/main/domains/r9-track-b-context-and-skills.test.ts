import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { computeHarnessSessionKey } from '../context/session-keys';
import { WORKSPACE_DOC_SNAPSHOTS_TABLE } from '../context/workspace-instructions-snapshot';
import { dispatch } from '../models/dispatch';
import { resolveFallbackCompactionSummary } from '../models/dispatch-overflow';
import { createModels } from '../models/index';
import type { Connection, Kind, Model, OwnedSession, Runtime, Secrets } from '../models/types';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createBots, type Message, type Session } from './bots';
import { createBotAutoCompactor, extractAuthoritativeNativeAfterTokens } from './bots/auto-compaction';
import { createBotRunLifecycle } from './bots/run-lifecycle';
import type { Bot } from './bots/types';
import { readCompactionGuard } from './compaction-guard';
import { latestCompaction, persistCompaction } from './context';
import { createFlows } from './flows';
import { createSkills } from './skills';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

function makeMessages(botId: string, sessionId: string, count = 6): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${sessionId}-m${i + 1}`,
    botId,
    sessionId,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Conversation turn ${i + 1} covering architecture milestones, schema invariants, deployment checks, and verification plans across modules.`,
    createdAt: i + 1,
  }));
}

test('R9-P1-1: extractAuthoritativeNativeAfterTokens reads strictly contextTokens without falling back to billing fields', () => {
  assert.equal(extractAuthoritativeNativeAfterTokens(undefined), undefined);
  assert.equal(extractAuthoritativeNativeAfterTokens({}), undefined);
  assert.equal(
    extractAuthoritativeNativeAfterTokens({
      inputTokens: 95_000,
      outputTokens: 1_200,
      cacheReadTokens: 80_000,
      totalTokens: 96_200,
      prompt_tokens: 95_000,
      input_tokens: 95_000,
    }),
    undefined,
  );
  assert.equal(extractAuthoritativeNativeAfterTokens({ contextTokens: 0 }), undefined);
  assert.equal(extractAuthoritativeNativeAfterTokens({ contextTokens: -50 }), undefined);
  assert.equal(extractAuthoritativeNativeAfterTokens({ contextTokens: Number.NaN }), undefined);
  assert.equal(extractAuthoritativeNativeAfterTokens({ contextTokens: Number.POSITIVE_INFINITY }), undefined);
  assert.equal(extractAuthoritativeNativeAfterTokens({ contextTokens: 12_345.6, inputTokens: 90_000 }), 12_346);
});

test('R9-P1-1: native auto and manual compaction ignore billing inputTokens when contextTokens is omitted and honor authoritative contextTokens when present', async () => {
  const dir = makeTempDir('tidehand-r9-p1-1-');
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const connClaude: Connection = {
      id: 'conn-claude',
      version: 1,
      name: 'Claude Native',
      kind: 'claude',
      identityEpoch: 1,
      enabled: true,
      authMode: 'local',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelClaude: Model = {
      id: 'conn-claude:claude-sonnet-4-6',
      connectionId: 'conn-claude',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'anthropic/claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      source: 'catalog',
      available: true,
      verified: true,
      contextWindow: 100_000,
      tools: true,
      efforts: ['medium'],
    };
    store.put('model_connections', connClaude);
    store.put('models', modelClaude);

    const bot: Bot = {
      id: 'bot-r9-p1-1',
      name: 'Compact Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: connClaude.id, modelId: modelClaude.modelId },
      autoCompactThreshold: 0.8,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const sessionAuto: Session = {
      id: 'sess-r9-p1-1-auto',
      version: 1,
      botId: bot.id,
      title: 'Auto Compact',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 1,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const sessionManual: Session = {
      id: 'sess-r9-p1-1-manual',
      version: 1,
      botId: bot.id,
      title: 'Manual Compact',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 1,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put(STORE_TABLES.bots, bot);
    store.put(STORE_TABLES.bot_sessions, sessionAuto);
    store.put(STORE_TABLES.bot_sessions, sessionManual);
    for (const msg of [...makeMessages(bot.id, sessionAuto.id), ...makeMessages(bot.id, sessionManual.id)]) {
      store.put(STORE_TABLES.messages, msg);
    }

    let nextUsage: Record<string, unknown> = {
      inputTokens: 92_000,
      outputTokens: 1_000,
      cacheReadTokens: 80_000,
      totalTokens: 93_000,
    };
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (bId, sId) =>
        store
          .list<Message>(STORE_TABLES.messages)
          .filter((m) => m.botId === bId && m.sessionId === sId)
          .sort((a, b) => a.seq - b.seq),
      latestSessionReportedTokens: () => 90_000,
      writeMessage: (sess, role, body, fields) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `msg-${sess.id}-${Date.now()}-${Math.random()}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: (sess.nextSeq ?? 1) + 1,
          role,
          text: body,
          createdAt: Date.now(),
          ...fields,
        }),
      getCompactionSummarizer: () => async (req) => {
        req.onNativeCompacted?.({ usage: nextUsage });
        return 'Compact summary: preserved key decisions and open follow-ups.';
      },
    });

    // 1. Auto-compaction with billing-only usage (no contextTokens) must fall back to estimated afterTokens and never trip ineffective guard.
    await compactor.runAutoCompactAsync(bot.id, sessionAuto.id, { selectionOverride: bot.selection });
    const autoCompacted = latestCompaction(store, bot.id, sessionAuto.id);
    assert.ok(autoCompacted, 'Expected auto compaction record');
    assert.equal(autoCompacted.afterTokensEstimated, true);
    assert.ok(
      autoCompacted.afterTokens < 50_000,
      `Expected estimated afterTokens well below billing inputTokens, got ${autoCompacted.afterTokens}`,
    );
    const guard = readCompactionGuard(store, sessionAuto.id);
    assert.notEqual(guard?.state, 'tripped_ineffective', 'Billing inputTokens must not trip ineffective guard');

    // 2. Manual compaction with billing-only usage also falls back to estimated afterTokens.
    const manualEstimated = await compactor.runManualCompact({
      botId: bot.id,
      sessionId: sessionManual.id,
      getActiveBot: () => bot,
      getActiveSession: () => sessionManual,
      ensureNoActiveRun: () => {},
    });
    assert.equal(manualEstimated.afterTokensEstimated, true);
    assert.ok(manualEstimated.afterTokens < 50_000);

    // 3. Manual compaction with authoritative contextTokens (e.g. Pi get_session_stats) records exact contextTokens.
    const sessionAuth: Session = {
      id: 'sess-r9-p1-1-auth',
      version: 1,
      botId: bot.id,
      title: 'Authoritative Compact',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 1,
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put(STORE_TABLES.bot_sessions, sessionAuth);
    for (const msg of makeMessages(bot.id, sessionAuth.id)) {
      store.put(STORE_TABLES.messages, msg);
    }
    nextUsage = { contextTokens: 14_321, inputTokens: 88_000, totalTokens: 89_000 };
    const manualAuthoritative = await compactor.runManualCompact({
      botId: bot.id,
      sessionId: sessionAuth.id,
      getActiveBot: () => bot,
      getActiveSession: () => sessionAuth,
      ensureNoActiveRun: () => {},
    });
    assert.equal(manualAuthoritative.afterTokens, 14_321);
    assert.equal(manualAuthoritative.afterTokensEstimated, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9-P1-2: rewindCommit, editAndResend, and deleteMessage clear syncWatermark and frozen memory/workspace doc snapshots', async () => {
  const dir = makeTempDir('tidehand-r9-p1-2-data-');
  const workspaceDir = makeTempDir('tidehand-r9-p1-2-ws-');
  writeFileSync(join(workspaceDir, 'AGENTS.md'), '# Rules v1\nUse old rule.', 'utf8');

  const store = openWorkspace(join(dir, 'state.sqlite'));
  let clock = 1_700_000_000_000;
  let memoryText = 'Initial memory fact v1';
  let memoryEpoch = 1;
  const runtime = createRuntime(store, () => clock);
  const bots = createBots(
    store,
    runtime.runs,
    () => ({
      items: [{ id: 'mem-1', text: memoryText, kind: 'fact', tier: 'essential', updatedAt: clock }],
      essentialItems: [{ id: 'mem-1', text: memoryText, kind: 'fact', tier: 'essential', updatedAt: clock }],
      epoch: memoryEpoch,
      searchableCount: 0,
    }),
    () => {},
    undefined,
    { dataRoot: dir, now: () => clock },
  );

  try {
    const bot = bots.handlers['bots.save']!({
      name: 'Reset Bot',
      role: 'Helpful assistant',
      workspacePath: workspaceDir,
    }) as Bot;
    const session = bots.handlers['conversations.create']!({ botId: bot.id, title: 'Snapshot Reset' }) as Session;
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);

    const seedFrozenRuntimeArtifacts = (lastDelegationSeq: number) => {
      const current = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
      store.put<Session>(STORE_TABLES.bot_sessions, {
        ...current,
        syncWatermark: {
          memoryEpoch: 1,
          memoryDate: '2026-01-01',
          compactionId: 'root',
          snapshotAnchorKey: 'root',
          rosterFingerprint: 'roster-old',
          profileVersion: 1,
          lastDelegationSeq,
          capabilityFingerprint: 'cap-old',
          workspaceDocDigest: 'doc-old',
        },
      });
      store.put(STORE_TABLES.memory_session_snapshots, {
        id: `bot_chat:${bot.id}:${session.id}:root:11`,
        scopeKind: 'bot_chat',
        botId: bot.id,
        sessionId: session.id,
        compactionKey: 'root',
        frozenDate: '2026-01-01',
        frozenMemoryEpoch: 1,
        frozenItems: [{ id: 'mem-1', content: 'Initial memory fact v1', kind: 'fact' }],
        renderedBlock: 'Initial memory fact v1',
        createdAt: clock,
        lastUsedAt: clock,
        deltaCount: 0,
      });
      store.put(WORKSPACE_DOC_SNAPSHOTS_TABLE, {
        id: `bot_chat:${bot.id}:${session.id}:root`,
        scopeKind: 'bot_chat',
        botId: bot.id,
        sessionId: session.id,
        compactionKey: 'root',
        fileName: 'AGENTS.md',
        content: '# Rules v1\nUse old rule.',
        digest: 'doc-old',
        createdAt: clock,
        lastUsedAt: clock,
      });
      store.put(STORE_TABLES.harness_sessions, {
        id: harnessKey,
        handle: 'stale-handle',
        connectionId: 'conn-1',
        updatedAt: clock,
      });
    };

    const assertCleared = (label: string) => {
      const freshSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
      assert.equal(freshSession.syncWatermark, undefined, `${label}: syncWatermark must be cleared`);
      assert.equal(
        store
          .list(STORE_TABLES.memory_session_snapshots)
          .filter((row) => (row as { sessionId?: string }).sessionId === session.id).length,
        0,
        `${label}: memory_session_snapshots must be cleared`,
      );
      assert.equal(
        store
          .list(WORKSPACE_DOC_SNAPSHOTS_TABLE)
          .filter((row) => (row as { sessionId?: string }).sessionId === session.id).length,
        0,
        `${label}: workspace_doc_snapshots must be cleared`,
      );
      assert.equal(
        store.get(STORE_TABLES.harness_sessions, harnessKey),
        undefined,
        `${label}: harness_sessions must be cleared`,
      );
    };

    // 1. deleteMessage clears syncWatermark and frozen snapshots.
    const m1 = store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-1',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'user',
      text: 'First turn',
      createdAt: clock,
    });
    const m2 = store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-2',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'assistant',
      text: 'First reply',
      createdAt: clock + 1,
    });
    seedFrozenRuntimeArtifacts(10);
    clock += 1000;
    bots.handlers['conversations.deleteMessage']!({ botId: bot.id, sessionId: session.id, messageId: m2.id });
    assertCleared('deleteMessage');

    // 2. editAndResend clears syncWatermark and frozen snapshots.
    seedFrozenRuntimeArtifacts(20);
    clock += 1000;
    const editRes = bots.handlers['conversations.editAndResend']!({
      botId: bot.id,
      sessionId: session.id,
      messageId: m1.id,
      text: 'Edited first turn',
      requestId: 'req-edit-1',
    }) as { runId: string };
    assertCleared('editAndResend');
    // Settle the run started by editAndResend so rewind can proceed.
    const editRun = store.get<Run>(STORE_TABLES.runs, editRes.runId)!;
    store.put<Run>(STORE_TABLES.runs, { ...editRun, status: 'succeeded', endedAt: clock + 5 });

    // 3. rewindCommit clears syncWatermark and frozen snapshots, and next cold prepare freezes latest memory/AGENTS.md + includes new delegation at lower seq.
    const m3 = store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-3',
      botId: bot.id,
      sessionId: session.id,
      seq: 3,
      role: 'user',
      text: 'Second turn to rewind',
      createdAt: clock + 10,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-4',
      botId: bot.id,
      sessionId: session.id,
      seq: 4,
      role: 'assistant',
      text: 'Second reply',
      createdAt: clock + 11,
    });
    seedFrozenRuntimeArtifacts(50);
    clock += 1000;
    await bots.handlers['conversations.rewindCommit']!({
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: m3.id,
      restoreFiles: false,
    });
    assertCleared('rewindCommit');

    // Update memory + AGENTS.md, add a new delegation at seq 2 (< old stale watermark 50), and prepare next cold turn.
    memoryText = 'Updated memory fact v2';
    memoryEpoch = 2;
    writeFileSync(join(workspaceDir, 'AGENTS.md'), '# Rules v2\nUse fresh rule after rewind.', 'utf8');
    store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-del-new',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'assistant',
      kind: 'delegation_result',
      text: 'Delegated summary',
      delegation: {
        taskId: 'task-post-rewind',
        childRunId: 'child-run-post-rewind',
        targetBotId: 'worker-bot',
        targetBotName: 'Worker Bot',
        status: 'succeeded',
        requestSummary: 'Audit',
        resultExcerpt: 'Fresh post-rewind delegation payload',
      },
      createdAt: clock + 5,
    });
    const nextUser = store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-next',
      botId: bot.id,
      sessionId: session.id,
      seq: 3,
      role: 'user',
      text: 'Continue after rewind',
      createdAt: clock + 10,
    });
    const nextRun: Run = {
      id: 'run-post-rewind',
      request: {
        requestId: 'req-post-rewind',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: nextUser.text, messageId: nextUser.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: clock + 10,
      updatedAt: clock + 10,
    };
    const prepared = await bots.prepare(nextRun);
    const systemPrompt = prepared.messages.find((m) => m.role === 'system')?.content ?? '';
    const userPrompt = prepared.messages[prepared.messages.length - 1]?.content ?? '';
    assert.match(systemPrompt, /Updated memory fact v2/u);
    assert.match(systemPrompt, /Use fresh rule after rewind\./u);
    assert.match(userPrompt, /Fresh post-rewind delegation payload/u);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('R9-P1-3: Host/Pi compaction summary survives explicit model switch, avoids duplicate injection on same-connection cold start, and never leaks under strict_always_ask', async () => {
  const dir = makeTempDir('tidehand-r9-p1-3-');
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  const capturedByConn = new Map<string, string[]>();

  const capturingPiRuntime: Runtime = {
    tools: true,
    async run(input) {
      const sys = input.messages.find((m) => m.role === 'system')?.content ?? '';
      const bucket = capturedByConn.get(input.connection.id) ?? [];
      bucket.push(sys);
      capturedByConn.set(input.connection.id, bucket);
      input.sent();
      input.accepted();
      return { text: 'OK' };
    },
  };
  const unusedRuntime: Runtime = {
    tools: true,
    async run() {
      throw new Error('unused runtime');
    },
  };
  const runtimes: Record<Kind, Runtime> = {
    pi: capturingPiRuntime,
    claude: unusedRuntime,
    codex: unusedRuntime,
    opencode: unusedRuntime,
    antigravity: unusedRuntime,
    'acp-plugin': unusedRuntime,
  };
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    startRuntimeUpdateScheduler: false,
    runtimes,
  });

  try {
    const connA: Connection = {
      id: 'conn-openai-a',
      version: 1,
      name: 'OpenAI A',
      kind: 'pi',
      provider: 'openai',
      identityEpoch: 1,
      enabled: true,
      authMode: 'api-key',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelA: Model = {
      id: 'conn-openai-a:gpt-5.4',
      connectionId: connA.id,
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      source: 'catalog',
      available: true,
      verified: true,
      contextWindow: 128_000,
      tools: true,
      efforts: ['medium'],
    };
    const connB: Connection = {
      id: 'conn-anthropic-b',
      version: 1,
      name: 'Anthropic B',
      kind: 'pi',
      provider: 'anthropic',
      identityEpoch: 1,
      enabled: true,
      authMode: 'api-key',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelB: Model = {
      id: 'conn-anthropic-b:claude-sonnet-4-6',
      connectionId: connB.id,
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'anthropic/claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      source: 'catalog',
      available: true,
      verified: true,
      contextWindow: 200_000,
      tools: true,
      efforts: ['medium'],
    };
    store.put('model_connections', connA);
    store.put('models', modelA);
    store.put('model_connections', connB);
    store.put('models', modelB);
    await secrets.set(`model-conn:${connA.id}`, 'sk-test-a');
    await secrets.set(`model-conn:${connB.id}`, 'sk-test-b');

    const bot: Bot = {
      id: 'bot-r9-p1-3',
      name: 'Switch Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: connA.id, modelId: modelA.modelId },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-r9-p1-3',
      version: 1,
      botId: bot.id,
      title: 'Model Switch Compaction',
      visibility: 'private',
      purpose: 'chat',
      historyEpoch: 1,
      nextSeq: 8,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put(STORE_TABLES.bots, bot);
    store.put(STORE_TABLES.bot_sessions, session);
    const msgs = makeMessages(bot.id, session.id, 6);
    for (const msg of msgs) store.put(STORE_TABLES.messages, msg);

    const uniqueSummary = 'COMPACTION_SUMMARY_MARKER_R9_P1_3: agreed on v2 storage layout and rollback steps.';
    // Persist a non-native (Host/Pi) compaction covering turns 1..4.
    const compacted = persistCompaction(store, {
      botId: bot.id,
      sessionId: session.id,
      messages: msgs.slice(0, 4),
      beforeTokens: 40_000,
      summaryOverride: uniqueSummary,
      nativeInPlace: false,
      skipLowYieldCheck: true,
    });

    const userNext = store.put<Message>(STORE_TABLES.messages, {
      id: 'sess-r9-p1-3-u7',
      botId: bot.id,
      sessionId: session.id,
      seq: 7,
      role: 'user',
      text: 'What was our agreed storage layout?',
      createdAt: 100,
    });

    const autoCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (bId, sId) =>
        store
          .list<Message>(STORE_TABLES.messages)
          .filter((m) => m.botId === bId && m.sessionId === sId)
          .sort((a, b) => a.seq - b.seq),
      latestSessionReportedTokens: () => undefined,
      writeMessage: (sess, role, body, fields) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `out-${Date.now()}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: (sess.nextSeq ?? 1) + 1,
          role,
          text: body,
          createdAt: Date.now(),
          ...fields,
        }),
    });
    const lifecycle = createBotRunLifecycle({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      getActiveBot: () => store.get<Bot>(STORE_TABLES.bots, bot.id)!,
      getSession: () => store.get<Session>(STORE_TABLES.bot_sessions, session.id)!,
      sessionMessages: (bId, sId) =>
        store
          .list<Message>(STORE_TABLES.messages)
          .filter((m) => m.botId === bId && m.sessionId === sId)
          .sort((a, b) => a.seq - b.seq),
      writeMessage: (sess, role, body, fields) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `out-${Date.now()}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: (sess.nextSeq ?? 1) + 1,
          role,
          text: body,
          createdAt: Date.now(),
          ...fields,
        }),
      scheduleDigests: {
        listUnreadScheduleDigests: () => [],
        markDigestsConsumed: () => {},
        recordDigest: () => undefined,
      } as unknown as Parameters<typeof createBotRunLifecycle>[0]['scheduleDigests'],
      autoCompactor,
    });

    const harnessKey = computeHarnessSessionKey(bot.id, session.id);

    // 1. Same-connection cold start (!wantOwned && !changedDestination): summary must appear strictly ONCE (no duplication).
    const runSameConn: Run = {
      id: 'run-same-conn',
      request: {
        requestId: 'req-same-conn',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: userNext.text, messageId: userNext.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 100,
      updatedAt: 100,
    };
    const prepSame = await lifecycle.prepare(runSameConn);
    assert.equal(prepSame.metadata?.fallbackCompactionSummary, compacted.summary);
    const execSame: Execution = {
      run: runSameConn,
      prepared: prepSame,
      signal: new AbortController().signal,
      attempt: () => 'att-same',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow', approved: true }),
    };
    await dispatch(store, secrets, runtimes, execSame);
    const sameSys = capturedByConn.get(connA.id)?.[0] ?? '';
    assert.equal(
      sameSys.split(uniqueSummary).length - 1,
      1,
      'Same-connection cold start must include compaction summary strictly once without duplication',
    );

    // Seed owned session pointing at connA to simulate an existing conversation prior to model switch.
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: connA.id,
      identityEpoch: connA.identityEpoch,
      modelId: modelA.modelId,
      handle: 'pi-session-a',
      fingerprint: prepSame.contextFingerprint!,
      updatedAt: 101,
    });

    // 2. Explicit model switch from connA -> connB under default ask_on_cross_provider preserves compaction summary.
    const runSwitch: Run = {
      id: 'run-switch-b',
      request: {
        requestId: 'req-switch-b',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        modelOverride: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
        input: { text: userNext.text, messageId: userNext.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 110,
      updatedAt: 110,
    };
    const prepSwitch = await lifecycle.prepare(runSwitch);
    assert.equal(prepSwitch.metadata?.fallbackCompactionSummary, compacted.summary);
    const execSwitch: Execution = {
      run: runSwitch,
      prepared: prepSwitch,
      signal: new AbortController().signal,
      attempt: () => 'att-switch',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow', approved: true }),
    };
    await dispatch(store, secrets, runtimes, execSwitch);
    const switchSys = capturedByConn.get(connB.id)?.[0] ?? '';
    assert.equal(
      switchSys.split(uniqueSummary).length - 1,
      1,
      'Explicit model switch after Host/Pi compaction must retain compaction summary in handoff prompt',
    );

    // 3. Under strict_always_ask, cross-provider switch must NOT leak compaction summary into handoff prompt.
    await models.handlers['models.setHandoffPolicy']!({ policy: 'strict_always_ask' });
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: connA.id,
      identityEpoch: connA.identityEpoch,
      modelId: modelA.modelId,
      handle: 'pi-session-a',
      fingerprint: prepSame.contextFingerprint!,
      updatedAt: 120,
    });
    const runStrict: Run = {
      id: 'run-strict-b',
      request: {
        requestId: 'req-strict-b',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        modelOverride: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
        input: { text: userNext.text, messageId: userNext.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 130,
      updatedAt: 130,
    };
    const prepStrict = await lifecycle.prepare(runStrict);
    const execStrict: Execution = {
      run: runStrict,
      prepared: prepStrict,
      signal: new AbortController().signal,
      attempt: () => 'att-strict',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow', approved: true }),
    };
    await dispatch(store, secrets, runtimes, execStrict);
    const strictSys = capturedByConn.get(connB.id)?.[1] ?? '';
    assert.equal(
      strictSys.includes(uniqueSummary),
      false,
      'strict_always_ask cross-provider handoff must never leak compaction summary',
    );
  } finally {
    await models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9-P1-3: cross-provider handoff redacts inline secrets in fallbackCompactionSummary while preserving normal summary text', async () => {
  const apiSecret = 'sk-proj-secret1234567890abcdef';
  const bearerSecret = 'Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890';
  const safeBody = 'Agreed on v2 storage layout, schema migration order, and rollback checklist.';
  const rawSummary = `Compacted conversation summary:\n${safeBody} Debug token ${apiSecret} and ${bearerSecret}.`;

  // 1. Direct helper checks: cross-provider bounded handoff redacts secrets; same-provider & cold start keep prose; gated paths return undefined.
  const crossProvider = resolveFallbackCompactionSummary({
    wantOwned: false,
    emergencyOverride: false,
    changedDestination: true,
    restrictHistory: false,
    preserveBoundedHistory: true,
    sameProviderFallback: false,
    handoffPolicy: 'ask_on_cross_provider',
    rawSummary,
  });
  assert.ok(crossProvider, 'Expected cross-provider compaction summary');
  assert.equal(crossProvider.includes(apiSecret), false, 'Cross-provider summary must redact sk-... key');
  assert.equal(crossProvider.includes(bearerSecret), false, 'Cross-provider summary must redact Bearer token');
  assert.equal(crossProvider.split('[REDACTED]').length - 1, 2, 'Expected both inline secrets to be redacted');
  assert.equal(crossProvider.includes(safeBody), true, 'Non-sensitive summary prose must be preserved intact');

  const sameProvider = resolveFallbackCompactionSummary({
    wantOwned: false,
    emergencyOverride: false,
    changedDestination: true,
    restrictHistory: false,
    preserveBoundedHistory: true,
    sameProviderFallback: true,
    handoffPolicy: 'ask_on_cross_provider',
    rawSummary,
  });
  assert.equal(sameProvider, rawSummary, 'Same-provider bounded handoff should preserve summary verbatim');

  assert.equal(
    resolveFallbackCompactionSummary({
      wantOwned: true,
      emergencyOverride: false,
      changedDestination: false,
      restrictHistory: false,
      preserveBoundedHistory: false,
      sameProviderFallback: false,
      handoffPolicy: 'ask_on_cross_provider',
      rawSummary,
    }),
    undefined,
  );
  assert.equal(
    resolveFallbackCompactionSummary({
      wantOwned: false,
      emergencyOverride: true,
      changedDestination: false,
      restrictHistory: false,
      preserveBoundedHistory: false,
      sameProviderFallback: false,
      handoffPolicy: 'ask_on_cross_provider',
      rawSummary,
    }),
    undefined,
  );
  assert.equal(
    resolveFallbackCompactionSummary({
      wantOwned: false,
      emergencyOverride: false,
      changedDestination: true,
      restrictHistory: false,
      preserveBoundedHistory: true,
      sameProviderFallback: false,
      handoffPolicy: 'strict_always_ask',
      rawSummary,
    }),
    undefined,
  );

  // 2. End-to-end dispatch check across providers (OpenAI -> Anthropic, preserveBoundedHistory && !sameProviderFallback).
  const dir = makeTempDir('tidehand-r9-p1-3-redact-');
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const secrets = memorySecrets();
  let capturedAnthropicSystem = '';

  const capturingPiRuntime: Runtime = {
    tools: true,
    async run(input) {
      capturedAnthropicSystem = input.messages.find((m) => m.role === 'system')?.content ?? '';
      input.sent();
      input.accepted();
      return { text: 'OK' };
    },
  };
  const unusedRuntime: Runtime = {
    tools: true,
    async run() {
      throw new Error('unused runtime');
    },
  };
  const runtimes: Record<Kind, Runtime> = {
    pi: capturingPiRuntime,
    claude: unusedRuntime,
    codex: unusedRuntime,
    opencode: unusedRuntime,
    antigravity: unusedRuntime,
    'acp-plugin': unusedRuntime,
  };

  try {
    const connA: Connection = {
      id: 'conn-openai-redact-a',
      version: 1,
      name: 'OpenAI A',
      kind: 'pi',
      provider: 'openai',
      identityEpoch: 1,
      enabled: true,
      authMode: 'api-key',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelA: Model = {
      id: 'conn-openai-redact-a:gpt-5.4',
      connectionId: connA.id,
      identityEpoch: 1,
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      source: 'catalog',
      available: true,
      verified: true,
      contextWindow: 128_000,
      tools: true,
      efforts: ['medium'],
    };
    const connB: Connection = {
      id: 'conn-anthropic-redact-b',
      version: 1,
      name: 'Anthropic B',
      kind: 'pi',
      provider: 'anthropic',
      identityEpoch: 1,
      enabled: true,
      authMode: 'api-key',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelB: Model = {
      id: 'conn-anthropic-redact-b:claude-sonnet-4-6',
      connectionId: connB.id,
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'anthropic/claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      source: 'catalog',
      available: true,
      verified: true,
      contextWindow: 200_000,
      tools: true,
      efforts: ['medium'],
    };
    store.put('model_connections', connA);
    store.put('models', modelA);
    store.put('model_connections', connB);
    store.put('models', modelB);
    await secrets.set(`model-conn:${connA.id}`, 'sk-test-a');
    await secrets.set(`model-conn:${connB.id}`, 'sk-test-b');

    const botId = 'bot-r9-p1-3-redact';
    const sessionId = 'sess-r9-p1-3-redact';
    const harnessKey = computeHarnessSessionKey(botId, sessionId);
    store.put<OwnedSession>('harness_sessions', {
      id: harnessKey,
      connectionId: connA.id,
      identityEpoch: connA.identityEpoch,
      modelId: modelA.modelId,
      handle: 'pi-session-redact-a',
      fingerprint: 'fp-redact-a',
      updatedAt: 100,
    });

    const run: Run = {
      id: 'run-redact-switch',
      request: {
        requestId: 'req-redact-switch',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        modelOverride: { kind: 'direct', connectionId: connB.id, modelId: modelB.modelId },
        input: { text: 'Summarize our rollback checklist.' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 110,
      updatedAt: 110,
    };
    const exec: Execution = {
      run,
      prepared: {
        sessionMode: 'resume_owned',
        sessionRef: sessionId,
        contextFingerprint: 'fp-redact-a',
        messages: [
          { role: 'system', content: 'You are an engineering assistant.' },
          { role: 'user', content: 'Summarize our rollback checklist.' },
        ],
        metadata: {
          handoffSystem: 'You are an engineering assistant continuing a switched session.',
          fallbackCompactionSummary: rawSummary,
        },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-redact-switch',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow', approved: true }),
    };

    await dispatch(store, secrets, runtimes, exec);
    assert.equal(
      capturedAnthropicSystem.includes(apiSecret),
      false,
      'Cross-provider dispatch must never leak sk-... token from fallbackCompactionSummary',
    );
    assert.equal(
      capturedAnthropicSystem.includes(bearerSecret),
      false,
      'Cross-provider dispatch must never leak Bearer token from fallbackCompactionSummary',
    );
    assert.equal(
      capturedAnthropicSystem.split('[REDACTED]').length - 1,
      2,
      'Cross-provider dispatch must replace inline secrets with [REDACTED]',
    );
    assert.equal(
      capturedAnthropicSystem.includes(safeBody),
      true,
      'Cross-provider dispatch must preserve non-sensitive compaction summary prose',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9-P1-11: skills.remove and shared-home sync removal clean up capability_refs and skill_optouts so required-pinned BOTs keep running', () => {
  const dir = makeTempDir('tidehand-r9-p1-11-');
  const sharedHomeDir = join(dir, 'shared-skills');
  const localSkillsDir = join(dir, 'local-skills');
  mkdirSync(sharedHomeDir, { recursive: true });
  mkdirSync(localSkillsDir, { recursive: true });

  const writeSkill = (rootDir: string, slug: string, name: string) => {
    const skillDir = join(rootDir, slug);
    mkdirSync(skillDir, { recursive: true });
    const manifestPath = join(skillDir, 'SKILL.md');
    writeFileSync(
      manifestPath,
      `---\nname: ${name}\ndescription: Test skill ${name}\n---\n\n# ${name}\nFollow steps.\n`,
      'utf8',
    );
    return { skillDir, manifestPath };
  };

  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs);
  const skills = createSkills(store, flows, {
    dataRoot: dir,
    sharedHomeDir,
    watchEnabled: false,
  });

  try {
    const botA: Bot = {
      id: 'bot-a',
      name: 'Bot A',
      role: 'Assistant',
      version: 1,
      historyEpoch: 1,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const botB: Bot = {
      id: 'bot-b',
      name: 'Bot B',
      role: 'Assistant',
      version: 1,
      historyEpoch: 1,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put(STORE_TABLES.bots, botA);
    store.put(STORE_TABLES.bots, botB);

    const makeBotRun = (botId: string): Run => ({
      id: `run-${botId}-${Date.now()}`,
      request: {
        requestId: `req-${botId}`,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: `sess-${botId}` },
        input: { text: 'hello' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 1,
      updatedAt: 1,
    });

    // 1. skills.remove cleans up capability_refs (required pin) + skill_optouts while leaving other skills untouched.
    const localOne = writeSkill(localSkillsDir, 'local-one', 'Local One');
    const localKeep = writeSkill(localSkillsDir, 'local-keep', 'Local Keep');
    const addedOne = skills.handlers['skills.add']!({ path: localOne.manifestPath }) as { id: string; version: number };
    const addedKeep = skills.handlers['skills.add']!({ path: localKeep.manifestPath }) as {
      id: string;
      version: number;
    };

    skills.handlers['skills.bind']!({
      skillId: addedOne.id,
      executor: { kind: 'bot', id: botA.id },
      required: true,
    });
    skills.handlers['skills.unbind']!({
      skillId: addedOne.id,
      executor: { kind: 'bot', id: botB.id },
    });
    skills.handlers['skills.bind']!({
      skillId: addedKeep.id,
      executor: { kind: 'bot', id: botA.id },
      required: true,
    });
    assert.ok(store.get(STORE_TABLES.capability_refs, `${addedOne.id}:bot:${botA.id}`));
    assert.ok(store.get(STORE_TABLES.skill_optouts, `bot:${botB.id}:${addedOne.id}`));

    skills.handlers['skills.remove']!({ id: addedOne.id, expectedVersion: addedOne.version });
    assert.equal(store.get(STORE_TABLES.capability_refs, `${addedOne.id}:bot:${botA.id}`), undefined);
    assert.equal(store.get(STORE_TABLES.skill_optouts, `bot:${botB.id}:${addedOne.id}`), undefined);
    assert.ok(store.get(STORE_TABLES.capability_refs, `${addedKeep.id}:bot:${botA.id}`));

    // BOT A must decorate cleanly without failing on the removed required skill.
    assert.doesNotThrow(() => {
      skills.decorate(makeBotRun(botA.id), {
        sessionMode: 'resume_owned',
        messages: [
          { role: 'system', content: 'You are Bot A.' },
          { role: 'user', content: 'hi' },
        ],
      });
    });

    // 2. Shared-home folder removal cleans up capability_refs and skill_optouts.
    const sharedOne = writeSkill(sharedHomeDir, 'shared-one', 'Shared One');
    writeSkill(sharedHomeDir, 'shared-two', 'Shared Two');
    skills.handlers['skills.setSyncSettings']!({ sharedHomeSync: true });
    const listed1 = skills.handlers['skills.list']!({}) as Array<{ id: string; name: string; origin?: string }>;
    const syncedOne = listed1.find((s) => s.name === 'Shared One')!;
    const syncedTwo = listed1.find((s) => s.name === 'Shared Two')!;
    assert.ok(syncedOne && syncedTwo);

    skills.handlers['skills.bind']!({
      skillId: syncedOne.id,
      executor: { kind: 'bot', id: botA.id },
      required: true,
    });
    skills.handlers['skills.unbind']!({
      skillId: syncedOne.id,
      executor: { kind: 'bot', id: botB.id },
    });
    skills.handlers['skills.bind']!({
      skillId: syncedTwo.id,
      executor: { kind: 'bot', id: botA.id },
      required: true,
    });

    // Remove shared-one from disk and trigger reconcile via setSyncSettings({ sharedHomeSync: true }).
    rmSync(sharedOne.skillDir, { recursive: true, force: true });
    skills.handlers['skills.setSyncSettings']!({ sharedHomeSync: true });
    assert.equal(store.get(STORE_TABLES.capability_refs, `${syncedOne.id}:bot:${botA.id}`), undefined);
    assert.equal(store.get(STORE_TABLES.skill_optouts, `bot:${botB.id}:${syncedOne.id}`), undefined);
    assert.ok(store.get(STORE_TABLES.capability_refs, `${syncedTwo.id}:bot:${botA.id}`));
    assert.doesNotThrow(() => {
      skills.decorate(makeBotRun(botA.id), {
        sessionMode: 'resume_owned',
        messages: [
          { role: 'system', content: 'You are Bot A.' },
          { role: 'user', content: 'hi' },
        ],
      });
    });

    // 3. Disabling sharedHomeSync also cleans up capability_refs and skill_optouts for shared_home skills.
    skills.handlers['skills.unbind']!({
      skillId: syncedTwo.id,
      executor: { kind: 'bot', id: botB.id },
    });
    skills.handlers['skills.setSyncSettings']!({ sharedHomeSync: false });
    assert.equal(store.get(STORE_TABLES.capability_refs, `${syncedTwo.id}:bot:${botA.id}`), undefined);
    assert.equal(store.get(STORE_TABLES.skill_optouts, `bot:${botB.id}:${syncedTwo.id}`), undefined);
    assert.ok(store.get(STORE_TABLES.capability_refs, `${addedKeep.id}:bot:${botA.id}`));
    assert.doesNotThrow(() => {
      skills.decorate(makeBotRun(botA.id), {
        sessionMode: 'resume_owned',
        messages: [
          { role: 'system', content: 'You are Bot A.' },
          { role: 'user', content: 'hi' },
        ],
      });
    });
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
