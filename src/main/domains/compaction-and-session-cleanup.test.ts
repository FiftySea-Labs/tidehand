import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Item, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { computeHarnessSessionKey } from '../context/session-keys';
import {
  clearSessionHandoffApprovals,
  listSessionHandoffApprovals,
  rememberSessionHandoffApproval,
} from '../models/dispatch-diagnostics';
import { openWorkspace } from '../storage/sqlite';
import { createBots } from './bots';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { deleteBotCascade } from './bots/bot-deletion';
import type { Bot, Message, Session } from './bots/types';
import type { CompactionSummarizer, SessionCompaction } from './context';

function makeMessages(botId: string, sessionId: string, count = 6): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${sessionId}-m${i + 1}`,
    botId,
    sessionId,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Turn ${i + 1} detailed discussion payload `.repeat(40),
    createdAt: 1000 + i,
  }));
}

test('warm prefix miss (e.g. after host restart) falls back cleanly to cold compaction without synthesizing fake warmPrefix', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-cold-fallback-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-pi',
      version: 1,
      name: 'Pi Provider',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    const bot: Bot = {
      id: 'bot-cold',
      version: 1,
      name: 'Cold Fallback Bot',
      role: 'Careful engineer',
      selection: { kind: 'direct', connectionId: 'conn-pi', modelId: 'gpt-5' },
      archived: false,
      historyEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const missSession: Session = {
      id: 'sess-miss-restart',
      version: 1,
      botId: bot.id,
      title: 'Post-restart session',
      visibility: 'private',
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 7,
      completedSeq: 6,
    };
    const hitSession: Session = {
      id: 'sess-live-hit',
      version: 1,
      botId: bot.id,
      title: 'Live warm session',
      visibility: 'private',
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 7,
      completedSeq: 6,
    };
    store.put(STORE_TABLES.bots, bot);
    store.put(STORE_TABLES.bot_sessions, missSession);
    store.put(STORE_TABLES.bot_sessions, hitSession);

    const captured: Array<Parameters<CompactionSummarizer>[0]> = [];
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      sessionMessages: (_botId, sid) => makeMessages(bot.id, sid),
      latestSessionReportedTokens: () => 95_000,
      writeMessage: (session, role, body) => ({
        id: `sys-${session.id}-${Date.now()}`,
        botId: bot.id,
        sessionId: session.id,
        seq: 99,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => async (params) => {
        captured.push(params);
        return '## Cold Summary\n- Compacted safely via bounded prompt.';
      },
    });

    // 1. Auto-compaction when no live warm prefix has been recorded (simulates host restart).
    await compactor.runAutoCompactAsync(bot.id, missSession.id, { preExpiry: true });
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0]!.warmPrefix,
      undefined,
      'auto-compaction must not synthesize a fake warmPrefix on cache miss',
    );

    // 2. Manual compaction on another uncaptured session must also omit warmPrefix.
    const manualMissSession: Session = {
      ...missSession,
      id: 'sess-manual-miss',
    };
    store.put(STORE_TABLES.bot_sessions, manualMissSession);
    await compactor.runManualCompact({
      botId: bot.id,
      sessionId: manualMissSession.id,
      getActiveBot: (id) => store.get<Bot>(STORE_TABLES.bots, id)!,
      getActiveSession: (_b, sid) => store.get<Session>(STORE_TABLES.bot_sessions, sid)!,
      ensureNoActiveRun: () => {},
    });
    assert.equal(captured.length, 2);
    assert.equal(
      captured[1]!.warmPrefix,
      undefined,
      'manual compaction must not synthesize a fake warmPrefix on cache miss',
    );

    // 3. When a live warm prefix snapshot IS recorded (cache hit), warmPrefix must still be passed.
    const liveMsgs = makeMessages(bot.id, hitSession.id);
    compactor.recordWarmPrefixSnapshot(hitSession.id, {
      botId: bot.id,
      compactionId: 'root',
      connectionId: 'conn-pi',
      modelId: 'gpt-5',
      promptCacheKey: 'th_live_hit_key',
      systemSegments: {
        stable: [{ id: 'sys:1', source: 'identity', content: 'Captured system prompt' }],
        context: [],
        volatile: [],
      },
      tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
      messages: liveMsgs.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.text,
        maxSeq: m.seq,
      })),
    });
    await compactor.runAutoCompactAsync(bot.id, hitSession.id, { preExpiry: true });
    assert.equal(captured.length, 3);
    assert.ok(captured[2]!.warmPrefix, 'live warmPrefix cache hit must still attach warmPrefix');
    assert.equal(captured[2]!.warmPrefix!.promptCacheKey, 'th_live_hit_key');
    assert.equal(captured[2]!.warmPrefix!.tools?.length, 1);

    compactor.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conversations.delete removes harness_sessions, session_compactions, and in-memory session handoff approvals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-conv-delete-cleanup-'));
  const store = openWorkspace(dir);
  const botId = 'bot-del-conv';
  const targetSessionId = 'sess-delete-me';
  const siblingSessionId = 'sess-keep-me';
  const targetHarnessKey = computeHarnessSessionKey(botId, targetSessionId);
  const siblingHarnessKey = computeHarnessSessionKey(botId, siblingSessionId);
  try {
    const stubRuns = {
      start: () => {
        throw new Error('unexpected run start');
      },
      get: () => undefined,
    } as unknown as Runs;
    const bots = createBots(
      store,
      stubRuns,
      () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      () => {},
    );
    store.put<Bot>(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Session Cleanup Bot',
      role: 'Helper',
      archived: false,
      historyEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: targetSessionId,
      version: 1,
      botId,
      title: 'Delete me',
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 3,
      completedSeq: 2,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: siblingSessionId,
      version: 1,
      botId,
      title: 'Keep me',
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 3,
      completedSeq: 2,
    });
    store.put(STORE_TABLES.harness_sessions, {
      id: targetHarnessKey,
      connectionId: 'conn-1',
      modelId: 'm-1',
      handle: 'handle-target',
    });
    store.put(STORE_TABLES.harness_sessions, {
      id: siblingHarnessKey,
      connectionId: 'conn-1',
      modelId: 'm-1',
      handle: 'handle-sibling',
    });
    store.put<SessionCompaction>(STORE_TABLES.session_compactions, {
      id: 'cmp-target',
      botId,
      sessionId: targetSessionId,
      summary: 'Old summary',
      coveredUntilSeq: 2,
      beforeTokens: 2000,
      afterTokens: 300,
      sourceIds: ['m1', 'm2'],
      invalidated: false,
      createdAt: 1001,
    });
    store.put<SessionCompaction>(STORE_TABLES.session_compactions, {
      id: 'cmp-sibling',
      botId,
      sessionId: siblingSessionId,
      summary: 'Sibling summary',
      coveredUntilSeq: 2,
      beforeTokens: 2000,
      afterTokens: 300,
      sourceIds: ['m3', 'm4'],
      invalidated: false,
      createdAt: 1001,
    });
    rememberSessionHandoffApproval(targetHarnessKey, 'conn-dest:model-dest');
    rememberSessionHandoffApproval(siblingHarnessKey, 'conn-dest:model-dest');

    bots.handlers['conversations.delete']!({
      botId,
      sessionId: targetSessionId,
      expectedVersion: 1,
      confirmed: true,
    });

    assert.equal(
      store.get(STORE_TABLES.harness_sessions, targetHarnessKey),
      undefined,
      'conversations.delete must remove target harness_sessions row',
    );
    assert.deepEqual(
      listSessionHandoffApprovals(targetHarnessKey),
      [],
      'conversations.delete must clear in-memory session handoff approvals',
    );
    assert.equal(
      store.get(STORE_TABLES.session_compactions, 'cmp-target'),
      undefined,
      'conversations.delete must remove target session_compactions rows',
    );

    // Sibling session state must remain intact.
    assert.ok(store.get(STORE_TABLES.harness_sessions, siblingHarnessKey));
    assert.deepEqual(listSessionHandoffApprovals(siblingHarnessKey), ['conn-dest:model-dest']);
    assert.ok(store.get(STORE_TABLES.session_compactions, 'cmp-sibling'));

    bots.close();
  } finally {
    clearSessionHandoffApprovals(targetHarnessKey);
    clearSessionHandoffApprovals(siblingHarnessKey);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteBotCascade removes harness_sessions and clears in-memory session handoff approvals for all deleted bot sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-bot-delete-cleanup-'));
  const store = openWorkspace(dir);
  const deletedBotId = 'bot-cascade-target';
  const otherBotId = 'bot-cascade-keep';
  const sess1 = 'sess-b1-1';
  const sess2 = 'sess-b1-2';
  const otherSess = 'sess-b2-1';
  const key1 = computeHarnessSessionKey(deletedBotId, sess1);
  const key2 = computeHarnessSessionKey(deletedBotId, sess2);
  const otherKey = computeHarnessSessionKey(otherBotId, otherSess);
  try {
    store.put<Bot>(STORE_TABLES.bots, {
      id: deletedBotId,
      version: 1,
      name: 'Target Bot',
      role: 'Temp',
      archived: false,
      historyEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.put<Bot>(STORE_TABLES.bots, {
      id: otherBotId,
      version: 1,
      name: 'Other Bot',
      role: 'Keep',
      archived: false,
      historyEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
    });
    for (const [bId, sId] of [
      [deletedBotId, sess1],
      [deletedBotId, sess2],
      [otherBotId, otherSess],
    ] as const) {
      store.put<Session>(STORE_TABLES.bot_sessions, {
        id: sId,
        version: 1,
        botId: bId,
        title: sId,
        purpose: 'chat',
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        nextSeq: 1,
        completedSeq: 0,
      });
    }
    store.put<Item>(STORE_TABLES.harness_sessions, { id: key1, handle: 'h1' });
    store.put<Item>(STORE_TABLES.harness_sessions, { id: key2, handle: 'h2' });
    store.put<Item>(STORE_TABLES.harness_sessions, { id: otherKey, handle: 'h-other' });
    rememberSessionHandoffApproval(key1, 'conn-x:m-x');
    rememberSessionHandoffApproval(key2, 'conn-y:m-y');
    rememberSessionHandoffApproval(otherKey, 'conn-z:m-z');

    deleteBotCascade(
      {
        store: store as Store,
        getBot: (id) => {
          const b = store.get<Bot>(STORE_TABLES.bots, id);
          if (!b) throw new HostError('BOT_NOT_FOUND');
          return b;
        },
      },
      { botId: deletedBotId, expectedVersion: 1 },
    );

    assert.equal(
      store.get(STORE_TABLES.harness_sessions, key1),
      undefined,
      'deleteBotCascade must remove harness_sessions for deleted bot session 1',
    );
    assert.equal(
      store.get(STORE_TABLES.harness_sessions, key2),
      undefined,
      'deleteBotCascade must remove harness_sessions for deleted bot session 2',
    );
    assert.deepEqual(
      listSessionHandoffApprovals(key1),
      [],
      'deleteBotCascade must clear handoff approvals for deleted bot session 1',
    );
    assert.deepEqual(
      listSessionHandoffApprovals(key2),
      [],
      'deleteBotCascade must clear handoff approvals for deleted bot session 2',
    );

    // Other bot's harness session and handoff approvals must remain untouched.
    assert.ok(store.get(STORE_TABLES.harness_sessions, otherKey));
    assert.deepEqual(listSessionHandoffApprovals(otherKey), ['conn-z:m-z']);
  } finally {
    clearSessionHandoffApprovals(key1);
    clearSessionHandoffApprovals(key2);
    clearSessionHandoffApprovals(otherKey);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
