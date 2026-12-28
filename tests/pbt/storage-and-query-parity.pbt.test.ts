import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Item, Run } from '../../src/shared/host';
import { STORE_TABLES } from '../../src/shared/store-tables';
import {
  countActiveRunsForBot,
  countMessagesForBot,
  findArtifactByRunAndName,
  findWaitingApprovalRunForFlow,
  hasActiveRunForBot,
  hasActiveRunForSession,
  hasAnyRunForFlow,
  queryActiveChildRuns,
  queryArtifactsByRunId,
  queryAttachmentsByGroupChat,
  queryAttachmentsByRunId,
  queryAttachmentsForBot,
  queryMemoriesForBot,
  queryMessagesBySessionIds,
  queryRecentFailedRunsSince,
  queryUnscopedAttachmentsBySha256,
} from '../../src/main/storage/domain-indexed-queries';
import {
  buildFts5MatchExpr,
  MAX_FTS_QUERY_CHARS,
  MAX_FTS_QUERY_TERMS,
  parseFtsQuery,
} from '../../src/main/storage/fts-query';
import {
  queryActiveRuns,
  queryActiveRunsByTrigger,
  queryAllSessionMessages,
  queryLatestRunForExecutor,
} from '../../src/main/storage/indexed-queries';
import { buildSectionDiscovery } from '../../src/main/domains/settings-tools/discovery';
import { classifyPendingMigrations } from '../../src/main/storage/migration-backup-policy';
import { openWorkspace } from '../../src/main/storage/sqlite';
import { arb, assertProperty } from './pbt-engine';

const TERMINAL_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);

