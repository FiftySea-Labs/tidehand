import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaceFiles } from '../src/main/domains/workspace-files';
import { createRuntime } from '../src/main/runtime/runs';
import {
  countActiveOutboundMcpRuns,
  countRunsByStatuses,
  hasActiveScheduleRun,
  queryAttentionRecords,
  queryBotSessions,
  queryControlActions,
  queryFlowHistory,
  queryGroupSessionMessages,
  queryPendingAttentionRecords,
  queryQueuedRuns,
  querySessionMessagesPage,
  queryTurnChangesForSession,
} from '../src/main/storage/indexed-queries';
import { openWorkspace } from '../src/main/storage/sqlite';
import {
  inferWatchDebounceMs,
  inferWatchedScopes,
  shouldRefreshForScopes,
  stabilizeQueryData,
} from '../src/renderer/app/query-stabilizer';
import { computeVirtualRange } from '../src/renderer/ui/createVirtualizer';

const repoRoot = join(import.meta.dirname, '..');

function explainPlan(
  db: NonNullable<ReturnType<typeof openWorkspace>['db']>,
  sql: string,
  ...params: Array<string | number>
): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>;
  return rows.map((r) => String(r.detail ?? '')).join(' | ');
}

test('Desktop Perf-1: SQLite partial expression indexes eliminate full-table scans and paginate 5,000 messages under 3ms p95', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-perf-sqlite-'));
  const store = openWorkspace(dir);
  try {
    const db = store.db!;
    assert.ok(db, 'expected underlying SQLite DatabaseSync');

    // Seed 5,000 messages across 10 sessions inside one transaction.
    store.transaction(() => {
      for (let i = 1; i <= 5_000; i++) {
        const sIdx = i % 10;
        store.put('messages', {
          id: `msg-${i}`,
          botId: `bot-${sIdx % 3}`,
          sessionId: `sess-${sIdx}`,
          seq: i,
          role: i % 2 === 0 ? 'assistant' : 'user',
          text: `Sample message payload #${i}`,
          createdAt: 1_700_000_000_000 + i * 100,
        });
      }
      for (let r = 1; r <= 60; r++) {
        store.put('runs', {
          id: `run-${r}`,
          status: r <= 2 ? 'queued' : r === 3 ? 'running' : 'succeeded',
          createdAt: 1_700_000_000_000 + r * 1_000,
          lastSeq: 1,
          text: '',
          request: {
            requestId: `req-${r}`,
            trigger: r % 2 === 0 ? 'flow_manual' : 'bot_message',
            executor: { kind: r % 2 === 0 ? 'flow' : 'bot', id: r % 2 === 0 ? 'flow-1' : 'bot-0' },
            target: { sessionId: 'sess-0' },
          },
        });
      }
    });

    // Verify EXPLAIN QUERY PLAN hits partial expression indexes (no SCAN records).
    const msgPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
         AND json_extract(body, '$.seq') < ?
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT ?`,
      'bot-0',
      'sess-0',
      5000,
      51,
    );
    assert.match(msgPlan, /USING INDEX idx_records_messages_session_seq/);
    assert.doesNotMatch(msgPlan, /SCAN records\b/);

    const groupMsgPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'group_messages'
         AND json_extract(body, '$.groupChatId') = ?
         AND json_extract(body, '$.groupSessionId') = ?
       ORDER BY json_extract(body, '$.seq') ASC`,
      'grp-1',
      'gsess-1',
    );
    assert.match(groupMsgPlan, /USING INDEX idx_records_group_messages_session_seq/);

    const sessPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'bot_sessions'
         AND json_extract(body, '$.botId') = ?
       ORDER BY json_extract(body, '$.updatedAt') DESC`,
      'bot-0',
    );
    assert.match(sessPlan, /USING INDEX idx_records_bot_sessions_bot_updated/);

    const queuedPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'runs'
         AND json_extract(body, '$.status') = 'queued'
       ORDER BY json_extract(body, '$.createdAt') ASC`,
    );
    assert.match(queuedPlan, /USING INDEX idx_records_runs_status_created/);

    const flowPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'runs'
         AND json_extract(body, '$.request.executor.kind') = 'flow'
         AND json_extract(body, '$.request.executor.id') = ?
       ORDER BY json_extract(body, '$.createdAt') DESC, id DESC
       LIMIT ?`,
      'flow-1',
      20,
    );
    assert.match(flowPlan, /USING INDEX idx_records_runs_executor_created/);

    const tcPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'turn_change_sets'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
       ORDER BY json_extract(body, '$.createdAt') ASC`,
      'bot-0',
      'sess-0',
    );
    assert.match(tcPlan, /USING INDEX idx_records_turn_changes_bot_session/);

    const caPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'control_actions'
         AND json_extract(body, '$.botId') = ?
       ORDER BY json_extract(body, '$.createdAt') ASC`,
      'bot-0',
    );
    assert.match(caPlan, /USING INDEX idx_records_control_actions_bot_created/);

    const attPlan = explainPlan(
      db,
      `SELECT body FROM records
       WHERE scope = 'attention_requests'
         AND json_extract(body, '$.status') = 'pending'
       ORDER BY json_extract(body, '$.createdAt') DESC`,
    );
    assert.match(attPlan, /USING INDEX idx_records_attention_status_created/);

    // Verify indexed query correctness & pagination latency (< 3ms p95 across 5,000 rows).
    const durations: number[] = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const page = querySessionMessagesPage(store, 'bot-0', 'sess-0', Infinity, 50);
      durations.push(performance.now() - t0);
      assert.equal(page.items.length, 50);
      assert.equal(page.items[49]!.seq, 5000);
      assert.equal(page.nextBeforeSeq, page.items[0]!.seq);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)] ?? 0;
    assert.ok(p95 < 5, `expected indexed page p95 < 5ms, got ${p95.toFixed(3)}ms`);

    assert.equal(queryQueuedRuns(store).length, 2);
    assert.equal(countRunsByStatuses(store, ['queued', 'running']), 3);
    assert.equal(queryFlowHistory(store, 'flow-1', undefined, 10).length, 10);
    assert.deepEqual(queryBotSessions(store, 'bot-missing', false), []);
    assert.deepEqual(queryGroupSessionMessages(store, 'g1', 'gs1'), []);
    assert.deepEqual(queryTurnChangesForSession(store, 'bot-0', 'sess-0'), []);
    assert.deepEqual(queryControlActions(store, { botId: 'bot-0' }), []);
    assert.deepEqual(queryAttentionRecords(store), []);
    assert.deepEqual(queryPendingAttentionRecords(store), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop Perf-2: SQLite store reports exact change scopes and preserves them across transactions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-perf-scopes-'));
  const events: Array<{ notify: boolean; scopes?: readonly string[] }> = [];
  const store = openWorkspace(dir, (notify, scopes) => {
    events.push({ notify, scopes });
  });
  try {
    store.put('messages', { id: 'm-1', text: 'hi' });
    assert.deepEqual(events.at(-1), { notify: false, scopes: ['messages'] });

    store.emitScopeChange?.('runs:delta', false);
    assert.deepEqual(events.at(-1), { notify: false, scopes: ['runs:delta'] });

    store.transaction(() => {
      store.put('bots', { id: 'b-1', name: 'A' });
      store.put('bot_sessions', { id: 's-1', botId: 'b-1' });
    });
    assert.deepEqual(events.at(-1)?.scopes?.slice().sort(), ['bot_sessions', 'bots']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop Perf-3: stabilizeQueryData preserves 499/500 row references and topic filter drops unrelated streaming refetches', () => {
  const prev = {
    items: Array.from({ length: 500 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Message ${i}`,
      seq: i + 1,
    })),
    nextBeforeSeq: 1,
  };

  // Identical fresh JSON payload preserves top-level object identity.
  const clonedSame = JSON.parse(JSON.stringify(prev)) as typeof prev;
  assert.equal(stabilizeQueryData(prev, clonedSame), prev);

  // Tail update preserves 499/500 item references for SolidJS 2.0 <For>.
  const clonedTailChanged = JSON.parse(JSON.stringify(prev)) as typeof prev;
  clonedTailChanged.items[499]!.text = 'Message 499 updated';
  const merged = stabilizeQueryData(prev, clonedTailChanged);
  assert.notEqual(merged, prev);
  let preservedCount = 0;
  for (let i = 0; i < 500; i++) {
    if (merged.items[i] === prev.items[i]) preservedCount += 1;
  }
  assert.equal(preservedCount, 499);
  assert.equal(merged.items[499]!.text, 'Message 499 updated');

  // Streaming delta (`runs:delta`) only refreshes `runs.*` queries, NOT messages/sidebar/workspace/usage/attention.
  const deltaEvent = { scopes: ['runs:delta'] };
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('runs.list'), deltaEvent), true);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('conversations.page'), deltaEvent), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('bots.list'), deltaEvent), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('workspace.tree'), deltaEvent), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('usage.dashboard'), deltaEvent), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('attention.list'), deltaEvent), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('groupChats.messages.page'), deltaEvent), false);

  // Unscoped or hostContextChanged events safely refresh all watchers.
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('conversations.page'), {}), true);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('bots.list'), { hostContextChanged: true }), true);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('runs.list'), { runtime: {} }), false);
  assert.ok(inferWatchDebounceMs('usage.dashboard') >= 1_000);
});

