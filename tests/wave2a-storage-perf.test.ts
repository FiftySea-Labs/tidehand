import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DingTalkChannelDriver } from '../src/main/channels/dingtalk';
import { FeishuChannelDriver } from '../src/main/channels/feishu';
import { WeComChannelDriver } from '../src/main/channels/wecom';
import { buildDiagnosticBundle } from '../src/main/diagnostics/bundle';
import { DiagnosticsLogger } from '../src/main/diagnostics/logger';
import { BoundedLogWriter } from '../src/main/diagnostics/writer';
import { collectWorkspaceDbStats } from '../src/main/storage/db-stats';
import { hasActiveScheduleRun, queryRecentScheduleOccurrencesByStatus } from '../src/main/storage/indexed-queries';
import { classifyPendingMigrations } from '../src/main/storage/migration-backup-policy';
import { CURRENT_SCHEMA_VERSION, openWorkspace } from '../src/main/storage/sqlite';
import {
  LONG_STREAMING_CODE_DEFER_CHARS,
  LONG_STREAMING_CODE_DEFER_LINES,
  shouldDeferStreamingCodeHighlight,
} from '../src/renderer/shared/execution/code-highlight-policy';

describe('Wave 2A: migration backup skip classifier (fail-closed)', () => {
  it('skips backup ONLY for strictly additive DDL and fails closed on triggers, drops, writes, or functions', () => {
    assert.equal(
      classifyPendingMigrations([
        `-- additive index & table
         CREATE TABLE IF NOT EXISTS session_file_history (id TEXT PRIMARY KEY);
         CREATE INDEX IF NOT EXISTS idx_foo ON records(id) WHERE scope = 'runs';
         ALTER TABLE usage_ledger ADD COLUMN extra TEXT;`,
      ]).skipBackup,
      true,
    );

    assert.equal(classifyPendingMigrations(['DROP TRIGGER IF EXISTS records_search_insert;']).skipBackup, false);
    assert.equal(classifyPendingMigrations(["DELETE FROM records WHERE scope='old';"]).skipBackup, false);
    assert.equal(
      classifyPendingMigrations(['CREATE TRIGGER t AFTER INSERT ON records BEGIN SELECT 1; END;']).skipBackup,
      false,
    );
    assert.equal(classifyPendingMigrations(['CREATE VIRTUAL TABLE x USING fts5(a);']).skipBackup, false);
    assert.equal(classifyPendingMigrations([() => {}]).skipBackup, false);
    // String literals containing keywords like DELETE must not cause false rejects inside additive DDL.
    assert.equal(
      classifyPendingMigrations(["CREATE INDEX IF NOT EXISTS idx_lit ON records(id) WHERE scope = 'DELETE';"])
        .skipBackup,
      true,
    );
  });

  it('creates pre-migration backup when upgrading to Migration 21 (virtual FTS5 table & rebuild)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2a-skip-backup-'));
    try {
      const first = openWorkspace(dir);
      first.db!.exec('PRAGMA user_version = 20;');
      first.close();

      const backupsDir = join(dir, 'backups');
      assert.equal(existsSync(backupsDir), false);

      const upgraded = openWorkspace(dir);
      try {
        assert.equal(
          (upgraded.db!.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
          CURRENT_SCHEMA_VERSION,
        );
        assert.equal(
          existsSync(backupsDir),
          true,
          'Non-additive Migration 21 (CREATE VIRTUAL TABLE + DELETE) must trigger fail-closed backup',
        );
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A: async FTS5 queue with 0ms search consistency', () => {
  it('serves newly inserted, updated, and deleted records with 0ms lag before worker flush and drains cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2a-fts-'));
    try {
      const store = openWorkspace(dir);
      try {
        store.put('messages', {
          id: 'm1',
          botId: 'bot-1',
          sessionId: 's1',
          text: 'AsyncSearchAlpha quarterly summary',
        });

        // 0ms consistency BEFORE flushFtsPending(): immediately searchable via pending overlay.
        assert.equal(store.search('messages', 'bot-1', 'AsyncSearchAlpha').length, 1);
        assert.equal(
          store.searchGlobal('AsyncSearchAlpha').some((h) => h.scope === 'messages' && h.id === 'm1'),
          true,
        );

        // Flush to FTS5 table cleanly.
        store.flushFtsPending?.();
        const pendingAfterFlush = (
          store.db!.prepare('SELECT COUNT(*) AS cnt FROM records_fts_pending').get() as { cnt: number }
        ).cnt;
        assert.equal(pendingAfterFlush, 0);
        assert.equal(store.search('messages', 'bot-1', 'AsyncSearchAlpha').length, 1);

        // Update message -> old token vanishes immediately, new token appears immediately (0ms consistency).
        store.put('messages', {
          id: 'm1',
          botId: 'bot-1',
          sessionId: 's1',
          text: 'AsyncSearchBeta revised summary',
        });
        assert.equal(store.search('messages', 'bot-1', 'AsyncSearchAlpha').length, 0);
        assert.equal(store.search('messages', 'bot-1', 'AsyncSearchBeta').length, 1);

        // Delete message -> disappears immediately even before flush.
        store.remove('messages', 'm1');
        assert.equal(store.search('messages', 'bot-1', 'AsyncSearchBeta').length, 0);
        assert.equal(store.searchGlobal('AsyncSearchBeta').length, 0);

        store.flushFtsPending?.();
        const remainingFts = (
          store
            .db!.prepare("SELECT COUNT(*) AS cnt FROM records_fts WHERE scope='messages' AND item_id='m1'")
            .get() as {
            cnt: number;
          }
        ).cnt;
        assert.equal(remainingFts, 0);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A: lossless >7d run_events slimming, dbstat diagnostics & indexed schedule queries', () => {
  it('slims >7d terminal run deltas & >4KiB tool_end without touching messages or active runs, and exports zero-PII db-stats.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2a-slim-'));
    try {
      const store = openWorkspace(dir);
      try {
        const now = Date.UTC(2026, 11, 21, 12, 0, 0);
        const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
        const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;

        // 1. Messages must NEVER be touched by retention pruning or slimming.
        store.put('messages', { id: 'msg-keep', botId: 'b1', sessionId: 's1', text: 'Private secret message content' });

        // 2. Old terminal run (>7d, <30d) with deltas + oversized tool_end.
        store.put('runs', {
          id: 'run-old',
          status: 'succeeded',
          createdAt: tenDaysAgo,
          endedAt: tenDaysAgo + 5_000,
          text: 'Final answer preserved',
          request: { executor: { kind: 'bot', id: 'b1' }, trigger: 'message' },
        });
        store.append({ runId: 'run-old', seq: 1, type: 'delta', payload: { text: 'chunk 1' } });
        store.append({ runId: 'run-old', seq: 2, type: 'reasoning_delta', payload: { text: 'think 1' } });
        store.append({
          runId: 'run-old',
          seq: 3,
          type: 'tool_end',
          payload: { stepId: 'st-1', name: 'run_shell', status: 'confirmed', output: 'X'.repeat(8_000) },
        });

        // 3. Active run (>7d old) must NOT be slimmed.
        store.put('runs', {
          id: 'run-active',
          status: 'running',
          createdAt: tenDaysAgo,
          text: 'Still running',
          request: { executor: { kind: 'bot', id: 'b1' }, trigger: 'schedule', origin: { scheduleId: 'sched-1' } },
        });
        store.append({ runId: 'run-active', seq: 1, type: 'delta', payload: { text: 'live chunk' } });

        // 4. Recent terminal run (<7d) must NOT be slimmed.
        store.put('runs', {
          id: 'run-recent',
          status: 'succeeded',
          createdAt: twoDaysAgo,
          endedAt: twoDaysAgo + 1_000,
          text: 'Recent',
          request: { executor: { kind: 'bot', id: 'b1' }, trigger: 'message' },
        });
        store.append({ runId: 'run-recent', seq: 1, type: 'delta', payload: { text: 'recent chunk' } });

        // 5. Schedule occurrences indexed lookup + active run indexed check.
        store.put('schedule_occurrences', {
          id: 'occ-1',
          scheduleId: 'sched-1',
          status: 'missed',
          scheduledForUtc: now - 3_600_000,
        });
        store.put('schedule_occurrences', {
          id: 'occ-old',
          scheduleId: 'sched-1',
          status: 'missed',
          scheduledForUtc: tenDaysAgo,
        });

        const badRecent = queryRecentScheduleOccurrencesByStatus(store, ['missed', 'blocked'], now - 86_400_000);
        assert.deepEqual(
          badRecent.map((o) => o.id),
          ['occ-1'],
        );
        assert.equal(hasActiveScheduleRun(store, 'sched-1'), true);
        assert.equal(hasActiveScheduleRun(store, 'sched-none'), false);

        const res = store.pruneRetention!({ now });
        assert.equal(res.slimmedRuns, 1);
        assert.equal(res.slimmedDeltaEvents, 2);
        assert.equal(res.slimmedToolEvents, 1);

        // Old run events: deltas removed, tool_end slimmed with metadata preserved.
        const oldEvents = store.events('run-old', 0, 50);
        assert.equal(oldEvents.length, 1);
        assert.equal(oldEvents[0]?.type, 'tool_end');
        assert.equal(oldEvents[0]?.payload.slimmed, true);
        assert.equal(oldEvents[0]?.payload.name, 'run_shell');
        assert.ok(Number(oldEvents[0]?.payload.originalBytes) > 8_000);
        assert.equal(String(oldEvents[0]?.payload.preview).length, 512);

        // Active run, recent run, and messages are untouched.
        assert.equal(store.events('run-active', 0, 50).length, 1);
        assert.equal(store.events('run-recent', 0, 50).length, 1);
        assert.equal(store.get('messages', 'msg-keep')?.text, 'Private secret message content');

        // Zero-PII dbstat diagnostics & diagnostic bundle integration.
        const stats = collectWorkspaceDbStats(store.db!, dir);
        assert.equal(stats.dbstatAvailable, true);
        assert.ok(stats.pageSize > 0);
        assert.ok(stats.topObjects.length > 0);
        assert.ok(!JSON.stringify(stats).includes('Private secret message content'));

        const logDir = join(dir, 'logs');
        const writer = new BoundedLogWriter({ logDir });
        const logger = new DiagnosticsLogger({ writer, level: 'info', devMirror: false });
        const bundle = buildDiagnosticBundle(
          {
            store,
            logger,
            appVersion: '0.1.27',
            isPackaged: false,
            rosettaTranslated: false,
            crashDumps: [],
            dbStats: store.getDbStats?.(),
          },
          { mode: 'standard' },
        );
        const dbStatsEntry = bundle.entries.find((e) => e.path === 'db-stats.json');
        assert.ok(dbStatsEntry, 'Diagnostic bundle must include db-stats.json');
        assert.ok(!Buffer.from(dbStatsEntry.data).toString('utf8').includes('Private secret message content'));
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A: streaming code highlight deferral & lazy channel SDK generation guards', () => {
  it('defers syntax highlight only for active streaming tail fences >= 4000 chars or >= 80 lines', () => {
    assert.equal(
      shouldDeferStreamingCodeHighlight({
        streaming: true,
        isStreamingTail: true,
        codeLength: LONG_STREAMING_CODE_DEFER_CHARS,
        lineCount: 10,
      }),
      true,
    );
    assert.equal(
      shouldDeferStreamingCodeHighlight({
        streaming: true,
        isStreamingTail: true,
        codeLength: 200,
        lineCount: LONG_STREAMING_CODE_DEFER_LINES,
      }),
      true,
    );
    assert.equal(
      shouldDeferStreamingCodeHighlight({
        streaming: true,
        isStreamingTail: false,
        codeLength: 10_000,
        lineCount: 200,
      }),
      false,
    );
    assert.equal(
      shouldDeferStreamingCodeHighlight({
        streaming: false,
        isStreamingTail: true,
        codeLength: 10_000,
        lineCount: 200,
      }),
      false,
    );
  });

  it('cancels stale in-flight lazy channel start cleanly when stop() fires mid-start', async () => {
    const statuses: string[] = [];
    let releaseConnect!: () => void;
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    let disconnected = false;
    const ding = new DingTalkChannelDriver('ch-dt', {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ accessToken: 'tok', expireIn: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      dwClientFactory: () => ({
        registerCallbackListener: () => {},
        connect: () => {
          markConnectStarted();
          return new Promise<void>((resolve) => {
            releaseConnect = resolve;
          });
        },
        disconnect: () => {
          disconnected = true;
        },
        socketCallBackResponse: () => {},
      }),
    });

    const startPromise = ding.start(
      { clientId: 'cid', clientSecret: 'csec' },
      {},
      {
        onMessage: async () => {},
        onAction: async () => {},
        onStatus: (s) => statuses.push(s),
      },
    );
    await connectStarted;
    await ding.stop();
    releaseConnect();
    await startPromise;
    assert.equal(disconnected, true, 'Superseded client must be disconnected');
    assert.ok(!statuses.includes('connected'), 'Cancelled start must never emit connected');

    // Verify Feishu & WeCom drivers instantiate with zero eager SDK side effects.
    assert.ok(new FeishuChannelDriver('ch-f'));
    assert.ok(new WeComChannelDriver());
  });
});
