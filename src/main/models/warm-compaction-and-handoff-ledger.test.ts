import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Models, PreparedRun, Run } from '../../shared/host';
import { createSystemSegments, promptBlock } from '../context/segments';
import { createHostCompactionSummarizer } from '../core/host/compaction-summarizer';
import { createBotAutoCompactor } from '../domains/bots/auto-compaction';
import type { Bot, Message, Session } from '../domains/bots/types';
import type { CompactionSummarizer } from '../domains/context';
import { memorySnapshotId } from '../domains/memory-prompt';
import { openWorkspace } from '../storage/sqlite';
import { resolvePromptCacheKey } from './dispatch';
import { buildHandoffWorkingStateLedger } from './handoff-ledger';
import { HARNESS_DESCRIPTORS } from './harness-descriptors';

test('S2.4a: HarnessDescriptor declares compactionOwnership across all runtime kinds', () => {
  assert.equal(HARNESS_DESCRIPTORS.pi.compactionOwnership, 'host_warm_session');
  assert.equal(HARNESS_DESCRIPTORS.claude.compactionOwnership, 'native_cli');
  assert.equal(HARNESS_DESCRIPTORS.codex.compactionOwnership, 'native_cli');
  assert.equal(HARNESS_DESCRIPTORS.opencode.compactionOwnership, 'host_cold_summary');
  assert.equal(HARNESS_DESCRIPTORS.antigravity.compactionOwnership, 'host_cold_summary');
  assert.equal(HARNESS_DESCRIPTORS['acp-plugin'].compactionOwnership, 'host_cold_summary');
});