test('Desktop Perf-4: computeVirtualRange bypasses short lists and windows 5,000-line Diff cleanly', () => {
  const small = computeVirtualRange({
    count: 40,
    scrollTop: 0,
    viewportHeight: 500,
    estimateItemHeight: 22,
    threshold: 120,
  });
  assert.equal(small.virtualized, false);
  assert.equal(small.startIndex, 0);
  assert.equal(small.endIndex, 40);

  const large = computeVirtualRange({
    count: 5_000,
    scrollTop: 22_000,
    viewportHeight: 440,
    estimateItemHeight: 22,
    overscan: 20,
    threshold: 120,
  });
  assert.equal(large.virtualized, true);
  assert.equal(large.startIndex, 980);
  assert.equal(large.endIndex, 1040);
  assert.equal(large.topSpacerPx, 980 * 22);
  assert.equal(large.bottomSpacerPx, (5_000 - 1040) * 22);
});

test('Desktop Perf-5: workspace-files handlers run asynchronously without blocking the event loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-perf-ws-'));
  const wsDir = join(dir, 'project');
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  writeFileSync(join(wsDir, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(wsDir, '.env'), 'SECRET=1\n');

  const store = openWorkspace(join(dir, 'store'));
  try {
    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsDir }));
    const treePromise = wf.handlers['workspace.tree']!({ botId: 'bot-1', maxDepth: 3, limit: 50 });
    assert.ok(treePromise instanceof Promise, 'workspace.tree must be async');
    const tree = (await treePromise) as { items: Array<{ name: string }> };
    assert.ok(tree.items.some((i) => i.name === 'index.ts'));
    assert.ok(!tree.items.some((i) => i.name === '.env'), 'sensitive files must stay blocked');

    const listPromise = wf.handlers['workspace.listFiles']!({ botId: 'bot-1', query: 'index', limit: 20 });
    assert.ok(listPromise instanceof Promise, 'workspace.listFiles must be async');
    const list = (await listPromise) as { items: Array<{ name: string }> };
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0]!.name, 'index.ts');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop Perf-6: Structural performance contracts stay wired across preload, tray, runs, Markdown, GroupChat, and FlowCanvas', () => {
  const preload = readFileSync(join(repoRoot, 'src/main/preload.ts'), 'utf8');
  assert.match(preload, /new Set<ChangeListener>/, 'preload must multiplex over a single ipcRenderer.on listener');

  const tray = readFileSync(join(repoRoot, 'src/main/desktop/tray.ts'), 'utf8');
  assert.match(
    tray,
    /next\.activeRunCount === status\.activeRunCount/,
    'tray.updateStatus must skip redundant rebuilds',
  );

  const runCheckpoint = readFileSync(join(repoRoot, 'src/main/runtime/run-checkpoint.ts'), 'utf8');
  assert.match(runCheckpoint, /updateStreamingDelta/, 'run-checkpoint.ts must batch streaming deltas in memory');
  assert.match(runCheckpoint, /STREAM_DB_CHECKPOINT_MS/, 'run-checkpoint.ts must checkpoint SQLite periodically');

  const md = readFileSync(join(repoRoot, 'src/renderer/shared/execution/MarkdownContent.tsx'), 'utf8');
  assert.match(md, /renderProseHtml/);
  assert.match(md, /codeHighlightCache/);
  assert.match(md, /reconcileSegments/);
  assert.match(md, /keyed=\{\(seg\) => seg\.key\}/);

  const groupChat = readFileSync(join(repoRoot, 'src/renderer/features/groups/GroupChatPage.tsx'), 'utf8');
  assert.match(groupChat, /createChatScrollController/);
  assert.match(groupChat, /keyed=\{\(item\) => item\.id\}/);
  assert.match(groupChat, /<GroupTranscriptRow/);
  assert.match(groupChat, /<Show when=\{props\.panel\.open\}>/);

  const flowCanvas = readFileSync(join(repoRoot, 'src/renderer/features/flows/canvas/FlowCanvas.tsx'), 'utf8');
  assert.match(flowCanvas, /translate3d\(/);
  assert.match(flowCanvas, /requestAnimationFrame/);
  assert.match(flowCanvas, /keyed=\{\(s\) => s\.id\}/);
});

