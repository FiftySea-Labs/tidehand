import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  Data,
  Item,
  Models,
  PromptMessage,
  RewindCommitResult,
  RewindPreview,
  SteerDeliveryResult,
  TurnChangeActionResult,
  TurnChangeSetDetail,
  TurnChangeSetSummary,
} from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
}) {
  const root = createTempDir('tidehand-batch-a-host-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
    steer: options.steer,
    steerCapability: options.steerCapability,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('starterPrompts normalize/cap at 4 and F17 tiered memories + read-only retrieval enforce delete-source invalidation', async () => {
  const seenPrompts: PromptMessage[][] = [];
  const toolOutcomes: Array<{ name: string; result: unknown }> = [];

  const { runtime, cleanup, invoke } = setupHarness({
    async execute(execution) {
      seenPrompts.push(execution.prepared.messages);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const last = execution.prepared.messages.at(-1)?.content ?? '';
      if (last.includes('CHECK_TOOLS')) {
        const memRes = await execution.callTool(attemptId, 'c1', 'memory_search', { query: 'PostgreSQL' });
        const listRes = await execution.callTool(attemptId, 'c2', 'memory_list', { limit: 10 });
        const histRes = await execution.callTool(attemptId, 'c3', 'session_history_search', { query: '量子架构' });
        toolOutcomes.push({ name: 'memory_search', result: memRes });
        toolOutcomes.push({ name: 'memory_list', result: listRes });
        toolOutcomes.push({ name: 'session_history_search', result: histRes });
      }
      execution.delta('done');
      return { text: 'done' };
    },
  });

  try {
    // 1. Starter prompts normalize & cap at 4
    const botA = await invoke<{ id: string; starterPrompts?: string[] }>('bots.save', {
      name: 'Architect',
      role: 'Design resilient systems.',
      starterPrompts: ['  Review API  ', 'Review API', 'Draft ADR', 'Check perf', 'Audit SQL', 'Fifth dropped'],
    });
    assert.deepEqual(botA.starterPrompts, ['Review API', 'Draft ADR', 'Check perf', 'Audit SQL']);

    const botB = await invoke<{ id: string }>('bots.save', {
      name: 'OtherBot',
      role: 'Isolated bot.',
    });
    await invoke('memory.save', { botId: botB.id, text: 'PostgreSQL secret belonging to Bot B', tier: 'essential' });

    // 2. Seed an earlier session on Bot A with Chinese text + a token to verify redaction
    const s1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: botA.id,
      requestId: 'req-s1',
      text: '我们讨论了量子架构方案，临时测试令牌 sk-1234567890abcdef123456 绝不能泄露。',
    });
    await runtime.runs.wait(s1.runId);

    // 3. Save one essential memory and one searchable memory linked to s1.messageId
    await invoke('memory.save', {
      botId: botA.id,
      text: 'Always reply concisely in Chinese.',
      tier: 'essential',
    });
    const searchableMem = await invoke<{ id: string; version: number; tier: string }>('memory.save', {
      botId: botA.id,
      text: 'Production database uses PostgreSQL 17 with logical replication.',
      tier: 'searchable',
      sourceRefs: [s1.messageId],
    });
    assert.equal(searchableMem.tier, 'searchable');

    const budget = await invoke<{ essentialCount: number; searchableCount: number; essentialLimit: number }>(
      'memory.budget',
      {
        botId: botA.id,
      },
    );
    assert.equal(budget.essentialCount, 1);
    assert.equal(budget.searchableCount, 1);
    assert.equal(budget.essentialLimit, 8192);

    // 4. Verify system prompt only injects essential memory, while tools retrieve searchable memory & history
    const s2 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: botA.id,
      requestId: 'req-s2',
      text: 'CHECK_TOOLS',
    });
    await runtime.runs.wait(s2.runId);

    const systemContent = seenPrompts.at(-1)?.[0]?.content ?? '';
    assert.ok(systemContent.includes('Always reply concisely in Chinese.'));
    assert.ok(!systemContent.includes('PostgreSQL 17'), 'searchable memory must not be permanently injected');

    const memSearchRes = toolOutcomes.find((t) => t.name === 'memory_search')?.result as {
      memories: Array<{ text: string }>;
    };
    assert.equal(memSearchRes.memories.length, 1);
    assert.ok(memSearchRes.memories[0]!.text.includes('PostgreSQL 17'));
    assert.ok(!memSearchRes.memories.some((m) => m.text.includes('Bot B')), 'cross-BOT isolation must hold');

    const histSearchRes = toolOutcomes.find((t) => t.name === 'session_history_search')?.result as {
      matches: Array<{ excerpt: string }>;
    };
    assert.equal(histSearchRes.matches.length, 1);
    assert.ok(histSearchRes.matches[0]!.excerpt.includes('量子架构'));
    assert.ok(
      !histSearchRes.matches[0]!.excerpt.includes('sk-1234567890abcdef123456'),
      'secret tokens must be redacted',
    );

    // 5. F17 delete-source invalidation: deleting source message removes derived memory & FTS5 hit immediately
    await invoke('conversations.deleteMessage', {
      botId: botA.id,
      sessionId: s1.sessionId,
      messageId: s1.messageId,
    });

    toolOutcomes.length = 0;
    const s3 = await invoke<{ runId: string }>('conversations.send', {
      botId: botA.id,
      sessionId: s2.sessionId,
      requestId: 'req-s3',
      text: 'CHECK_TOOLS',
    });
    await runtime.runs.wait(s3.runId);

    const afterMemSearch = toolOutcomes.find((t) => t.name === 'memory_search')?.result as { memories: unknown[] };
    const afterHistSearch = toolOutcomes.find((t) => t.name === 'session_history_search')?.result as {
      matches: unknown[];
    };
    assert.equal(afterMemSearch.memories.length, 0, 'deleted-source memory must vanish from FTS5 retrieval');
    assert.equal(afterHistSearch.matches.length, 0, 'deleted message must vanish from history retrieval');
  } finally {
    await cleanup();
  }
});