test('S2.4b: pre-expiry compaction reuses warm SystemSegments + promptCacheKeyOverride and falls back to cold summary on error', async () => {
  const seenCalls: PreparedRun[] = [];
  let failWarm = false;
  const fakeModels: Models = {
    handlers: {},
    execute: async (execution: Execution) => {
      seenCalls.push(execution.prepared);
      if (execution.prepared.metadata?.warmCacheReuse === true && failWarm) {
        throw new Error('warm route unavailable');
      }
      return {
        text:
          execution.prepared.metadata?.warmCacheReuse === true
            ? 'Warm compaction summary preserving all decisions and workspace context.'
            : 'Cold fallback compaction summary of the earlier transcript.',
      };
    },
  };

  const summarizer = createHostCompactionSummarizer(fakeModels);
  const warmSegments = createSystemSegments({
    stable: [promptBlock('bot:name', 'identity', 'You are Architect Bot.')],
    context: [promptBlock('bot:workspace', 'workspace', 'Bound workspace: /repo')],
    volatile: [],
  });
  const warmPrefix = {
    systemSegments: warmSegments,
    messages: [
      { role: 'user' as const, content: 'Refactor context layer.' },
      { role: 'assistant' as const, content: 'Completed SystemSegments.' },
    ],
    promptCacheKey: 'th_sess_warm_12345',
  };

  // 1. Warm pre-expiry compaction hits warm prefix path and resolves matching promptCacheKey.
  const warmSummary = await summarizer({
    botId: 'bot-1',
    botName: 'Architect Bot',
    sessionId: 'sess_warm_12345',
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: 'Refactor context layer.', createdAt: 1 },
      { id: 'm2', seq: 2, role: 'assistant', text: 'Completed SystemSegments.', createdAt: 2 },
    ],
    preExpiry: true,
    warmPrefix,
  });
  assert.match(warmSummary ?? '', /Warm compaction summary/);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0]!.metadata?.warmCacheReuse, true);
  assert.equal(seenCalls[0]!.systemSegments, warmSegments);

  const syntheticRun: Run = {
    id: 'run-warm',
    request: {
      requestId: 'req-warm',
      trigger: 'memory_review',
      executor: { kind: 'bot', id: 'bot-1' },
      target: {},
      input: {},
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(resolvePromptCacheKey(syntheticRun, seenCalls[0]!, undefined), 'th_sess_warm_12345');

  // 1b. Trailing `user` message in warmPrefix is coalesced with compaction instruction (zero consecutive user roles).
  const consecutiveUserSummary = await summarizer({
    botId: 'bot-1',
    botName: 'Architect Bot',
    sessionId: 'sess_warm_12345',
    messages: [{ id: 'm1', seq: 1, role: 'user', text: 'Part 1', createdAt: 1 }],
    preExpiry: true,
    warmPrefix: {
      systemSegments: warmSegments,
      messages: [
        { role: 'user', content: 'Part 1' },
        { role: 'user', content: 'Part 2' },
      ],
      promptCacheKey: 'th_sess_warm_12345',
    },
  });
  assert.match(consecutiveUserSummary ?? '', /Warm compaction summary/);
  const lastPrepared = seenCalls[seenCalls.length - 1]!;
  const nonSystemRoles = lastPrepared.messages.filter((m) => m.role !== 'system').map((m) => m.role);
  assert.deepEqual(nonSystemRoles, ['user'], 'warm compaction must never emit consecutive role=user messages');

  // 2. When warm call fails, summarizer transparently falls back to cold summary.
  failWarm = true;
  const fallbackSummary = await summarizer({
    botId: 'bot-1',
    botName: 'Architect Bot',
    sessionId: 'sess_warm_12345',
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: 'Refactor context layer.', createdAt: 1 },
      { id: 'm2', seq: 2, role: 'assistant', text: 'Completed SystemSegments.', createdAt: 2 },
    ],
    preExpiry: true,
    warmPrefix,
  });
  assert.match(fallbackSummary ?? '', /Cold fallback compaction summary/);
  assert.equal(seenCalls.length, 4);
  assert.equal(seenCalls[3]!.metadata?.warmCacheReuse, undefined);

  // 3. WarmCompactionPrefix pins direct connectionId/modelId affinity over a route selection,
  //    and transparently falls back to original selection when the pinned connection fails.
  failWarm = false;
  const routeSelection = { kind: 'modelRoute' as const, routeId: 'route-main', effort: 'high' };
  const pinnedWarmPrefix = {
    ...warmPrefix,
    connectionId: 'conn-candidate-2',
    modelId: 'claude-sonnet-4-5',
  };
  const pinnedSummary = await summarizer({
    botId: 'bot-1',
    botName: 'Architect Bot',
    sessionId: 'sess_warm_12345',
    selection: routeSelection,
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: 'Refactor context layer.', createdAt: 1 },
      { id: 'm2', seq: 2, role: 'assistant', text: 'Completed SystemSegments.', createdAt: 2 },
    ],
    preExpiry: true,
    warmPrefix: pinnedWarmPrefix,
  });
  assert.match(pinnedSummary ?? '', /Warm compaction summary/);
  assert.deepEqual(seenCalls.at(-1)?.selection, {
    kind: 'direct',
    connectionId: 'conn-candidate-2',
    modelId: 'claude-sonnet-4-5',
    effort: 'high',
  });

  // 3b. When pinned connection is unavailable, summarizer retries warm compaction with original route selection.
  const fallbackSelections: unknown[] = [];
  const fallbackModels: Models = {
    ...fakeModels,
    async execute(execution) {
      fallbackSelections.push(execution.prepared.selection);
      if (execution.prepared.selection?.kind === 'direct') {
        throw new Error('CONNECTION_NOT_FOUND');
      }
      return { text: 'Recovered warm compaction summary via original route selection.' };
    },
  };
  const fallbackSummarizer = createHostCompactionSummarizer(fallbackModels);
  const recovered = await fallbackSummarizer({
    botId: 'bot-1',
    botName: 'Architect Bot',
    sessionId: 'sess_warm_12345',
    selection: routeSelection,
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: 'Refactor context layer.', createdAt: 1 },
      { id: 'm2', seq: 2, role: 'assistant', text: 'Completed SystemSegments.', createdAt: 2 },
    ],
    preExpiry: true,
    warmPrefix: pinnedWarmPrefix,
  });
  assert.match(recovered ?? '', /Recovered warm compaction summary/);
  assert.equal(fallbackSelections.length, 2);
  assert.deepEqual(fallbackSelections[0], {
    kind: 'direct',
    connectionId: 'conn-candidate-2',
    modelId: 'claude-sonnet-4-5',
    effort: 'high',
  });
  assert.deepEqual(fallbackSelections[1], routeSelection);
});