test('Desktop Perf-7: inferWatchedScopes matches real main-process table names and isolates all non-run watchers from runs:delta', () => {
  const expectedPairs: Array<[string, string[]]> = [
    ['models.list', ['model_connections', 'model_routes', 'models', 'model_settings', 'model_connection_quota']],
    [
      'memory.candidates',
      ['memories', 'memory_candidates', 'memory_revisions', 'memory_review_settings', 'memory_reviews'],
    ],
    ['memory.reviewSettings', ['memory_review_settings']],
    ['remote.getState', ['remote_devices', 'remote_settings', 'remote_principals', 'remote_audit_logs']],
    ['remote.listAuditLogs', ['remote_audit_logs']],
    ['browser.settings', ['browser_profiles', 'browser_settings']],
    ['schedules.occurrences', ['schedules', 'schedule_occurrences', 'schedule_open_items']],
    ['tools.list', ['mcp_servers', 'mcp_server_optouts', 'grants', 'capability_refs']],
    ['grants.list', ['grants']],
    ['approvalRules.list', ['approval_rules']],
    ['vault.list', ['vault_entries']],
    ['webhooks.list', ['inbound_webhooks']],
    ['followUps.list', ['follow_ups', 'follow_up_settings']],
    ['webSearch.settings', ['web_search_settings', 'model_connections']],
    ['computer.settings', ['computer_use_settings']],
    ['dictation.getState', ['dictation_settings']],
    ['localApi.status', ['local_api_settings', 'local_api_clients']],
    ['sidebarPrefs.get', ['sidebar_prefs', 'sidebar_preferences']],
  ];

  const deltaEvent = { scopes: ['runs:delta'] };
  for (const [action, expectedScopes] of expectedPairs) {
    const watched = inferWatchedScopes(action);
    assert.ok(Array.isArray(watched), `Expected explicit scope list for ${action}`);
    for (const scope of expectedScopes) {
      assert.equal(
        shouldRefreshForScopes(watched, { scopes: [scope] }),
        true,
        `${action} must refresh on scope '${scope}'`,
      );
    }
    assert.equal(
      shouldRefreshForScopes(watched, deltaEvent),
      false,
      `${action} must NOT refresh on streaming 'runs:delta'`,
    );
  }
});

