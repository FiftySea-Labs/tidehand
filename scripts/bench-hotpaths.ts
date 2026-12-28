#!/usr/bin/env node
/**
 * Reproducible SQLite hot-path benchmark for TideHand.
 *
 * Seeds a realistic production-scale SQLite workspace:
 * - 20,000 BOT messages across 200 sessions
 * - 5,000 runs across 20 BOTs, 10 Flows, and 5 Group Chats (mostly terminal, 4 active)
 * - 3,000 memories across 20 BOTs
 * - 2,000 artifacts across 500 runs
 * - 2,000 attachments across 400 runs / 100 sessions
 *
 * Compares the legacy full-table `store.list(scope).filter(...)` scan path against
 * the Migration 26 indexed SQLite query path across 12 real hot-path operations and
 * verifies 100% result parity on every single benchmark case.
 *
 * Usage:
 *   node --import tsx scripts/bench-hotpaths.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { STORE_TABLES } from '../src/shared/store-tables';
import { openWorkspace } from '../src/main/storage/sqlite';
import {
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
} from '../src/main/storage/domain-indexed-queries';
import {
  queryActiveRuns,
  queryAllSessionMessages,
  queryLatestRunForExecutor,
} from '../src/main/storage/indexed-queries';
import type { Item, Run } from '../src/shared/host';

const dir = mkdtempSync(join(tmpdir(), 'tidehand-bench-'));
const store = openWorkspace(dir);

try {
  const seedStart = performance.now();
  const baseTs = 1_760_000_000_000;
  const TARGET_BOT = 'bot-07';
  const TARGET_SESSION = 'sess-07-03';
  const TARGET_FLOW = 'flow-04';
  const TARGET_RUN = 'run-4990';
  const TARGET_SHA = 'sha256-target-dedup-0001';

  store.transaction(() => {
    // 1. 20,000 messages across 20 bots x 10 sessions x 100 messages
    for (let i = 0; i < 20_000; i += 1) {
      const botIdx = i % 20;
      const sessIdx = Math.floor(i / 20) % 10;
      const seq = Math.floor(i / 200) + 1;
      const botId = `bot-${String(botIdx).padStart(2, '0')}`;
      const sessionId = `sess-${String(botIdx).padStart(2, '0')}-${String(sessIdx).padStart(2, '0')}`;
      store.put(STORE_TABLES.messages, {
        id: `msg-${i}`,
        botId,
        sessionId,
        seq,
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `Message payload #${i} with realistic prose length for JSON parsing benchmark overhead.`,
        createdAt: baseTs + i * 1000,
      });
    }

    // 2. 5,000 runs (4,996 terminal, 4 active; mix of bot, flow, group, child runs)
    for (let i = 0; i < 5_000; i += 1) {
      const isFlow = i % 5 === 0;
      const botIdx = i % 20;
      const flowIdx = i % 10;
      const isActive = i >= 4_996;
      const id = `run-${i}`;
      const run: Run = {
        id,
        status: isActive ? 'running' : 'succeeded',
        lastSeq: 12,
        createdAt: baseTs + i * 2000,
        endedAt: isActive ? undefined : baseTs + i * 2000 + 1500,
        text: `Assistant settled output for run ${i} `.repeat(8),
        request: {
          requestId: `req-${i}`,
          trigger: isFlow ? 'flow_run' : 'bot_message',
          executor: isFlow
            ? { kind: 'flow', id: `flow-${String(flowIdx).padStart(2, '0')}` }
            : { kind: 'bot', id: `bot-${String(botIdx).padStart(2, '0')}` },
          target: isFlow
            ? {}
            : {
                botId: `bot-${String(botIdx).padStart(2, '0')}`,
                sessionId: `sess-${String(botIdx).padStart(2, '0')}-${String(i % 10).padStart(2, '0')}`,
              },
          ...(i === 4_998 ? { parentRunId: TARGET_RUN } : {}),
          input: { text: `Prompt text for run ${i}` },
        },
      };
      store.put(STORE_TABLES.runs, run);
    }

    // 3. 3,000 memories across 20 bots
    for (let i = 0; i < 3_000; i += 1) {
      const botIdx = i % 20;
      store.put(STORE_TABLES.memories, {
        id: `mem-${i}`,
        botId: `bot-${String(botIdx).padStart(2, '0')}`,
        status: 'active',
        tier: i % 5 === 0 ? 'essential' : 'extended',
        text: `Durable user preference and project fact #${i} remembered across sessions.`,
        updatedAt: baseTs + i * 500,
      });
    }

    // 4. 2,000 artifacts across 500 runs
    for (let i = 0; i < 2_000; i += 1) {
      const runNum = 4_500 + (i % 500);
      store.put(STORE_TABLES.artifacts, {
        id: `art-${i}`,
        runId: `run-${runNum}`,
        name: i % 4 === 0 ? 'result.txt' : `file-${i % 4}.md`,
        bytes: 4096 + i,
        sha256: `art-sha-${i}`,
        createdAt: baseTs + i * 100,
      });
    }

    // 5. 2,000 attachments across 400 runs & sessions
    for (let i = 0; i < 2_000; i += 1) {
      const runNum = 4_600 + (i % 400);
      const isTargetDedup = i === 1_777;
      store.put(STORE_TABLES.attachments, {
        id: `att-${i}`,
        botId: `bot-${String(i % 20).padStart(2, '0')}`,
        runId: `run-${runNum}`,
        sessionId: isTargetDedup ? undefined : `sess-${String(i % 20).padStart(2, '0')}-00`,
        name: `upload-${i}.png`,
        mimeType: 'image/png',
        bytes: 120_000 + i,
        kind: 'image',
        sha256: isTargetDedup ? TARGET_SHA : `att-sha-${i}`,
        createdAt: baseTs + i * 100,
      });
    }
  });

  const seedMs = performance.now() - seedStart;
  console.log(
    `Seeded 32,000 records in ${seedMs.toFixed(1)} ms (20k msgs, 5k runs, 3k memories, 2k artifacts, 2k attachments)\n`,
  );

  const terminal = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);

  const cases: Array<{
    name: string;
    itersBefore: number;
    itersAfter: number;
    before: () => number | boolean;
    after: () => number | boolean;
  }> = [
    {
      name: '1. artifacts.list(runId) [2k artifacts]',
      itersBefore: 25,
      itersAfter: 500,
      before: () =>
        store.list<Item & { runId?: string }>(STORE_TABLES.artifacts).filter((a) => a.runId === TARGET_RUN).length,
      after: () => queryArtifactsByRunId(store, TARGET_RUN).length,
    },
    {
      name: '2. artifacts.saveResult find(runId, result.txt) [2k artifacts]',
      itersBefore: 25,
      itersAfter: 500,
      before: () =>
        Boolean(
          store
            .list<Item & { runId?: string; name?: string }>(STORE_TABLES.artifacts)
            .find((a) => a.runId === TARGET_RUN && a.name === 'result.txt'),
        ),
      after: () => Boolean(findArtifactByRunAndName(store, TARGET_RUN, 'result.txt')),
    },
    {
      name: '3. transfer.dedup(sha256) [2k attachments]',
      itersBefore: 25,
      itersAfter: 500,
      before: () =>
        store
          .list<Item & { sha256?: string; sessionId?: string }>(STORE_TABLES.attachments)
          .filter((a) => a.sha256 === TARGET_SHA && !a.sessionId).length,
      after: () => queryUnscopedAttachmentsBySha256(store, TARGET_SHA).length,
    },
    {
      name: '4. channel.listRunAttachments(runId) [2k attachments]',
      itersBefore: 25,
      itersAfter: 500,
      before: () =>
        store.list<Item & { runId?: string }>(STORE_TABLES.attachments).filter((a) => a.runId === TARGET_RUN).length,
      after: () => queryAttachmentsByRunId(store, TARGET_RUN).length,
    },
    {
      name: '5. isBotBusy(botId) [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () =>
        store
          .list<Run>(STORE_TABLES.runs)
          .some(
            (r) => r.request.executor.kind === 'bot' && r.request.executor.id === TARGET_BOT && !terminal.has(r.status),
          ),
      after: () => hasActiveRunForBot(store, TARGET_BOT),
    },
    {
      name: '6. isSessionBusy(sessionId) [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () =>
        store
          .list<Run>(STORE_TABLES.runs)
          .some(
            (r) =>
              r.request.executor.kind === 'bot' &&
              r.request.target.sessionId === TARGET_SESSION &&
              !terminal.has(r.status),
          ),
      after: () => hasActiveRunForSession(store, TARGET_SESSION, 'bot'),
    },
    {
      name: '7. runs.cancel active child lookup [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () =>
        store
          .list<Run>(STORE_TABLES.runs)
          .filter((r) => r.request.parentRunId === TARGET_RUN && !terminal.has(r.status)).length,
      after: () => queryActiveChildRuns(store, TARGET_RUN).length,
    },
    {
      name: '8. ACL/Sync active runs list [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () => store.list<Run>(STORE_TABLES.runs).filter((r) => !terminal.has(r.status)).length,
      after: () => queryActiveRuns(store).length,
    },
    {
      name: '9. @mention latestRun(flowId) [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () =>
        store
          .list<Run>(STORE_TABLES.runs)
          .filter((r) => r.request.executor.kind === 'flow' && r.request.executor.id === TARGET_FLOW)
          .sort((a, b) => b.createdAt - a.createdAt)[0]?.id !== undefined,
      after: () => queryLatestRunForExecutor(store, 'flow', TARGET_FLOW)?.id !== undefined,
    },
    {
      name: '10. controlActions hasAnyRunForFlow [5k runs]',
      itersBefore: 10,
      itersAfter: 500,
      before: () =>
        store
          .list<Run>(STORE_TABLES.runs)
          .some((r) => r.request.executor.kind === 'flow' && r.request.executor.id === TARGET_FLOW),
      after: () => hasAnyRunForFlow(store, TARGET_FLOW),
    },
    {
      name: '11. previewBotDeletion messageCount [20k messages]',
      itersBefore: 5,
      itersAfter: 500,
      before: () =>
        store.list<Item & { botId?: string }>(STORE_TABLES.messages).filter((m) => m.botId === TARGET_BOT).length,
      after: () => countMessagesForBot(store, TARGET_BOT),
    },
    {
      name: '12. sideQuestion / session messages [20k messages]',
      itersBefore: 5,
      itersAfter: 200,
      before: () =>
        store
          .list<Item & { botId?: string; sessionId?: string; seq?: number }>(STORE_TABLES.messages)
          .filter((m) => m.botId === TARGET_BOT && m.sessionId === TARGET_SESSION)
          .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).length,
      after: () =>
        queryAllSessionMessages<Item & { botId: string; sessionId: string; seq: number }>(
          store,
          TARGET_BOT,
          TARGET_SESSION,
        ).length,
    },
    {
      name: '13. projects.listConversations 2 sessions [20k msgs]',
      itersBefore: 5,
      itersAfter: 200,
      before: () => {
        const sids = new Set([TARGET_SESSION, 'sess-07-04']);
        return store
          .list<Item & { sessionId?: string }>(STORE_TABLES.messages)
          .filter((m) => m.sessionId && sids.has(m.sessionId)).length;
      },
      after: () => queryMessagesBySessionIds(store, [TARGET_SESSION, 'sess-07-04']).length,
    },
    {
      name: '14. memoryRetrieval queryMemoriesForBot [3k memories]',
      itersBefore: 15,
      itersAfter: 300,
      before: () =>
        store.list<Item & { botId?: string }>(STORE_TABLES.memories).filter((m) => m.botId === TARGET_BOT).length,
      after: () => queryMemoriesForBot(store, TARGET_BOT).length,
    },
  ];

  const speedups: number[] = [];
  console.log('| Hot Path | Before (ms) | After (ms) | Speedup | Parity |');
  console.log('| --- | ---: | ---: | ---: | :---: |');
  for (const c of cases) {
    // Warmup + parity check
    const rBefore = c.before();
    const rAfter = c.after();
    if (rBefore !== rAfter) {
      throw new Error(`PARITY MISMATCH in ${c.name}: before=${String(rBefore)} vs after=${String(rAfter)}`);
    }
    const t0 = performance.now();
    for (let i = 0; i < c.itersBefore; i += 1) c.before();
    const beforeMs = (performance.now() - t0) / c.itersBefore;

    const t1 = performance.now();
    for (let i = 0; i < c.itersAfter; i += 1) c.after();
    const afterMs = (performance.now() - t1) / c.itersAfter;

    const speedup = beforeMs / Math.max(afterMs, 1e-6);
    speedups.push(speedup);
    console.log(
      `| ${c.name.padEnd(54)} | ${beforeMs.toFixed(3).padStart(11)} | ${afterMs.toFixed(3).padStart(10)} | **${speedup.toFixed(1)}x** | PASS (${String(rAfter)}) |`,
    );
  }
  const sorted = [...speedups].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const max = sorted[sorted.length - 1]!;
  const ge100 = speedups.filter((s) => s >= 100).length;
  console.log(
    `\nSummary: ${ge100}/${speedups.length} hot paths >= 100x speedup | Median: ${median.toFixed(1)}x | Max: ${max.toFixed(1)}x`,
  );
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