test('in-flight Steer (native + graceful fallback), queue drag reorder, and edit lock prevent race consumption', async () => {
  const executedOrder: string[] = [];
  const preparedByPrompt = new Map<string, string[]>();
  const steeredPayloads: Array<{ runId: string; text: string }> = [];
  let allowSteer = true;
  let releaseFirstRun!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstReleasePromise = new Promise<void>((resolve) => {
    releaseFirstRun = resolve;
  });

  const { runtime, cleanup, invoke } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      executedOrder.push(prompt);
      preparedByPrompt.set(
        prompt,
        execution.prepared.messages.filter((m) => m.role !== 'system').map((m) => `${m.role}:${m.content}`),
      );
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'TURN_1') {
        firstStarted();
        await firstReleasePromise;
      }
      execution.delta(`ACK:${prompt}`);
      return { text: `ACK:${prompt}` };
    },
    async steer(runId, message) {
      if (!allowSteer) return 'unsupported';
      steeredPayloads.push({ runId, text: message.content });
      return 'steered';
    },
    steerCapability: () => (allowSteer ? 'native' : 'queue-only'),
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'Runner', role: 'Handle queued turns.' });
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'q-1',
      text: 'TURN_1',
    });
    await firstStartedPromise;

    // 1. Native in-flight steer succeeds without creating a duplicate Run
    const steerOk = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: r1.sessionId,
      text: 'Mid-turn correction',
    });
    assert.equal(steerOk.delivery, 'steered');
    assert.equal(steerOk.runId, r1.runId);
    assert.equal(steeredPayloads.length, 1);
    assert.equal(steeredPayloads[0]!.text, 'Mid-turn correction');

    // 2. Queue 3 follow-up messages and reorder them (q4 -> q2 -> q3)
    const r2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'q-2',
      text: 'TURN_2',
    });
    const r3 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'q-3',
      text: 'TURN_3',
    });
    const r4 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'q-4',
      text: 'TURN_4',
    });

    await invoke('runs.reorderQueued', {
      botId: bot.id,
      sessionId: r1.sessionId,
      runIds: [r4.runId, r2.runId, r3.runId],
    });

    // 3. Fallback when engine disables steer: queues at priority head without losing message
    allowSteer = false;
    const steerFallback = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: r1.sessionId,
      text: 'PRIORITY_FALLBACK',
    });
    assert.equal(steerFallback.delivery, 'queued');
    if (steerFallback.delivery === 'queued') assert.equal(steerFallback.reason, 'STEER_UNSUPPORTED');

    // 4. Lock the priority head run while editing, release TURN_1, verify locked run is NOT prematurely consumed
    await invoke('runs.lockQueuedEdit', { runId: steerFallback.runId, locked: true });
    releaseFirstRun();
    await runtime.runs.wait(r1.runId);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(executedOrder, ['TURN_1'], 'edit-locked head must hold FIFO queue');

    // Update & unlock head, then all queued runs drain in exact priority + reordered sequence
    await invoke('runs.updateQueued', { runId: steerFallback.runId, text: 'PRIORITY_EDITED' });
    await Promise.all([
      runtime.runs.wait(steerFallback.runId),
      runtime.runs.wait(r4.runId),
      runtime.runs.wait(r2.runId),
      runtime.runs.wait(r3.runId),
    ]);
    assert.deepEqual(executedOrder, ['TURN_1', 'PRIORITY_EDITED', 'TURN_4', 'TURN_2', 'TURN_3']);
    // 5. Next-turn history must retain the settled `steered: true` user message from TURN_1.
    const nextTurnHistory = preparedByPrompt.get('PRIORITY_EDITED') ?? [];
    assert.ok(
      nextTurnHistory.some((entry) => entry.startsWith('user:') && entry.includes('Mid-turn correction')),
      `Subsequent turn history must retain steered user messages (got: ${JSON.stringify(nextTurnHistory)})`,
    );
  } finally {
    await cleanup();
  }
});