test('S2.4c: buildHandoffWorkingStateLedger queries turn_change_sets via indexed helpers, redacts secrets, and keeps closing tag under tight maxChars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-s2-handoff-ledger-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    store.put('turn_change_sets', {
      id: 'tc-1',
      botId: 'bot-1',
      sessionId: 'sess-ledger',
      runId: 'run-1',
      createdAt: 100,
      files: [
        { path: 'src/main/context/segments.ts', status: 'modified', additions: 10, deletions: 2 },
        { path: 'src/main/tools/approval-middleware.ts', status: 'added', additions: 90, deletions: 0 },
      ],
    });
    store.put('runs', {
      id: 'run-1',
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-ledger' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: 'done',
      createdAt: 100,
      updatedAt: 110,
    });
    store.put('tool_receipts', {
      id: 'rec-1',
      runId: 'run-1',
      attemptId: 'att-1',
      toolCallId: 'c1',
      toolName: 'edit_file',
      fingerprint: 'fp1',
      status: 'confirmed',
      updatedAt: 105,
    });
    store.put('tool_receipts', {
      id: 'rec-2',
      runId: 'run-1',
      attemptId: 'att-1',
      toolCallId: 'c2',
      toolName: 'run_shell',
      fingerprint: 'fp2',
      status: 'failed',
      error: 'SHELL_NON_ZERO sk-1234567890abcdef1234567890',
      updatedAt: 108,
    });

    const ledger = buildHandoffWorkingStateLedger(store, 'sess-ledger');
    assert.ok(ledger);
    assert.match(ledger, /<working_state_ledger>/);
    assert.match(ledger, /M src\/main\/context\/segments\.ts/);
    assert.match(ledger, /\+ src\/main\/tools\/approval-middleware\.ts/);
    assert.match(ledger, /edit_file \(confirmed\)/);
    assert.match(ledger, /run_shell \(failed:/);
    assert.equal(ledger.includes('sk-1234567890abcdef1234567890'), false, 'must redact inline secrets');

    // Tight maxChars budget MUST preserve the closing </working_state_ledger> tag without exceeding budget.
    const clipped = buildHandoffWorkingStateLedger(store, 'sess-ledger', 160);
    assert.ok(clipped);
    assert.ok(clipped.length <= 160);
    assert.ok(clipped.endsWith('</working_state_ledger>'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2.4d: pre-expiry auto-compaction isolates shared sessions from owner m1p1 memory and respects compactionOwnership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-s2-shared-compact-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const bot: Bot = {
      id: 'bot-priv',
      name: 'Shared Guard Bot',
      role: 'Assistant',
      version: 1,
      historyEpoch: 1,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bots', bot);
    store.put('model_connections', { id: 'conn-pi', kind: 'pi', name: 'Pi', enabled: true, version: 1 });
    store.put('model_connections', { id: 'conn-claude', kind: 'claude', name: 'Claude', enabled: true, version: 1 });

    const sharedSession: Session = {
      id: 'sess-shared',
      version: 1,
      botId: bot.id,
      title: 'Shared',
      visibility: 'shared',
      purpose: 'chat',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const nativeCliSession: Session = {
      id: 'sess-claude',
      version: 1,
      botId: bot.id,
      title: 'Claude Private',
      visibility: 'private',
      purpose: 'chat',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const piSession: Session = {
      id: 'sess-pi',
      version: 1,
      botId: bot.id,
      title: 'Pi Private',
      visibility: 'private',
      purpose: 'chat',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    store.put('bot_sessions', sharedSession);
    store.put('bot_sessions', nativeCliSession);
    store.put('bot_sessions', piSession);
    store.put('harness_sessions', { id: sharedSession.id, connectionId: 'conn-pi', modelId: 'm1', handle: 'h1' });
    store.put('harness_sessions', {
      id: nativeCliSession.id,
      connectionId: 'conn-claude',
      modelId: 'c1',
      handle: 'h2',
    });
    store.put('harness_sessions', { id: piSession.id, connectionId: 'conn-pi', modelId: 'm1', handle: 'h3' });

    // Seed an owner m1p1 snapshot containing a private secret under the shared session key.
    store.put('memory_session_snapshots', {
      id: memorySnapshotId('bot_chat', bot.id, sharedSession.id, 'root', 'm1p1'),
      renderedBlock: 'OWNER_PRIVATE_SECRET_999',
      renderedProfile: 'Owner Private Bio',
    });

    const makeMessages = (sessionId: string): Message[] =>
      Array.from({ length: 6 }, (_, i) => ({
        id: `${sessionId}-m${i + 1}`,
        botId: bot.id,
        sessionId,
        seq: i + 1,
        role: i === 1 ? 'user' : i % 2 === 0 ? 'user' : 'assistant',
        text: `Turn message ${i + 1} with enough content to exceed compaction minimum threshold cleanly.`,
        createdAt: i + 1,
      }));

    const captured: Array<Parameters<CompactionSummarizer>[0]> = [];
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_botId, sid) => makeMessages(sid),
      latestSessionReportedTokens: () => 50_000,
      writeMessage: (session, role, body) => ({
        id: `sys-${session.id}`,
        botId: bot.id,
        sessionId: session.id,
        seq: 99,
        role,
        text: body,
        createdAt: 99,
      }),
      getCompactionSummarizer: () => async (params) => {
        captured.push(params);
        return 'Compacted summary of the shared conversation without leaking private data.';
      },
    });

    await compactor.runAutoCompactAsync(bot.id, sharedSession.id, { preExpiry: true });
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.warmPrefix, undefined, 'shared session MUST NOT receive owner m1p1 warmPrefix');

    await compactor.runAutoCompactAsync(bot.id, nativeCliSession.id, { preExpiry: true });
    assert.equal(captured.length, 2);
    assert.equal(captured[1]!.warmPrefix, undefined, 'native_cli harness must not build host_warm_session warmPrefix');

    await compactor.runAutoCompactAsync(bot.id, piSession.id, { preExpiry: true });
    assert.equal(captured.length, 3);
    assert.ok(captured[2]!.warmPrefix, 'host_warm_session (pi) private session should receive warmPrefix');
    const roles = captured[2]!.warmPrefix!.messages.map((m) => m.role);
    for (let i = 1; i < roles.length; i += 1) {
      assert.notEqual(roles[i], roles[i - 1], 'warmPrefix messages must coalesce consecutive same-role turns');
    }
    compactor.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-CACHE-01: 80% regular auto-compaction without preExpiry reuses byte-identical wire warmPrefix sliced at keepRecent=2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-t4-cache-01-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const bot: Bot = {
      id: 'bot-warm-80',
      name: 'Warm Cache Bot',
      role: 'Engineer',
      version: 1,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: 'conn-pi', modelId: 'claude-sonnet-4-5' },
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      id: 'sess-warm-80',
      version: 1,
      botId: bot.id,
      title: 'Warm Auto',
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
    store.put('model_connections', { id: 'conn-pi', kind: 'pi', name: 'Pi', enabled: true, version: 1 });
    store.put('harness_sessions', {
      id: `bot:${bot.id}:${session.id}`,
      connectionId: 'conn-pi',
      modelId: 'claude-sonnet-4-5',
      handle: 'h-warm',
    });

    const dbMessages: Message[] = [
      { id: 'm1', botId: bot.id, sessionId: session.id, seq: 1, role: 'user', text: 'Turn 1 raw', createdAt: 1 },
      { id: 'm2', botId: bot.id, sessionId: session.id, seq: 2, role: 'assistant', text: 'Reply 1', createdAt: 2 },
      { id: 'm3', botId: bot.id, sessionId: session.id, seq: 3, role: 'user', text: 'Turn 2 raw', createdAt: 3 },
      { id: 'm4', botId: bot.id, sessionId: session.id, seq: 4, role: 'assistant', text: 'Reply 2', createdAt: 4 },
      { id: 'm5', botId: bot.id, sessionId: session.id, seq: 5, role: 'user', text: 'Turn 3 raw', createdAt: 5 },
      { id: 'm6', botId: bot.id, sessionId: session.id, seq: 6, role: 'assistant', text: 'Reply 3', createdAt: 6 },
    ];
    const wireSystem = createSystemSegments({
      stable: [promptBlock('bot:id', 'identity', 'You are Warm Cache Bot.')],
      context: [promptBlock('bot:ws', 'workspace', 'Workspace: /repo')],
      volatile: [],
    });
    const wireTools = [
      { name: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    ];
    const wireMessages = [
      {
        role: 'user' as const,
        content: '<referenced-context>file A</referenced-context>\n\nTurn 1 raw',
        parts: [
          { type: 'text' as const, text: '<referenced-context>file A</referenced-context>\n\nTurn 1 raw' },
          {
            type: 'image' as const,
            attachmentId: 'att-warm-img',
            path: '/tmp/warm-chart.png',
            mimeType: 'image/png',
            name: 'warm-chart.png',
          },
        ],
        maxSeq: 1,
      },
      { role: 'assistant' as const, content: 'Reply 1', maxSeq: 2 },
      { role: 'user' as const, content: '<turn-context>\nMemory updated\n</turn-context>\n\nTurn 2 raw', maxSeq: 3 },
      { role: 'assistant' as const, content: 'Reply 2', maxSeq: 4 },
      { role: 'user' as const, content: 'Turn 3 raw', maxSeq: 5 },
      { role: 'assistant' as const, content: 'Reply 3', maxSeq: 6 },
    ];

    const seenPrepared: PreparedRun[] = [];
    const fakeModels: Models = {
      handlers: {},
      execute: async (execution: Execution) => {
        seenPrepared.push(execution.prepared);
        return { text: 'Warm 80% summary preserving all prior decisions, files, and open tasks cleanly.' };
      },
    };

    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: () => dbMessages,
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
      getCompactionSummarizer: () => createHostCompactionSummarizer(fakeModels),
    });

    compactor.recordWarmPrefixSnapshot(session.id, {
      compactionId: 'root',
      connectionId: 'conn-pi',
      modelId: 'claude-sonnet-4-5',
      promptCacheKey: 'th_warm_80_key',
      systemSegments: wireSystem,
      tools: wireTools,
      messages: wireMessages,
    });
    // CR P1-3 regression: pre-dispatch snapshot without `messages` (from a subsequent failed/cancelled prepare())
    // must NOT clobber the settled post-dispatch wire snapshot.
    compactor.recordWarmPrefixSnapshot(session.id, {
      compactionId: 'root',
      systemSegments: wireSystem,
      tools: [],
    });

    // Regular 80% auto-compaction (preExpiry is undefined) MUST still reuse warmPrefix!
    await compactor.runAutoCompactAsync(bot.id, session.id);

    assert.equal(seenPrepared.length, 1);
    const sent = seenPrepared[0]!;
    assert.equal(sent.metadata?.warmCacheReuse, true);
    assert.equal(
      sent.metadata?.hasImages,
      true,
      'warm compaction carrying historical image parts must set hasImages=true',
    );
    assert.equal(sent.metadata?.promptCacheKeyOverride, 'th_warm_80_key');
    assert.deepEqual(sent.selection, {
      kind: 'direct',
      connectionId: 'conn-pi',
      modelId: 'claude-sonnet-4-5',
    });
    assert.deepEqual(sent.tools, wireTools);
    assert.equal(sent.systemSegments, wireSystem);
    // Non-system messages should contain exact wire messages [0..3] (keepRecent=2 stops at seq 4) + trailing instruction.
    const nonSystem = sent.messages.filter((m) => m.role !== 'system');
    assert.equal(nonSystem.length, 5);
    assert.equal(nonSystem[0]!.content, wireMessages[0]!.content);
    assert.equal(nonSystem[1]!.content, wireMessages[1]!.content);
    assert.equal(nonSystem[2]!.content, wireMessages[2]!.content);
    assert.equal(nonSystem[3]!.content, wireMessages[3]!.content);
    assert.match(nonSystem[4]!.content, /System Compaction Request/u);
    compactor.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
