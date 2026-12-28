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
  hasActiveRunForBot,
  hasActiveRunForSession,
  hasAnyRunForFlow,
  queryActiveChildRuns,
  queryArtifactsByRunId,
  queryAttachmentsByRunId,
  queryMemoriesForBot,
  queryMessagesBySessionIds,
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
  queryAllSessionMessages,
  queryLatestRunForExecutor,
} from '../../src/main/storage/indexed-queries';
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
});