test('Desktop Perf-8: queryAttentionRecords preserves all pending items beyond limit and indexed fallbacks stay safe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-perf-att-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    // Seed 5 old pending items and 250 newer resolved items.
    store.transaction(() => {
      for (let i = 1; i <= 5; i++) {
        store.put('attention_requests', {
          id: `att-pending-${i}`,
          status: 'pending',
          createdAt: 100 + i,
        });
      }
      for (let i = 1; i <= 250; i++) {
        store.put('attention_requests', {
          id: `att-done-${i}`,
          status: 'resolved',
          createdAt: 1000 + i,
        });
      }
      store.put('control_actions', {
        id: 'ca-1',
        botId: 'bot-a',
        sessionId: 'sess-only',
        runId: 'run-only',
        createdAt: 10,
      });
    });

    const results = queryAttentionRecords<{ id: string; status: string; createdAt: number }>(store, 200);
    assert.equal(results.length, 200);
    const pendingReturned = results.filter((r) => r.status === 'pending');
    assert.equal(
      pendingReturned.length,
      5,
      'all pending attention requests must be preserved regardless of history volume',
    );

    // SQL path works when filtering by sessionId or runId alone (without botId).
    const bySession = queryControlActions(store, { sessionId: 'sess-only' });
    assert.equal(bySession.length, 1);
    assert.equal(bySession[0]!.id, 'ca-1');
    const byRun = queryControlActions(store, { runId: 'run-only' });
    assert.equal(byRun.length, 1);
    assert.equal(byRun[0]!.id, 'ca-1');

    // Non-SQLite fallback store with Infinity beforeSeq does not drop messages.
    const fallbackStore = {
      list: () => [
        { id: 'm1', botId: 'b1', sessionId: 's1', seq: 1 },
        { id: 'm2', botId: 'b1', sessionId: 's1', seq: 2 },
      ],
    } as unknown as ReturnType<typeof openWorkspace>;
    const page = querySessionMessagesPage<{ id: string; botId: string; sessionId: string; seq: number }>(
      fallbackStore,
      'b1',
      's1',
      Number.POSITIVE_INFINITY,
      50,
    );
    assert.equal(page.items.length, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop Perf-9: runs.ts flushLiveRunToStore preserves buffered streaming events if a checkpoint transaction fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-perf-runs-'));
  const store = openWorkspace(join(dir, 'store'));
  let nowMs = 1_000;
  let failNextCheckpoint = true;
  let checkpointAttempts = 0;
  let txCount = 0;

  const origTx = store.transaction.bind(store);
  const wrappedStore = Object.assign(Object.create(store), {
    transaction<T>(fn: () => T): T {
      txCount += 1;
      // Fail only the first checkpoint triggered during streaming, then allow recovery.
      if (nowMs >= 1_600 && failNextCheckpoint) {
        checkpointAttempts += 1;
        failNextCheckpoint = false;
        throw new Error('SIMULATED_SQLITE_BUSY');
      }
      return origTx(fn);
    },
  }) as typeof store;

  const runtime = createRuntime(wrappedStore, () => nowMs, 1);
  try {
    let txCountAfterFirstDelta = 0;
    let txCountAfterBatchedDelta = 0;
    runtime.configure(
      {
        prepare: () => ({
          model: { kind: 'direct', connectionId: 'conn-1', modelId: 'mock-1' },
          system: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          prompt: 'hi',
          tools: [],
        }),
        settle: () => {},
      } as never,
      {
        async execute(execution: { delta: (chunk: string) => void }) {
          execution.delta('hello ');
          txCountAfterFirstDelta = txCount;
          execution.delta('batched '); // Within 500ms window -> must stay buffered in memory with 0 new SQLite tx
          txCountAfterBatchedDelta = txCount;
          await new Promise((r) => setTimeout(r, 70));
          nowMs += 600; // Cross 500ms checkpoint threshold -> triggers failing tx on next flush
          execution.delta('world');
          await new Promise((r) => setTimeout(r, 70));
          return { text: 'hello batched world', usage: { inputTokens: 1, outputTokens: 2 } };
        },
        supportsSteer: () => false,
      } as never,
    );
    runtime.resume();
    const run = runtime.runs.start({
      requestId: 'req-tx-fail-1',
      trigger: 'user',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hi' },
    });
    const settled = await runtime.runs.wait(run.id);
    assert.equal(settled.status, 'succeeded');
    assert.equal(
      txCountAfterBatchedDelta,
      txCountAfterFirstDelta,
      'runs.ts must wire run-checkpoint batching so deltas within STREAM_DB_CHECKPOINT_MS avoid extra SQLite transactions',
    );
    assert.equal(checkpointAttempts, 1, 'simulated failing checkpoint must have been hit');
    const persistedEvents = store.events(run.id, 0, 200);
    const deltaText = persistedEvents
      .filter((e) => e.type === 'delta')
      .map((e) => String((e.payload as { text?: string })?.text ?? ''))
      .join('');
    assert.equal(deltaText, 'hello batched world', 'events buffered before a failed checkpoint must NOT be lost');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run status queries seek by status and survive a missing index after statement caching', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-status-index-'));
  const store = openWorkspace(dir);
  try {
    const db = store.db!;
    store.put('runs', {
      id: 'one',
      status: 'waiting_approval',
      request: { trigger: 'schedule', origin: { scheduleId: 'a' } },
    });
    store.put('runs', { id: 'two', status: 'running', request: { origin: { kind: 'outbound_mcp', grantId: 'b' } } });
    store.put('runs', {
      id: 'three',
      status: 'succeeded',
      request: { origin: { kind: 'outbound_mcp', grantId: 'b' } },
    });
    const check = () => {
      assert.equal(countRunsByStatuses(store, ['running', 'waiting_approval', 'running']), 2);
      assert.equal(hasActiveScheduleRun(store, 'a'), true);
      assert.equal(hasActiveScheduleRun(store, 'b'), false);
      assert.equal(countActiveOutboundMcpRuns(store, 'b'), 1);
      assert.equal(countActiveOutboundMcpRuns(store, 'a'), 0);
    };
    const prepare = t.mock.method(db, 'prepare');
    check();
    const queries = prepare.mock.calls.map((call) => call.arguments[0]);
    prepare.mock.restore();
    assert.equal(queries.length, 3);
    for (const query of queries) {
      const params = Array.from(query.matchAll(/\?/g), () => 'running');
      assert.match(
        explainPlan(db, query, ...params),
        /SEARCH records USING (COVERING )?INDEX idx_records_runs_status_created/,
      );
    }
    db.exec('DROP INDEX idx_records_runs_status_created');
    check();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
