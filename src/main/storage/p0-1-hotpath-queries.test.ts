import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import type { Item, Run, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { createCoreSettings } from '../core/settings';
import { enrichBotsList, enrichGroupChatsList } from '../domains/entity-list-enrichment';
import { createUnifiedInbox } from '../domains/inbox';
import { collectUnreadConversations, proactiveAndFollowUpsSourceProvider } from '../domains/inbox-sources';
import { mcpAuthRequiredSourceProvider } from '../domains/mcp-auth-inbox-source';
import {
  indexSingleProjectFile,
  invalidateProjectIndexCache,
  removeSingleProjectFileIndex,
  syncProjectIndex,
} from '../domains/projects/indexer-core';
import { buildPresetPrincipalPolicy, OWNER_PRINCIPAL_ID, REMOTE_PRINCIPALS_TABLE } from '../remote/acl';
import {
  queryMessagesWithUiBlocksSince,
  queryProjectFileIndexByProject,
  queryRecentUndeliveredTerminalRuns,
  queryRunAttemptsByRunId,
} from './indexed-queries';
import { openWorkspace } from './sqlite';
import { getStatementCacheSize, prepareCached } from './statement-cache';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeProjectRecord(id: string, name: string, rootPath: string, now: number): ProjectRecord {
  return {
    id,
    version: 1,
    name,
    rootPath,
    extraReadPaths: [],
    leadBotId: 'bot-lead',
    memberBotIds: ['bot-lead'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function makeBotRun(id: string, botId: string, sessionId: string, status: Run['status'], createdAt: number): Run {
  return {
    id,
    status,
    lastSeq: 1,
    createdAt,
    endedAt: createdAt + 100,
    text: `Answer for ${id}`,
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId },
      input: { text: `Prompt ${id}` },
    },
  };
}

describe('P0-1: SQLite PRAGMAs, additive Migration 23, and bounded statement cache', () => {
  it('sets busy_timeout=5000, synchronous=NORMAL, cache_size=-65536 and skips VACUUM backup for v22 -> v23', () => {
    const dir = makeTempDir('tidehand-p01-pragmas-');
    try {
      const store = openWorkspace(dir);
      try {
        const db = store.db!;
        const busyTimeout = Number((db.prepare('PRAGMA busy_timeout').get() as { timeout?: number })?.timeout);
        const synchronous = Number((db.prepare('PRAGMA synchronous').get() as { synchronous?: number })?.synchronous);
        const cacheSize = Number((db.prepare('PRAGMA cache_size').get() as { cache_size?: number })?.cache_size);
        const userVersion = Number(
          (db.prepare('PRAGMA user_version').get() as { user_version?: number })?.user_version,
        );

        assert.equal(busyTimeout, 5000, 'busy_timeout must match fts-indexer worker (5000ms)');
        assert.equal(synchronous, 1, 'synchronous must be NORMAL (1)');
        assert.equal(cacheSize, -65536, 'cache_size must be -65536 (64 MiB)');
        assert.equal(userVersion, 23, 'schema must be upgraded to Migration 23');

        // Downgrade user_version to 22 and drop Migration 23 indexes to verify v22 -> v23 skips VACUUM backup.
        db.exec(`
          DROP INDEX IF EXISTS idx_records_messages_uiblocks_created;
          DROP INDEX IF EXISTS idx_records_bot_sessions_chat_unread;
          DROP INDEX IF EXISTS idx_records_group_sessions_group_updated;
          DROP INDEX IF EXISTS idx_records_run_attempts_run;
          DROP INDEX IF EXISTS idx_records_runs_mcp_auth_server;
          PRAGMA user_version = 22;
        `);
      } finally {
        store.close();
      }

      const backupsDir = join(dir, 'backups');
      assert.equal(existsSync(backupsDir), false);

      const upgraded = openWorkspace(dir);
      try {
        const db = upgraded.db!;
        assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 23);
        assert.equal(
          existsSync(backupsDir),
          false,
          'Strictly additive Migration 23 (CREATE INDEX IF NOT EXISTS) must skip VACUUM backup',
        );
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses cached statements per DatabaseSync and enforces maxEntries LRU bound', () => {
    const dir = makeTempDir('tidehand-p01-stmtcache-');
    try {
      const store = openWorkspace(dir);
      try {
        const db = store.db!;
        const s1 = prepareCached(db, 'SELECT 1 AS a', 3);
        const s1Again = prepareCached(db, 'SELECT 1 AS a', 3);
        assert.equal(s1, s1Again, 'identical SQL must return the exact cached StatementSync instance');

        prepareCached(db, 'SELECT 2 AS a', 3);
        prepareCached(db, 'SELECT 3 AS a', 3);
        assert.equal(getStatementCacheSize(db), 3);

        // Refresh s1 recency, then insert a 4th statement -> SELECT 2 must be evicted, keeping size at 3.
        prepareCached(db, 'SELECT 1 AS a', 3);
        prepareCached(db, 'SELECT 4 AS a', 3);
        assert.equal(getStatementCacheSize(db), 3);
        assert.equal(prepareCached(db, 'SELECT 1 AS a', 3), s1, 'recently accessed statement must survive eviction');
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-1: Hot-path indexed query parity, M18 ACL, TTL cache hit, and transactional cleanup', () => {
  it('preserves exact M18 non-owner group preview filtering, uiBlocks 7d window, MCP auth, and run_attempts queries', () => {
    const dir = makeTempDir('tidehand-p01-parity-');
    try {
      const store = openWorkspace(dir);
      try {
        const now = Date.now();
        const mixedPolicy = {
          ...buildPresetPrincipalPolicy('family', 'member-mixed', 'Mixed Member', now, 1),
          bots: { defaultMode: 'none' as const, grants: { 'bot-pub': 'chat_shared' as const } },
          groups: { defaultMode: 'none' as const, grants: { 'gc-1': 'chat_shared' as const } },
        };
        store.put(REMOTE_PRINCIPALS_TABLE, mixedPolicy);

        store.put(STORE_TABLES.group_chats, {
          id: 'gc-1',
          name: 'Team Room',
          updatedAt: now - 10_000,
          lastActivityAt: now - 10_000,
        });
        store.put(STORE_TABLES.group_sessions, {
          id: 'gs-1',
          groupChatId: 'gc-1',
          visibility: 'shared',
          ownerPrincipalId: OWNER_PRINCIPAL_ID,
          lastBotMessageAt: now - 1_000,
          updatedAt: now - 1_000,
        });

        // Earlier message from authorized bot, followed by 25 newer messages from unauthorized bot-secret
        // to exercise multi-batch cursor pagination under M18 ACL.
        store.put(STORE_TABLES.group_messages, {
          id: 'gm-pub',
          groupChatId: 'gc-1',
          groupSessionId: 'gs-1',
          seq: 1,
          sender: { kind: 'bot', botId: 'bot-pub', displayName: 'PublicBot' },
          text: 'Authorized release note',
          createdAt: now - 50_000,
        });
        for (let i = 2; i <= 26; i++) {
          store.put(STORE_TABLES.group_messages, {
            id: `gm-sec-${i}`,
            groupChatId: 'gc-1',
            groupSessionId: 'gs-1',
            seq: i,
            sender: { kind: 'bot', botId: 'bot-secret', displayName: 'SecretBot' },
            text: `Confidential update ${i}`,
            createdAt: now - (30_000 - i * 100),
          });
        }

        const ownerGroups = enrichGroupChatsList(
          store,
          [{ id: 'gc-1', updatedAt: now - 10_000, lastActivityAt: now - 10_000 }],
          OWNER_PRINCIPAL_ID,
        );
        assert.equal(ownerGroups[0]?.lastMessagePreview, 'SecretBot: Confidential update 26');

        const memberGroups = enrichGroupChatsList(
          store,
          [{ id: 'gc-1', updatedAt: now - 10_000, lastActivityAt: now - 10_000 }],
          'member-mixed',
        );
        assert.equal(
          memberGroups[0]?.lastMessagePreview,
          'PublicBot: Authorized release note',
          'M18 non-owner must skip unauthorized bot messages across pagination batches',
        );

        // uiBlocks 7d window partial index check
        store.put(STORE_TABLES.bots, { id: 'bot-pub', name: 'PublicBot', updatedAt: now });
        store.put(STORE_TABLES.bot_sessions, {
          id: 'sess-ui',
          botId: 'bot-pub',
          purpose: 'chat',
          updatedAt: now,
        });
        store.put(STORE_TABLES.messages, {
          id: 'msg-ui-recent',
          botId: 'bot-pub',
          sessionId: 'sess-ui',
          seq: 1,
          role: 'assistant',
          text: 'Check-in proposal',
          createdAt: now - 60_000,
          uiBlocks: [
            {
              kind: 'proactive_feedback',
              id: 'blk-1',
              feedbackState: 'active',
              sourceLabel: 'Daily digest',
              reason: 'Weekly metric anomaly',
              proposal: { action: 'inspect' },
            },
          ],
        });
        store.put(STORE_TABLES.messages, {
          id: 'msg-ui-expired',
          botId: 'bot-pub',
          sessionId: 'sess-ui',
          seq: 2,
          role: 'assistant',
          text: 'Old check-in',
          createdAt: now - 10 * 24 * 60 * 60_000,
          uiBlocks: [{ kind: 'proactive_feedback', id: 'blk-old', feedbackState: 'active' }],
        });
        const uiMsgs = queryMessagesWithUiBlocksSince(store, now - 7 * 24 * 60 * 60_000, 120);
        assert.deepEqual(
          uiMsgs.map((m) => m.id),
          ['msg-ui-recent'],
        );

        const proactiveItems = proactiveAndFollowUpsSourceProvider.collect({
          store,
          principalId: OWNER_PRINCIPAL_ID,
          nowMs: now,
          adapters: {},
          botNames: new Map([['bot-pub', 'PublicBot']]),
          flowNames: new Map(),
          groupNames: new Map(),
          activeBotIds: new Set(['bot-pub']),
          activeFlowIds: new Set(),
          activeGroupIds: new Set(),
          browserHandoffProfiles: new Set(),
        });
        assert.equal(
          proactiveItems.some((item) => item.ref === 'msg-ui-recent:blk-1'),
          true,
        );

        // MCP auth correlation without full runs scan
        store.put(STORE_TABLES.mcp_servers, {
          id: 'mcp-linear',
          name: 'Linear',
          transport: 'http',
          authKind: 'oauth',
          enabled: true,
          oauthStatus: 'expired',
          updatedAt: now - 500,
        });
        store.put(STORE_TABLES.runs, {
          ...makeBotRun('run-mcp-1', 'bot-pub', 'sess-ui', 'failed', now - 1_000),
          result: { mcpAuthRequired: { serverId: 'mcp-linear', code: 'MCP_AUTH_EXPIRED' } },
        });
        const mcpItems = mcpAuthRequiredSourceProvider.collect({
          store,
          principalId: OWNER_PRINCIPAL_ID,
          nowMs: now,
          adapters: {},
          botNames: new Map([['bot-pub', 'PublicBot']]),
          flowNames: new Map(),
          groupNames: new Map(),
          activeBotIds: new Set(['bot-pub']),
          activeFlowIds: new Set(),
          activeGroupIds: new Set(),
          browserHandoffProfiles: new Set(),
        });
        assert.equal(mcpItems.length, 1);
        assert.equal(mcpItems[0]?.entity.kind, 'bot');
        assert.equal(mcpItems[0]?.entity.id, 'bot-pub');
        assert.equal(mcpItems[0]?.entity.runId, 'run-mcp-1');

        // run_attempts indexed query
        store.put(STORE_TABLES.run_attempts, { id: 'att-a', runId: 'run-mcp-1', phase: 'terminal' });
        store.put(STORE_TABLES.run_attempts, { id: 'att-b', runId: 'run-other', phase: 'terminal' });
        const attempts = queryRunAttemptsByRunId<{ id: string; runId: string }>(store, 'run-mcp-1');
        assert.deepEqual(
          attempts.map((a) => a.id),
          ['att-a'],
        );
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hits syncProjectIndex TTL fast-path with 0 store.list calls and invalidates on single-file mutations', () => {
    const dataDir = makeTempDir('tidehand-p01-proj-data-');
    const projDir = makeTempDir('tidehand-p01-proj-root-');
    try {
      writeFileSync(join(projDir, 'alpha.md'), '# Alpha\nHello world.\n', 'utf8');
      writeFileSync(join(projDir, 'beta.md'), '# Beta\nSecond note.\n', 'utf8');
      const store = openWorkspace(dataDir);
      try {
        const project = makeProjectRecord('prj-ttl-1', 'TTL Project', projDir, 1_000);
        invalidateProjectIndexCache(project.id);
        const first = syncProjectIndex(store, project, { nowMs: 10_000, dataRoot: dataDir });
        assert.equal(first.indexedCount, 2);
        assert.equal(first.updatedCount, 2);

        // Verify queryProjectFileIndexByProject returns only this project's rows.
        store.put(STORE_TABLES.project_file_index, {
          id: 'other-prj:gamma.md',
          projectId: 'other-prj',
          relPath: 'gamma.md',
          name: 'gamma.md',
        });
        assert.equal(queryProjectFileIndexByProject(store, project.id).length, 2);

        // Spy on store.list during TTL cache hit: MUST be 0 calls!
        let listCalls = 0;
        const origList = store.list.bind(store);
        const spyStore: Store = {
          ...store,
          list: <T extends Item>(scope: string) => {
            listCalls += 1;
            return origList<T>(scope);
          },
        };
        // First prime spyStore cache, then hit TTL on spyStore.
        syncProjectIndex(spyStore, project, { force: true, nowMs: 20_000, dataRoot: dataDir });
        listCalls = 0;
        const hit = syncProjectIndex(spyStore, project, { nowMs: 22_000, dataRoot: dataDir });
        assert.equal(hit.indexedCount, 2);
        assert.equal(hit.updatedCount, 0);
        assert.equal(listCalls, 0, 'TTL fast-path must perform 0 store.list calls');

        // Mutating a single file must invalidate the TTL cache.
        writeFileSync(join(projDir, 'gamma.md'), '# Gamma\nNew file.\n', 'utf8');
        indexSingleProjectFile(spyStore, project, 'gamma.md', 23_000, dataDir);
        const afterAdd = syncProjectIndex(spyStore, project, { nowMs: 23_500, dataRoot: dataDir });
        assert.equal(afterAdd.indexedCount, 3);

        removeSingleProjectFileIndex(spyStore, project.id, 'gamma.md');
        rmSync(join(projDir, 'gamma.md'));
        const afterRemove = syncProjectIndex(spyStore, project, { nowMs: 24_000, dataRoot: dataDir });
        assert.equal(afterRemove.indexedCount, 2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
    }
  });

  it('bounds settings.deliver() run scans and wraps inbox stale triage cleanup in a single transaction', () => {
    const dir = makeTempDir('tidehand-p01-deliver-inbox-');
    try {
      const store = openWorkspace(dir);
      try {
        const now = Date.now();
        store.put(STORE_TABLES.bots, { id: 'bot-n', name: 'NotifyBot', updatedAt: now });
        store.transaction(() => {
          for (let i = 0; i < 120; i++) {
            const run = makeBotRun(`run-hist-${i}`, 'bot-n', 'sess-n', 'succeeded', now - 200_000 + i * 100);
            store.put(STORE_TABLES.runs, run);
            store.put(STORE_TABLES.notification_deliveries, {
              id: `run:${run.id}`,
              kind: 'completion',
              status: 'skipped',
            });
          }
        });
        assert.equal(queryRecentUndeliveredTerminalRuns(store, 50).length, 0);

        const shown: string[] = [];
        let listCalls = 0;
        const origList = store.list.bind(store);
        const trackedStore = {
          ...store,
          list: <T extends Item>(scope: string) => {
            listCalls += 1;
            return origList<T>(scope);
          },
        } as unknown as Store;

        const settings = createCoreSettings(
          dir,
          trackedStore,
          () => true,
          () => {},
          {
            notify: {
              isSupported: () => true,
              show(opts) {
                shown.push(opts.title);
                opts.onShow();
                return () => {};
              },
            },
          },
        );
        settings.deliver();
        assert.equal(listCalls, 0, 'settings.deliver() must use indexed queries on SQLite with 0 store.list calls');

        // Insert a new failed run (failure notifications enabled by default) -> delivered once, never re-delivered.
        const freshRun = makeBotRun('run-fresh-1', 'bot-n', 'sess-n', 'failed', now + 1000);
        store.put(STORE_TABLES.runs, freshRun);
        settings.deliver();
        assert.equal(shown.length, 1);
        settings.deliver();
        assert.equal(shown.length, 1);
        assert.equal(listCalls, 0);

        // Verify EXPLAIN QUERY PLAN uses Migration 23 partial indexes for hot-path queries.
        const uiPlan = store
          .db!.prepare(
            `EXPLAIN QUERY PLAN
             SELECT body FROM records
             WHERE scope = 'messages'
               AND json_type(body, '$.uiBlocks') = 'array'
               AND json_extract(body, '$.createdAt') >= ?
               AND json_array_length(body, '$.uiBlocks') > 0
             ORDER BY json_extract(body, '$.createdAt') DESC
             LIMIT 120`,
          )
          .all(now - 60_000) as Array<{ detail?: string }>;
        assert.ok(
          uiPlan.some((row) => String(row.detail ?? '').includes('idx_records_messages_uiblocks_created')),
          `Expected uiBlocks query to use idx_records_messages_uiblocks_created, got: ${JSON.stringify(uiPlan)}`,
        );

        const attemptsPlan = store
          .db!.prepare(
            `EXPLAIN QUERY PLAN
             SELECT body FROM records
             WHERE scope = 'run_attempts'
               AND json_extract(body, '$.runId') = ?`,
          )
          .all('run-fresh-1') as Array<{ detail?: string }>;
        assert.ok(
          attemptsPlan.some((row) => String(row.detail ?? '').includes('idx_records_run_attempts_run')),
          `Expected run_attempts query to use idx_records_run_attempts_run, got: ${JSON.stringify(attemptsPlan)}`,
        );

        // Inbox stale triage cleanup must execute inside a single transaction.
        store.transaction(() => {
          for (let i = 0; i < 5; i++) {
            store.put(STORE_TABLES.inbox_triage, {
              id: `triage-${i}`,
              principalId: OWNER_PRINCIPAL_ID,
              itemId: `failed_bot_turn:stale-${i}`,
              kind: 'failed_bot_turn',
              fingerprint: 'fp',
              expiresAt: now - 10_000,
              updatedAt: now - 20_000,
            });
          }
        });

        let txCount = 0;
        let removeCount = 0;
        let inTx = false;
        let removedOutsideTx = false;
        const txTrackedStore: Store = {
          ...store,
          transaction: <T>(fn: () => T) => {
            txCount += 1;
            inTx = true;
            try {
              return store.transaction(fn);
            } finally {
              inTx = false;
            }
          },
          remove: (scope: string, id: string) => {
            removeCount += 1;
            if (!inTx) removedOutsideTx = true;
            store.remove(scope, id);
          },
        };
        const inbox = createUnifiedInbox({ store: txTrackedStore, now: () => now });
        inbox.collectSnapshot({ principalId: OWNER_PRINCIPAL_ID, includeResolved: false });
        assert.equal(removeCount, 5);
        assert.equal(txCount, 1, 'all 5 stale triage deletions must be batched in 1 transaction');
        assert.equal(removedOutsideTx, false, 'stale triage removal must never run outside a transaction');
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-1: Synthetic 2,000+ message SQLite P95 latency benchmark', () => {
  it('achieves P95 < 25ms for enrichBotsList, collectUnreadConversations, and syncProjectIndex TTL hit', (t) => {
    const dir = makeTempDir('tidehand-p01-bench-');
    const projDir = makeTempDir('tidehand-p01-bench-proj-');
    try {
      mkdirSync(projDir, { recursive: true });
      for (let i = 0; i < 30; i++) {
        writeFileSync(join(projDir, `doc-${i}.md`), `# Document ${i}\nBody content for benchmark ${i}.\n`, 'utf8');
      }

      const store = openWorkspace(dir);
      try {
        const now = Date.now();
        const bots: Array<{ id: string; updatedAt: number }> = [];
        const botNames = new Map<string, string>();
        const activeBotIds = new Set<string>();

        store.transaction(() => {
          for (let b = 0; b < 10; b++) {
            const botId = `bot-bench-${b}`;
            bots.push({ id: botId, updatedAt: now - 10_000 });
            botNames.set(botId, `Bench Bot ${b}`);
            activeBotIds.add(botId);
            store.put(STORE_TABLES.bots, { id: botId, name: `Bench Bot ${b}`, updatedAt: now - 10_000 });

            for (let s = 0; s < 2; s++) {
              const sessionId = `sess-bench-${b}-${s}`;
              store.put(STORE_TABLES.bot_sessions, {
                id: sessionId,
                botId,
                purpose: 'chat',
                title: `Session ${b}-${s}`,
                lastAssistantMessageAt: s === 0 ? now - 100 : now - 5_000,
                lastReadAt: s === 0 ? now - 5_000 : now,
                updatedAt: now - 100,
              });

              // 120 messages per session x 20 sessions = 2,400 messages.
              for (let m = 1; m <= 120; m++) {
                store.put(STORE_TABLES.messages, {
                  id: `msg-${b}-${s}-${m}`,
                  botId,
                  sessionId,
                  seq: m,
                  role: m % 2 === 0 ? 'assistant' : 'user',
                  text: `Synthetic benchmark message #${m} for ${botId}/${sessionId} with markdown **highlight**`,
                  createdAt: now - 200_000 + m * 100,
                });
              }
            }
          }
        });
        // Drain synthetic seed writes from the async FTS5 worker queue before measuring steady-state read P95.
        store.flushFtsPending?.();

        const project = makeProjectRecord('prj-bench', 'Bench Project', projDir, now);
        syncProjectIndex(store, project, { force: true, nowMs: now, dataRoot: dir });

        const measureP95 = (fn: () => void, runs = 25): number => {
          // Warm up once
          fn();
          const samples: number[] = [];
          for (let i = 0; i < runs; i++) {
            const t0 = performance.now();
            fn();
            samples.push(performance.now() - t0);
          }
          samples.sort((a, b) => a - b);
          return samples[Math.floor(samples.length * 0.95)] ?? samples[samples.length - 1]!;
        };

        const enrichP95 = measureP95(() => {
          const out = enrichBotsList(store, bots, OWNER_PRINCIPAL_ID);
          assert.equal(out.length, 10);
          assert.equal(out[0]?.unreadCount, 1);
          assert.ok(out[0]?.lastMessagePreview?.includes('#120'));
        });

        const unreadP95 = measureP95(() => {
          const out = collectUnreadConversations({
            store,
            principalId: OWNER_PRINCIPAL_ID,
            nowMs: now,
            adapters: {},
            botNames,
            flowNames: new Map(),
            groupNames: new Map(),
            activeBotIds,
            activeFlowIds: new Set(),
            activeGroupIds: new Set(),
            browserHandoffProfiles: new Set(),
          });
          assert.equal(out.length, 10);
          assert.ok(out[0]?.preview.includes('#120'));
        });

        const projectTtlP95 = measureP95(() => {
          const res = syncProjectIndex(store, project, { nowMs: now + 1_000, dataRoot: dir });
          assert.equal(res.indexedCount, 30);
          assert.equal(res.updatedCount, 0);
        });

        t.diagnostic(
          `P0-1 2,400-msg benchmark P95: enrichBotsList=${enrichP95.toFixed(2)}ms, collectUnreadConversations=${unreadP95.toFixed(2)}ms, syncProjectIndexTTL=${projectTtlP95.toFixed(2)}ms`,
        );
        assert.ok(enrichP95 < 25, `enrichBotsList P95 (${enrichP95.toFixed(2)}ms) must be < 25ms`);
        assert.ok(unreadP95 < 25, `collectUnreadConversations P95 (${unreadP95.toFixed(2)}ms) must be < 25ms`);
        assert.ok(projectTtlP95 < 25, `syncProjectIndex TTL hit P95 (${projectTtlP95.toFixed(2)}ms) must be < 25ms`);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
    }
  });
});
