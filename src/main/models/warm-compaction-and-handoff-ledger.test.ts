import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Models, PreparedRun, Run } from '../../shared/host';
import { createSystemSegments, promptBlock } from '../context/segments';
import { createHostCompactionSummarizer } from '../core/host/compaction-summarizer';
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
  assert.equal(seenCalls.length, 3);
  assert.equal(seenCalls[2]!.metadata?.warmCacheReuse, undefined);
});

test('S2.4c: buildHandoffWorkingStateLedger summarizes modified files and recent tools while redacting inline secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-s2-handoff-ledger-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    store.put('turn_changes', {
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
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