test('queued follow-up turn sees steered user messages whose seq was written after the queued turn', async () => {
  const preparedByPrompt = new Map<string, string[]>();
  let releaseFirstRun!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstReleasePromise = new Promise<void>((resolve) => {
    releaseFirstRun = resolve;
  });

  const { store, runtime, cleanup, invoke } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      preparedByPrompt.set(
        prompt,
        execution.prepared.messages.filter((m) => m.role !== 'system').map((m) => `${m.role}:${m.content}`),
      );
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'TURN_1') {
        firstStarted();
        await firstReleasePromise;
      }
      execution.delta(`ACK:${prompt}`);
      return { text: `ACK:${prompt}` };
    },
    async steer() {
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'AnchorRunner', role: 'Keep steer history.' });
    // 1. Start R1 (seq=1)
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'anchor-q-1',
      text: 'TURN_1',
    });
    await firstStartedPromise;

    // 2. Queue R2 while R1 is still running (R2 user message is deferred until R2 dequeues)
    const r2 = await invoke<{ runId: string; messageId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'anchor-q-2',
      text: 'TURN_2',
    });
    assert.equal(r2.queued, true);
    assert.equal(
      store.get('messages', r2.messageId),
      undefined,
      'queued R2 user message must remain deferred while R1 runs',
    );

    // 3. Steer R1 AFTER R2 was queued (steered message gets seq=2 immediately)
    const steerRes = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: r1.sessionId,
      text: 'Late steer on TURN_1',
    });
    assert.equal(steerRes.delivery, 'steered');
    assert.equal(steerRes.runId, r1.runId);
    assert.ok(steerRes.messageId);

    const steeredMsg = store.get<Item & { seq: number; steered?: boolean }>('messages', steerRes.messageId);
    assert.ok(steeredMsg && steeredMsg.steered === true);

    // 4. Release R1 and wait for R2 to finish; R2 materializes AFTER A1 settles
    releaseFirstRun();
    await Promise.all([runtime.runs.wait(r1.runId), runtime.runs.wait(r2.runId)]);

    const a1Msg = store.get<Item & { seq: number }>('messages', `run:${r1.runId}`);
    const r2Msg = store.get<Item & { seq: number }>('messages', r2.messageId);
    assert.ok(a1Msg && r2Msg, 'both A1 and materialized R2 user message must be persisted');
    assert.ok(
      steeredMsg.seq < a1Msg.seq && a1Msg.seq < r2Msg.seq,
      `chronological seq order must hold (steered=${steeredMsg.seq}, A1=${a1Msg.seq}, U2=${r2Msg.seq})`,
    );

    const r2History = preparedByPrompt.get('TURN_2') ?? [];
    assert.deepEqual(r2History, ['user:TURN_1\n\nLate steer on TURN_1', 'assistant:ACK:TURN_1', 'user:TURN_2']);
  } finally {
    await cleanup();
  }
});