describe('PBT: SQLite Storage, Indexed Query Equivalence, FTS & Migration Policy (PROP_STORAGE_SQLITE_BACKUP + PROP_FLOWS_MCP_SKILLS)', () => {
  it('PROP-STORE-01: Differential Oracle — every Migration 26 indexed query matches full-table store.list() over randomized SQLite datasets', () => {
    const botIds = ['bot-a', 'bot-b', 'bot-c'] as const;
    const flowIds = ['flow-1', 'flow-2'] as const;
    const sessionIds = ['sess-1', 'sess-2', 'sess-3'] as const;
    const statuses = ['queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled'] as const;

    assertProperty(
      'indexed SQLite queries are 100% semantically equivalent to store.list() oracle',
      arb.record({
        msgs: arb.array(
          arb.record({
            botId: arb.constantFrom(...botIds),
            sessionId: arb.constantFrom(...sessionIds),
            seq: arb.integer(1, 50),
          }),
          { minLength: 0, maxLength: 20 },
        ),
        runs: arb.array(
          arb.record({
            isFlow: arb.boolean(),
            botId: arb.constantFrom(...botIds),
            flowId: arb.constantFrom(...flowIds),
            sessionId: arb.constantFrom(...sessionIds),
            status: arb.constantFrom(...statuses),
            createdAt: arb.integer(1000, 9999),
            hasParent: arb.boolean(),
          }),
          { minLength: 0, maxLength: 18 },
        ),
        mems: arb.array(
          arb.record({ botId: arb.constantFrom(...botIds), text: arb.string({ minLength: 1, maxLength: 12 }) }),
          { minLength: 0, maxLength: 12 },
        ),
        arts: arb.array(
          arb.record({ runIdx: arb.integer(0, 5), name: arb.constantFrom('result.txt', 'notes.md', 'out.csv') }),
          { minLength: 0, maxLength: 12 },
        ),
        atts: arb.array(
          arb.record({
            runIdx: arb.integer(0, 5),
            sha: arb.constantFrom('sha-1', 'sha-2', 'sha-3'),
            scoped: arb.boolean(),
          }),
          { minLength: 0, maxLength: 12 },
        ),
      }),
      ({ msgs, runs, mems, arts, atts }) => {
        const dir = mkdtempSync(join(tmpdir(), 'pbt-store-oracle-'));
        const store = openWorkspace(dir);
        try {
          store.transaction(() => {
            msgs.forEach((m, i) => {
              store.put(STORE_TABLES.messages, {
                id: `m-${i}`,
                botId: m.botId,
                sessionId: m.sessionId,
                seq: m.seq,
                role: 'assistant',
                text: `msg-${i}`,
                createdAt: 1000 + i,
              });
            });
            runs.forEach((r, i) => {
              const run: Run = {
                id: `run-${i}`,
                status: r.status,
                lastSeq: 1,
                createdAt: r.createdAt,
                text: '',
                request: {
                  requestId: `req-${i}`,
                  trigger: r.isFlow ? 'flow_run' : 'bot_message',
                  executor: r.isFlow ? { kind: 'flow', id: r.flowId } : { kind: 'bot', id: r.botId },
                  target: r.isFlow ? {} : { botId: r.botId, sessionId: r.sessionId },
                  ...(r.hasParent ? { parentRunId: 'run-0' } : {}),
                  input: {},
                },
              };
              store.put(STORE_TABLES.runs, run);
            });
            mems.forEach((m, i) => {
              store.put(STORE_TABLES.memories, { id: `mem-${i}`, botId: m.botId, text: m.text, status: 'active' });
            });
            arts.forEach((a, i) => {
              store.put(STORE_TABLES.artifacts, { id: `art-${i}`, runId: `run-${a.runIdx}`, name: a.name });
            });
            atts.forEach((a, i) => {
              store.put(STORE_TABLES.attachments, {
                id: `att-${i}`,
                runId: `run-${a.runIdx}`,
                sha256: a.sha,
                ...(a.scoped ? { sessionId: 'sess-1' } : {}),
              });
            });
          });

          const allRuns = store.list<Run>(STORE_TABLES.runs);
          const allMsgs = store.list<Item & { botId: string; sessionId: string; seq: number }>(STORE_TABLES.messages);
          const allMems = store.list<Item & { botId: string }>(STORE_TABLES.memories);
          const allArts = store.list<Item & { runId: string; name: string }>(STORE_TABLES.artifacts);
          const allAtts = store.list<Item & { runId?: string; sha256?: string; sessionId?: string }>(
            STORE_TABLES.attachments,
          );

          for (const b of botIds) {
            assert.equal(
              hasActiveRunForBot(store, b),
              allRuns.some(
                (r) =>
                  r.request.executor.kind === 'bot' && r.request.executor.id === b && !TERMINAL_STATUSES.has(r.status),
              ),
            );
            assert.equal(
              countActiveRunsForBot(store, b),
              allRuns.filter(
                (r) =>
                  r.request.executor.kind === 'bot' && r.request.executor.id === b && !TERMINAL_STATUSES.has(r.status),
              ).length,
            );
            assert.equal(countMessagesForBot(store, b), allMsgs.filter((m) => m.botId === b).length);
            assert.deepEqual(
              queryMemoriesForBot(store, b)
                .map((x) => x.id)
                .sort(),
              allMems
                .filter((x) => x.botId === b)
                .map((x) => x.id)
                .sort(),
            );
          }
          for (const s of sessionIds) {
            assert.equal(
              hasActiveRunForSession(store, s, 'bot'),
              allRuns.some(
                (r) =>
                  r.request.executor.kind === 'bot' &&
                  r.request.target.sessionId === s &&
                  !TERMINAL_STATUSES.has(r.status),
              ),
            );
            assert.deepEqual(
              queryAllSessionMessages<Item & { botId: string; sessionId: string; seq: number }>(store, 'bot-a', s).map(
                (m) => m.id,
              ),
              allMsgs
                .filter((m) => m.botId === 'bot-a' && m.sessionId === s)
                .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
                .map((m) => m.id),
            );
          }
          assert.deepEqual(
            queryMessagesBySessionIds(store, ['sess-1', 'sess-2'])
              .map((m) => m.id)
              .sort(),
            allMsgs
              .filter((m) => m.sessionId === 'sess-1' || m.sessionId === 'sess-2')
              .map((m) => m.id)
              .sort(),
          );
          for (const f of flowIds) {
            assert.equal(
              hasAnyRunForFlow(store, f),
              allRuns.some((r) => r.request.executor.kind === 'flow' && r.request.executor.id === f),
            );
            const expectedLatest = allRuns
              .filter((r) => r.request.executor.kind === 'flow' && r.request.executor.id === f)
              .sort((a, b) => b.createdAt - a.createdAt || (b.id > a.id ? 1 : -1))[0];
            assert.equal(queryLatestRunForExecutor(store, 'flow', f)?.id, expectedLatest?.id);
          }
          assert.deepEqual(
            queryActiveRuns(store)
              .map((r) => r.id)
              .sort(),
            allRuns
              .filter((r) => !TERMINAL_STATUSES.has(r.status))
              .map((r) => r.id)
              .sort(),
          );
          assert.deepEqual(
            queryActiveChildRuns(store, 'run-0')
              .map((r) => r.id)
              .sort(),
            allRuns
              .filter((r) => r.request.parentRunId === 'run-0' && !TERMINAL_STATUSES.has(r.status))
              .map((r) => r.id)
              .sort(),
          );
          assert.deepEqual(
            queryArtifactsByRunId(store, 'run-0')
              .map((a) => a.id)
              .sort(),
            allArts
              .filter((a) => a.runId === 'run-0')
              .map((a) => a.id)
              .sort(),
          );
          assert.equal(
            Boolean(findArtifactByRunAndName(store, 'run-0', 'result.txt')),
            allArts.some((a) => a.runId === 'run-0' && a.name === 'result.txt'),
          );
          assert.deepEqual(
            queryAttachmentsByRunId(store, 'run-0')
              .map((a) => a.id)
              .sort(),
            allAtts
              .filter((a) => a.runId === 'run-0')
              .map((a) => a.id)
              .sort(),
          );
          assert.deepEqual(
            queryUnscopedAttachmentsBySha256(store, 'sha-1')
              .map((a) => a.id)
              .sort(),
            allAtts
              .filter((a) => a.sha256 === 'sha-1' && !a.sessionId)
              .map((a) => a.id)
              .sort(),
          );
        } finally {
          store.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
      { runs: 25, seed: 1001 },
    );
  });

  it('PROP-STORE-02: parseFtsQuery & buildFts5MatchExpr enforce term/char caps and balanced quoting', () => {
    assertProperty(
      'FTS query parser bounds and balanced quotes',
      arb.unicodeString({ maxLength: 260 }),
      (raw) => {
        const parsed = parseFtsQuery(raw);
        if (raw.trim().length > MAX_FTS_QUERY_CHARS || raw.trim().length === 0) {
          assert.equal(parsed.allTerms.length, 0);
        }
        assert.ok(parsed.allTerms.length <= MAX_FTS_QUERY_TERMS);
        assert.equal(parsed.trigramTerms.length + parsed.shortTerms.length, parsed.allTerms.length);
        const expr = buildFts5MatchExpr(parsed.trigramTerms);
        const quoteCount = [...expr].filter((ch) => ch === '"').length;
        assert.equal(quoteCount % 2, 0, `Unbalanced quotes in FTS5 MATCH: ${expr}`);
      },
      { runs: 300, seed: 1002 },
    );
  });

  it('PROP-STORE-03: classifyPendingMigrations is strictly fail-closed on any mutating or trigger DDL', () => {
    const destructiveKeywords = [
      'DROP TABLE foo',
      'DELETE FROM records',
      'UPDATE records SET body = "{}"',
      'INSERT INTO records VALUES (1,2,3)',
      'CREATE TRIGGER tr AFTER INSERT ON records BEGIN SELECT 1; END',
      'CREATE VIRTUAL TABLE v USING fts5(x)',
      'CREATE TABLE copy AS SELECT * FROM records',
      'VACUUM',
    ] as const;

    assertProperty(
      'destructive SQL never skips pre-migration backup',
      arb.record({
        badSql: arb.constantFrom(...destructiveKeywords),
        withPrefixAdditive: arb.boolean(),
      }),
      ({ badSql, withPrefixAdditive }) => {
        const list = withPrefixAdditive ? ['CREATE INDEX IF NOT EXISTS idx_safe ON records(id);', badSql] : [badSql];
        const decision = classifyPendingMigrations(list);
        assert.equal(decision.skipBackup, false, `Must require backup for: ${badSql}`);
      },
      { runs: 100, seed: 1003 },
    );
  });

  it('PROP-STORE-04: SQLite nested SAVEPOINT rollback preserves outer writes and isolates afterCommit callbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pbt-tx-'));
    const store = openWorkspace(dir);
    try {
      assertProperty(
        'nested savepoint rollback never leaks aborted writes or aborted afterCommit hooks',
        arb.record({
          outerKey: arb.string({ minLength: 1, maxLength: 10, alphabet: 'abcdef012345' }),
          innerKey: arb.string({ minLength: 1, maxLength: 10, alphabet: 'ghijkl6789' }),
          abortInner: arb.boolean(),
        }),
        ({ outerKey, innerKey, abortInner }) => {
          const fired: string[] = [];
          store.transaction(() => {
            store.put(STORE_TABLES.settings, { id: `o-${outerKey}`, val: 1 });
            store.afterCommit(() => fired.push('outer'));
            try {
              store.transaction(() => {
                store.put(STORE_TABLES.settings, { id: `i-${innerKey}`, val: 2 });
                store.afterCommit(() => fired.push('inner'));
                if (abortInner) throw new Error('boom');
              });
            } catch {
              // Expected nested rollback
            }
          });
          assert.ok(store.get(STORE_TABLES.settings, `o-${outerKey}`));
          if (abortInner) {
            assert.equal(store.get(STORE_TABLES.settings, `i-${innerKey}`), undefined);
            assert.deepEqual(fired, ['outer']);
          } else {
            assert.ok(store.get(STORE_TABLES.settings, `i-${innerKey}`));
            assert.deepEqual(fired, ['outer', 'inner']);
          }
          store.remove(STORE_TABLES.settings, `o-${outerKey}`);
          store.remove(STORE_TABLES.settings, `i-${innerKey}`);
        },
        { runs: 60, seed: 1004 },
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PROP-STORE-05 (CR P1-1..P1-4): EXPLAIN QUERY PLAN uses indexes on all hot paths, deduplicates session IDs, and counts 25h-old runs that failed within 24h', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pbt-cr-p1-'));
    const store = openWorkspace(dir);
    try {
      const db = store.db!;
      const explain = (sql: string, ...params: Array<string | number>) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>)
          .map((r) => String(r.detail ?? ''))
          .join(' | ');

      // P1-1: Verify Migration 26 attachment owner & group single-column indexes hit USING INDEX
      assert.match(
        explain(
          "SELECT body FROM records WHERE scope = 'attachments' AND json_extract(body, '$.groupChatId') = ?",
          'gc-1',
        ),
        /USING INDEX idx_records_attachments_group\b/,
      );
      assert.match(
        explain(
          "SELECT body FROM records WHERE scope = 'attachments' AND json_extract(body, '$.owner.kind') = 'bot' AND json_extract(body, '$.owner.id') = ?",
          'bot-1',
        ),
        /USING INDEX idx_records_attachments_owner\b/,
      );

      // P1-2: Duplicate session IDs never return duplicate rows, and 40 session IDs preserve seq ASC
      store.transaction(() => {
        for (let i = 0; i < 40; i += 1) {
          store.put(STORE_TABLES.messages, {
            id: `m-${i}-2`,
            botId: 'bot-1',
            sessionId: `s-${i}`,
            seq: 2,
            text: 'b',
          });
          store.put(STORE_TABLES.messages, {
            id: `m-${i}-1`,
            botId: 'bot-1',
            sessionId: `s-${i}`,
            seq: 1,
            text: 'a',
          });
        }
        store.put(STORE_TABLES.attachments, { id: 'att-g1', groupChatId: 'gc-1', sessionId: 'gs-1' });
        store.put(STORE_TABLES.attachments, { id: 'att-o1', owner: { kind: 'bot', id: 'bot-1' } });
      });
      assert.equal(queryMessagesBySessionIds(store, ['s-0', 's-0', 's-0']).length, 2);
      const forty = queryMessagesBySessionIds(
        store,
        Array.from({ length: 40 }, (_, i) => `s-${i}`),
      );
      assert.equal(forty.length, 80);
      assert.equal(forty[0]?.id, 'm-0-1');
      assert.equal(forty[1]?.id, 'm-0-2');
      assert.equal(queryAttachmentsByGroupChat(store, 'gc-1').length, 1);
      assert.equal(queryAttachmentsForBot(store, 'bot-1').length, 1);

      // P1-1 & P1-4: Active trigger/flow waiting approval + 25h-old run that failed 1h ago
      const now = Date.now();
      const longFailedRun: Run = {
        id: 'run-long-fail',
        status: 'failed',
        error: 'MODEL_TIMEOUT',
        lastSeq: 1,
        createdAt: now - 25 * 3_600_000,
        endedAt: now - 3_600_000,
        text: '',
        request: {
          requestId: 'req-long',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { botId: 'bot-1', sessionId: 's-0' },
          input: {},
        },
      };
      const waitingFlowRun: Run = {
        id: 'run-flow-wait',
        status: 'waiting_approval',
        lastSeq: 1,
        createdAt: now - 1000,
        text: '',
        request: {
          requestId: 'req-flow',
          trigger: 'proactive',
          executor: { kind: 'flow', id: 'flow-9' },
          target: {},
          input: {},
        },
      };
      store.put(STORE_TABLES.runs, longFailedRun);
      store.put(STORE_TABLES.runs, waitingFlowRun);

      assert.equal(findWaitingApprovalRunForFlow(store, 'flow-9')?.id, 'run-flow-wait');
      assert.equal(queryActiveRunsByTrigger(store, 'proactive', 'flow-9').length, 1);
      assert.equal(
        queryRecentFailedRunsSince(store, now - 86_400_000).some((r) => r.id === 'run-long-fail'),
        true,
      );
      const diag = buildSectionDiscovery(store, waitingFlowRun, 'diagnostics', undefined) as {
        current: { recentFailureCount24h: number };
      };
      assert.equal(diag.current.recentFailureCount24h, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
