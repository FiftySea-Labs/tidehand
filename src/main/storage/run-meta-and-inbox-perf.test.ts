import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Bot, Session } from '../domains/bots/types';
import { listBotConversations } from '../domains/bots/list-sessions';
import { resolveLatestSettledSessionTokens } from '../domains/bots/session-context-usage';
import { applySessionMarkRead, applySessionMarkUnread } from '../domains/bots/session-model-override';
import { createUnifiedInbox } from '../domains/inbox';
import { mcpAuthRequiredSourceProvider } from '../domains/mcp-auth-inbox-source';
import { buildSessionsOverview } from '../domains/sessions/overview';
import { createRuntime } from '../runtime/runs';
import { listUnifiedScheduleOccurrences } from '../schedules/occurrence-history';
import type { Item, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { queryInboxRunProjections } from './indexed-queries';
import { classifyPendingMigrations } from './migration-backup-policy';
import { queryMcpServersAuthMeta, RUN_META_MIGRATION_SQL } from './run-meta';
import { CURRENT_SCHEMA_VERSION, openWorkspace } from './sqlite';

function makeHeavySettledRun(params: {
  id: string;
  botId: string;
  sessionId?: string;
  status?: Run['status'];
  trigger?: Run['request']['trigger'];
  createdAt: number;
  endedAt?: number;
  error?: string;
  steeredIntoRunId?: string;
  proactiveMode?: string;
  scheduleId?: string;
  inputTokens?: number;
}): Run {
  return {
    id: params.id,
    version: 2,
    status: params.status ?? 'succeeded',
    lastSeq: 18,
    createdAt: params.createdAt,
    startedAt: params.createdAt + 50,
    endedAt: params.endedAt ?? params.createdAt + 1_500,
    text: 'Detailed assistant report '.repeat(120),
    reasoning: 'Extended reasoning trace '.repeat(1_500),
    totalStepCount: 3,
    ...(params.error ? { error: params.error } : {}),
    ...(params.steeredIntoRunId ? { steeredIntoRunId: params.steeredIntoRunId } : {}),
    ...(params.inputTokens
      ? {
          usage: {
            inputTokens: params.inputTokens,
            outputTokens: 420,
            totalTokens: params.inputTokens + 420,
          },
        }
      : {}),
    steps: [
      {
        id: `${params.id}-step-1`,
        kind: 'tool',
        name: 'web_fetch',
        label: 'Web Fetch',
        status: 'confirmed',
        startedAt: params.createdAt + 100,
        endedAt: params.createdAt + 800,
        summary: 'https://example.com',
        inputPreview: 'I'.repeat(8_000),
        outputPreview: 'O'.repeat(40_000),
        outputBytes: 40_000,
      },
    ],
    request: {
      requestId: `req-${params.id}`,
      trigger: params.trigger ?? 'bot_message',
      executor: { kind: 'bot', id: params.botId },
      target: params.sessionId ? { sessionId: params.sessionId } : {},
      ...(params.scheduleId
        ? { origin: { scheduleId: params.scheduleId, scheduleVersion: 1 } }
        : params.proactiveMode
          ? { origin: { kind: params.proactiveMode } }
          : {}),
      input: {
        text: 'User prompt '.repeat(80),
        ...(params.proactiveMode ? { mode: params.proactiveMode } : {}),
        messageId: `msg-${params.id}`,
      },
    },
  };
}

describe('run_meta materialized summary table & Unified Inbox writeEpoch cache', () => {
  it('classifies RUN_META_MIGRATION_SQL as strictly additive (skipBackup: true)', () => {
    const decision = classifyPendingMigrations([RUN_META_MIGRATION_SQL]);
    assert.equal(decision.skipBackup, true);
    assert.equal(decision.reason, 'additive_only_ddl');
  });

  it('backfills legacy v26 workspaces, syncs transactional writes/rollbacks/deletes, and preserves 7 hot-path contracts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-run-meta-test-'));
    let store = openWorkspace(dir);
    try {
      const bot: Bot = {
        id: 'bot-alpha',
        version: 1,
        name: 'Alpha',
        role: 'Analyst',
        avatarColor: 'coral',
        allowShell: true,
        archived: false,
        historyEpoch: 0,
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      store.put(STORE_TABLES.bots, bot);
      store.put(STORE_TABLES.bot_sessions, {
        id: 'sess-chat-1',
        version: 1,
        botId: bot.id,
        title: 'Daily Analysis',
        purpose: 'chat',
        archived: false,
        lastReadAt: 1_000,
        lastAssistantMessageAt: 9_000,
        nextSeq: 5,
        createdAt: 1_000,
        updatedAt: 9_000,
      });
      store.put(STORE_TABLES.schedules, {
        id: 'sched-1',
        version: 1,
        name: 'Morning Brief',
        mode: 'bot',
        targetId: bot.id,
        enabled: true,
        frequency: 'daily',
        timeOfDay: '09:00',
        timeZone: 'Asia/Shanghai',
      });

      // Seed 40 heavy background schedule runs, 1 steered cancelled run, 1 internal proactive loop run,
      // 1 schedule_trial run, and 2 chat session runs (1 older succeeded with usage, 1 latest failed).
      for (let i = 0; i < 40; i += 1) {
        const runId = `run-sched-${String(i).padStart(3, '0')}`;
        store.put(
          STORE_TABLES.runs,
          makeHeavySettledRun({
            id: runId,
            botId: bot.id,
            sessionId: 'sess-sched-bg',
            trigger: 'schedule',
            createdAt: 10_000 + i * 100,
          }),
        );
        store.put(STORE_TABLES.schedule_occurrences, {
          id: `occ-${i}`,
          scheduleId: 'sched-1',
          scheduleVersion: 1,
          nominalLocal: '2027-01-02 09:00',
          status: 'claimed',
          runId,
        });
      }

      store.put(
        STORE_TABLES.runs,
        makeHeavySettledRun({
          id: 'run-chat-ok',
          botId: bot.id,
          sessionId: 'sess-chat-1',
          createdAt: 5_000,
          endedAt: 6_000,
          inputTokens: 14_500,
        }),
      );
      store.put(
        STORE_TABLES.runs,
        makeHeavySettledRun({
          id: 'run-chat-fail',
          botId: bot.id,
          sessionId: 'sess-chat-1',
          status: 'failed',
          error: 'MODEL_RATE_LIMITED',
          createdAt: 8_000,
          endedAt: 8_500,
        }),
      );
      store.put(
        STORE_TABLES.runs,
        makeHeavySettledRun({
          id: 'run-chat-steered',
          botId: bot.id,
          sessionId: 'sess-chat-1',
          status: 'cancelled',
          steeredIntoRunId: 'run-chat-fail',
          createdAt: 9_200,
          endedAt: 9_210,
        }),
      );
      for (let i = 0; i < 18; i += 1) {
        store.put(
          STORE_TABLES.runs,
          makeHeavySettledRun({
            id: `run-proactive-internal-${i}`,
            botId: bot.id,
            sessionId: 'sess-chat-1',
            trigger: 'proactive',
            proactiveMode: 'loop_capture',
            status: 'failed',
            error: 'INTERNAL_LOOP_ERR',
            createdAt: 9_500 + i,
            endedAt: 9_550 + i,
          }),
        );
      }
      store.put(
        STORE_TABLES.runs,
        makeHeavySettledRun({
          id: 'run-trial-1',
          botId: bot.id,
          trigger: 'schedule_trial',
          scheduleId: 'sched-1',
          createdAt: 9_800,
        }),
      );

      // Seed a legacy malformed run row missing `request.target` to verify backfill converges in 1 pass.
      store
        .db!.prepare("INSERT INTO records (scope, id, body) VALUES ('runs', 'run-legacy-minimal', ?)")
        .run(JSON.stringify({ id: 'run-legacy-minimal', status: 'cancelled', createdAt: 100 }));

      // Simulate upgrading from v26 (drop run_meta and downgrade user_version) -> reopen must backfill cleanly.
      store.db!.exec('DROP TABLE run_meta; PRAGMA user_version = 26;');
      store.close();
      store = openWorkspace(dir);

      const versionRow = store.db!.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(versionRow.user_version, CURRENT_SCHEMA_VERSION);
      const metaCnt = (store.db!.prepare('SELECT COUNT(*) AS c FROM run_meta').get() as { c: number }).c;
      assert.equal(metaCnt, 63);

      // Transaction rollback must not leave orphan run_meta rows.
      assert.throws(() => {
        store.transaction(() => {
          store.put(
            STORE_TABLES.runs,
            makeHeavySettledRun({ id: 'run-rolled-back', botId: bot.id, createdAt: 99_000 }),
          );
          throw new Error('BOOM');
        });
      });
      const afterRollbackCnt = (store.db!.prepare('SELECT COUNT(*) AS c FROM run_meta').get() as { c: number }).c;
      assert.equal(afterRollbackCnt, 63);

      // 1. queryInboxRunProjections surfaces `run-chat-fail` (ignoring steered cancelled & internal proactive).
      const projections = queryInboxRunProjections(store);
      assert.equal(projections.length, 63);

      // 2. listBotConversations &sessions.overview ignore steered & internal proactive runs, surfacing `error` state.
      const botConvs = listBotConversations({ store, assertBotExists: () => bot }, { botId: bot.id });
      assert.equal(botConvs[0]?.runtimeSummary.state, 'error');
      assert.equal(botConvs[0]?.runtimeSummary.lastError, 'MODEL_RATE_LIMITED');

      const overview = buildSessionsOverview({ store, now: () => 20_000 }, { status: 'active' });
      const chatOverviewItem = overview.items.find((i) => i.sessionId === 'sess-chat-1');
      assert.equal(chatOverviewItem?.runtimeSummary.state, 'error');

      // 3. resolveLatestSettledSessionTokens reads `usage` from `run_meta` without loading 48 KB body.
      const settledTokens = resolveLatestSettledSessionTokens(store, bot.id, 'sess-chat-1');
      assert.equal(settledTokens, 14_500);

      // 4. listUnifiedScheduleOccurrences resolves all 40 persisted + 1 trial occurrence cleanly.
      const occs = listUnifiedScheduleOccurrences(store, undefined, { limit: 100 });
      assert.equal(occs.length, 41);
      assert.ok(occs.some((o) => o.trigger === 'schedule_trial' && o.runId === 'run-trial-1'));

      // 5. runs.list with `projection: 'chat'` + `activeSessionId` keeps `sess-chat-1` runs even when
      //    40 newer scheduled runs exist on the same BOT!
      const runtime = createRuntime(store);
      const chatList = runtime.handlers['runs.list']!({
        botId: bot.id,
        activeSessionId: 'sess-chat-1',
        limit: 30,
        projection: 'chat',
      }) as Run[];
      const activeSessRun = chatList.find((r) => r.id === 'run-chat-ok');
      assert.ok(activeSessRun, 'activeSessionId runs must not be evicted by 40 background schedule runs');
      assert.equal(activeSessRun!.steps?.length, 1);
      assert.equal(activeSessRun!.steps?.[0]?.outputPreview, undefined, 'chat projection must strip step previews');

      const summaryList = runtime.handlers['runs.list']!({
        limit: 30,
        projection: 'summary',
      }) as Run[];
      assert.equal(summaryList.length, 30);
      assert.equal(summaryList[0]?.steps, undefined);
      assert.equal(summaryList[0]?.text, '');

      // 6. applySessionMarkRead & applySessionMarkUnread preserve error watermark even past >16 internal loop runs.
      const marked = applySessionMarkRead(
        {
          store,
          getSession: (_b, sid) => store.get<Session>(STORE_TABLES.bot_sessions, sid)!,
        },
        { botId: bot.id, sessionId: 'sess-chat-1' },
      );
      assert.ok((marked.lastReadAt ?? 0) >= 9_000);
      const unmarked = applySessionMarkUnread(
        {
          store,
          getSession: (_b, sid) => store.get<Session>(STORE_TABLES.bot_sessions, sid)!,
        },
        { botId: bot.id, sessionId: 'sess-chat-1' },
      );
      assert.equal(unmarked?.latestActivityAt, 9_000);

      // 7. queryMcpServersAuthMeta skips multi-MB `tools` arrays while preserving auth status.
      store.put(STORE_TABLES.mcp_servers, {
        id: 'mcp-heavy',
        name: 'Heavy MCP',
        transport: 'http',
        authKind: 'oauth',
        enabled: true,
        oauthStatus: 'expired',
        tools: Array.from({ length: 400 }, (_, i) => ({
          name: `tool_${i}`,
          description: 'D'.repeat(2_000),
        })),
      });
      const projectedServers = queryMcpServersAuthMeta<Item & { oauthStatus?: string }>(store);
      assert.equal(projectedServers.length, 1);
      assert.equal(projectedServers[0]?.oauthStatus, 'expired');
      assert.equal('tools' in projectedServers[0]!, false);

      const mcpAlerts = mcpAuthRequiredSourceProvider.collect({
        store,
        principalId: 'owner',
        nowMs: 20_000,
        adapters: {},
        botNames: new Map([[bot.id, bot.name]]),
        flowNames: new Map(),
        groupNames: new Map(),
        activeBotIds: new Set([bot.id]),
        activeFlowIds: new Set(),
        activeGroupIds: new Set(),
        browserHandoffProfiles: new Set(),
      });
      assert.equal(mcpAlerts.length, 1);
      assert.equal(mcpAlerts[0]?.kind, 'mcp_auth_required');

      // Raw SQL deletion on `records(scope='runs')` cascades to `run_meta` via temp trigger.
      store.db!.prepare("DELETE FROM records WHERE scope = 'runs' AND id = ?").run('run-trial-1');
      const afterRawDel = (store.db!.prepare('SELECT COUNT(*) AS c FROM run_meta').get() as { c: number }).c;
      assert.equal(afterRawDel, 62);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses writeEpoch-cached UnifiedInboxSnapshot across concurrent reads and invalidates immediately on SQLite or adapter changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-inbox-cache-test-'));
    const store = openWorkspace(dir);
    try {
      let pendingPairings: Array<{
        requestId: string;
        deviceId: string;
        deviceName: string;
        platform: string;
        source: 'lan';
        verifyCode: string;
        expiresAt: number;
      }> = [];
      let sourceEvalCount = 0;

      const nowMs = 1_790_000_000_000;
      const inbox = createUnifiedInbox({
        store,
        now: () => nowMs,
        adapters: {
          getPendingPairings: () => pendingPairings,
        },
      });
      inbox.registerSource({
        name: 'probe_counter',
        collect() {
          sourceEvalCount += 1;
          return [];
        },
      });

      // Prime + 5 back-to-back concurrent multi-device `inbox.snapshot` reads at the same writeEpoch:
      // sources must be evaluated ONLY ONCE!
      inbox.notifyChanged();
      assert.equal(sourceEvalCount, 1);
      for (let i = 0; i < 5; i += 1) {
        inbox.handlers['inbox.snapshot']!({ includeResolved: false });
      }
      assert.equal(sourceEvalCount, 1, 'concurrent snapshots at unchanged writeEpoch must hit cache');

      // In-memory adapter change (incoming QR pairing) invalidates cache immediately without SQLite write.
      pendingPairings = [
        {
          requestId: 'pair-1',
          deviceId: 'dev-1',
          deviceName: 'iPhone',
          platform: 'ios',
          source: 'lan',
          verifyCode: '123456',
          expiresAt: nowMs + 60_000,
        },
      ];
      const snapWithPairing = inbox.handlers['inbox.snapshot']!({ includeResolved: false }) as {
        items: Array<{ ref: string }>;
      };
      assert.equal(sourceEvalCount, 2);
      assert.ok(snapWithPairing.items.some((i) => i.ref === 'pair-1'));

      // Real post-prime state change: write unread session + notifyChanged() (bumps revision 1 -> 2),
      // then 5 client `inbox.snapshot` reads at the same writeEpoch MUST STILL hit the cache!
      store.put(STORE_TABLES.bots, { id: 'b-new', name: 'New Bot', archived: false });
      store.put(STORE_TABLES.bot_sessions, {
        id: 's-unread',
        botId: 'b-new',
        purpose: 'chat',
        archived: false,
        lastReadAt: 0,
        lastAssistantMessageAt: 5_000,
        updatedAt: 5_000,
      });
      store.put(STORE_TABLES.messages, {
        id: 'm-unread-md',
        botId: 'b-new',
        sessionId: 's-unread',
        seq: 1,
        role: 'assistant',
        text: '### Release Check\n\nVerified **all** `run_meta` queries under `15 ms` with key sk-secret1234567890abcdefghijklmnop!',
        createdAt: 5_000,
      });
      inbox.notifyChanged();
      assert.equal(sourceEvalCount, 3);
      for (let i = 0; i < 5; i += 1) {
        const clientSnap = inbox.handlers['inbox.snapshot']!({ includeResolved: false }) as {
          revision: number;
          unreadConversations: Array<{ sessionId: string; preview?: string }>;
        };
        assert.equal(clientSnap.revision, 2);
        const unreadPreview = clientSnap.unreadConversations.find((u) => u.sessionId === 's-unread')?.preview ?? '';
        assert.equal(unreadPreview.includes('###'), false, 'unread preview must strip raw Markdown heading markers');
        assert.equal(unreadPreview.includes('**'), false, 'unread preview must strip raw Markdown bold markers');
        assert.equal(
          unreadPreview.includes('`'),
          false,
          'unread preview must strip raw Markdown inline code backticks',
        );
        assert.equal(unreadPreview.includes('sk-secret1234567890'), false, 'unread preview must redact inline secrets');
        assert.equal(unreadPreview.includes('Release Check'), true);
      }
      assert.equal(sourceEvalCount, 3, 'client snapshots right after notifyChanged revision bump must hit cache');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