test('controlled write_file/edit_file enforce boundaries, capture L1+L2 diffs, detect Undo conflicts, and Rewind cleanly with F17', async () => {
  const workspace = createTempDir('tidehand-batch-a-ws-');
  const outside = createTempDir('tidehand-batch-a-outside-');
  writeFileSync(join(workspace, 'notes.txt'), 'line 1\nline 2\n', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'nope', 'utf8');
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link.txt'));

  // Initialize a real Git repo in workspace to exercise L2 shadow savepoints too!
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'test@tidehand.local'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
  execFileSync('git', ['add', 'notes.txt'], { cwd: workspace });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();

  const { runtime, cleanup, invoke } = setupHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      if (prompt === 'TEST_SECURITY') {
        await assert.rejects(
          () => execution.callTool(attemptId, 's1', 'write_file', { path: '../escape.txt', content: 'bad' }),
          /RESOURCE_OUT_OF_SCOPE/,
        );
        await assert.rejects(
          () => execution.callTool(attemptId, 's2', 'write_file', { path: 'link.txt', content: 'bad' }),
          /RESOURCE_OUT_OF_SCOPE/,
        );
        await assert.rejects(
          () => execution.callTool(attemptId, 's3', 'write_file', { path: '.env', content: 'SECRET=1' }),
          /SENSITIVE_PATH_BLOCKED/,
        );
        await assert.rejects(
          () => execution.callTool(attemptId, 's4', 'write_file', { path: '.git/config', content: 'bad' }),
          /SENSITIVE_PATH_BLOCKED/,
        );
      }
      if (prompt === 'EDIT_TURN_1') {
        await execution.callTool(attemptId, 'w1', 'edit_file', {
          path: 'notes.txt',
          oldText: 'line 2',
          newText: 'line 2 edited',
        });
        await execution.callTool(attemptId, 'w2', 'write_file', {
          path: 'src/created.ts',
          content: 'export const ready = true;\n',
        });
      }
      execution.delta(`OK:${prompt}`);
      return { text: `OK:${prompt}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'Coder',
      role: 'Edit workspace files safely.',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
    });

    // 1. Security checks
    const secTurn = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'sec-1',
      text: 'TEST_SECURITY',
    });
    await runtime.runs.wait(secTurn.runId);

    // 2. Controlled edit + create turn
    const editTurn = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      requestId: 'edit-1',
      text: 'EDIT_TURN_1',
    });
    await runtime.runs.wait(editTurn.runId);

    // Git HEAD must remain untouched while hidden savepoint ref exists!
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'shadow savepoints must never mutate user HEAD');

    const changes = await invoke<TurnChangeSetSummary[]>('turnChanges.list', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
    });
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.fileCount, 2);
    assert.equal(changes[0]!.isReversible, true);

    const detail = await invoke<TurnChangeSetDetail>('turnChanges.get', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      changeSetId: changes[0]!.id,
    });
    assert.equal(detail.diffs.length, 2);
    assert.ok(detail.diffs.some((d) => d.path === 'notes.txt' && d.hunks.length > 0));
    assert.ok(detail.diffs.some((d) => d.path === 'src/created.ts' && d.status === 'added'));

    // 3. Undo & Reapply round-trip
    const undone = await invoke<TurnChangeActionResult>('turnChanges.applyAction', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      changeSetId: changes[0]!.id,
      action: 'undo',
    });
    assert.equal(undone.changed, true);
    assert.equal(undone.summary.workspaceState, 'undone');
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'line 1\nline 2\n');
    assert.equal(existsSync(join(workspace, 'src/created.ts')), false);

    const reapplied = await invoke<TurnChangeActionResult>('turnChanges.applyAction', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      changeSetId: changes[0]!.id,
      action: 'reapply',
    });
    assert.equal(reapplied.summary.workspaceState, 'applied');
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'line 1\nline 2 edited\n');
    assert.equal(existsSync(join(workspace, 'src/created.ts')), true);

    // 4. External conflict blocks Undo without clobbering manual edit
    writeFileSync(join(workspace, 'notes.txt'), 'manual override line\n', 'utf8');
    await assert.rejects(
      () =>
        invoke('turnChanges.applyAction', {
          botId: bot.id,
          sessionId: secTurn.sessionId,
          changeSetId: changes[0]!.id,
          action: 'undo',
        }),
      /TURN_CHANGE_CONFLICT/,
    );
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'manual override line\n');

    // Restore expected post-turn content so Rewind can cleanly roll back both files and conversation + F17 memory
    writeFileSync(join(workspace, 'notes.txt'), 'line 1\nline 2 edited\n', 'utf8');
    const derivedMem = await invoke<{ id: string }>('memory.save', {
      botId: bot.id,
      text: 'Remember notes.txt edit',
      sourceRefs: [editTurn.messageId],
    });

    const preview = await invoke<RewindPreview>('conversations.rewindPreview', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      targetMessageId: editTurn.messageId,
    });
    assert.equal(preview.removedUserTurns, 1);
    assert.equal(preview.filesToRevert.length, 2);
    assert.equal(preview.hasConflicts, false);
    assert.deepEqual(preview.affectedMemoryIds, [derivedMem.id]);

    const committed = await invoke<RewindCommitResult>('conversations.rewindCommit', {
      botId: bot.id,
      sessionId: secTurn.sessionId,
      targetMessageId: editTurn.messageId,
      restoreFiles: true,
    });
    assert.equal(committed.revertedFileCount, 2);
    assert.equal(committed.invalidatedMemoryCount, 1);
    assert.ok(committed.preRollbackSnapshotId);
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'line 1\nline 2\n');
    assert.equal(existsSync(join(workspace, 'src/created.ts')), false);

    // F17 check: derived memory is gone after Rewind
    const remainingMems = await invoke<Array<{ id: string }>>('memory.list', { botId: bot.id, includeInactive: true });
    assert.equal(remainingMems.length, 0);
  } finally {
    await cleanup();
  }
});
