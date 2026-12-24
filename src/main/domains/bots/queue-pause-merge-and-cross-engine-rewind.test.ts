import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, PreparedRun, RewindCommitResult, RewindPreview, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { computeHarnessSessionKey } from '../../context/session-keys';
import { resolveExplicitSwitchIntent } from '../../models/dispatch-handoff';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { projectRunSummary } from '../../remote/projector';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { hasBlockingRunForBotSession } from './conversation-ops';
import type { Bot, Message, Session } from './types';
import { createDomains } from '../index';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setupHarness(options: { execute: Models['execute']; maskText?: (text: string) => string }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p0-3-p34-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root,
    ...(options.maskText ? { redactionRegistry: { maskText: options.maskText } as never } : {}),
  });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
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
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('Queue pause skips paused head item cleanly, lets subsequent items dispatch, preserves pause across edit, and resumes cleanly', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();
  const executedPrompts: string[] = [];

  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      executedPrompts.push(prompt);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Turn 1') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta(`Done: ${prompt}`);
      execution.phase(attemptId, 'terminal');
      return { text: `Done: ${prompt}` };
    },
  });

  try {
    const bot = await invoke<Bot>('bots.save', { name: 'QueueBot', role: 'Concise.' });
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'q-1',
      text: 'Turn 1',
    });
    await firstStarted.promise;

    const q1 = await invoke<{ runId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'q-2',
      text: 'Paused item',
    });
    const q2 = await invoke<{ runId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'q-3',
      text: 'Active item behind paused',
    });
    assert.equal(q1.queued, true);
    assert.equal(q2.queued, true);

    // Pause q1 before Turn 1 finishes.
    const paused = await invoke<Run>('runs.queue.pause', { runId: q1.runId });
    assert.equal(paused.userPaused, true);
    assert.ok(typeof paused.userPausedAt === 'number');

    // Editing a paused queued item keeps it paused.
    const edited = await invoke<Run>('runs.updateQueued', { runId: q1.runId, text: 'Paused item (edited)' });
    assert.equal(edited.userPaused, true);

    // Promoting a paused item to steer is rejected cleanly.
    await assert.rejects(() => invoke('runs.promoteQueuedToSteer', { runId: q1.runId }), /QUEUED_RUN_PAUSED/);

    // Release Turn 1: pump() skips paused q1 and dispatches q2 immediately!
    releaseFirst.resolve();
    const settledQ2 = await runtime.runs.wait(q2.runId);
    assert.equal(settledQ2.status, 'succeeded');
    assert.deepEqual(executedPrompts, ['Turn 1', 'Active item behind paused']);

    // q1 remains queued and paused, and does NOT block new turns.
    assert.equal(runtime.runs.get(q1.runId)?.status, 'queued');
    assert.equal(runtime.runs.get(q1.runId)?.userPaused, true);
    assert.equal(hasBlockingRunForBotSession(store, bot.id, r1.sessionId), false);

    // Resume q1: dispatches immediately with edited text.
    const resumed = await invoke<Run>('runs.queue.resume', { runId: q1.runId });
    assert.equal(resumed.userPaused, undefined);
    const settledQ1 = await runtime.runs.wait(q1.runId);
    assert.equal(settledQ1.status, 'succeeded');
    assert.deepEqual(executedPrompts, ['Turn 1', 'Active item behind paused', 'Paused item (edited)']);
  } finally {
    await cleanup();
  }
});

test('runs.queue.merge combines 2+ queued prompts in queue order preserving attachments and @ contextRefs and cancelling absorbed runs', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();
  const dispatchedRuns: Array<{ text: string; inputRefs?: string[]; contextRefs?: unknown }> = [];

  const { runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      dispatchedRuns.push({
        text: prompt,
        inputRefs: execution.run.request.inputRefs,
        contextRefs: execution.run.request.input?.contextRefs,
      });
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Busy turn') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta('ok');
      execution.phase(attemptId, 'terminal');
      return { text: 'ok' };
    },
  });

  try {
    const bot = await invoke<Bot>('bots.save', { name: 'MergeBot', role: 'Concise.' });
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'm-1',
      text: 'Busy turn',
    });
    await firstStarted.promise;

    const qA = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'm-2',
      text: 'Part one',
      contextRefs: [{ kind: 'file', id: 'src/a.ts', label: 'a.ts' }],
    });
    const qB = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'm-3',
      text: 'Part two',
      contextRefs: [
        { kind: 'file', id: 'src/a.ts', label: 'a.ts' }, // duplicate
        { kind: 'file', id: 'src/b.ts', label: 'b.ts' },
      ],
    });
    const qC = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'm-4',
      text: 'Part three',
    });

    // Pause both qA and qB first -> merging two paused items stays paused.
    await invoke('runs.queue.pause', { runId: qA.runId });
    await invoke('runs.queue.pause', { runId: qB.runId });
    const mergedPaused = await invoke<{ run: Run; mergedRunIds: string[] }>('runs.queue.merge', {
      botId: bot.id,
      sessionId: r1.sessionId,
      runIds: [qB.runId, qA.runId], // reversed input order -> still sorted chronologically!
    });
    assert.equal(mergedPaused.run.id, qA.runId);
    assert.deepEqual(mergedPaused.mergedRunIds, [qB.runId]);
    assert.equal(mergedPaused.run.userPaused, true);
    assert.equal(mergedPaused.run.request.input?.text, 'Part one\n\nPart two');
    assert.deepEqual(mergedPaused.run.request.input?.contextRefs, [
      { kind: 'file', id: 'src/a.ts', label: 'a.ts' },
      { kind: 'file', id: 'src/b.ts', label: 'b.ts' },
    ]);
    assert.equal(runtime.runs.get(qB.runId)?.status, 'cancelled');

    // Now merge paused survivor qA with active qC -> merged result becomes active (unpaused).
    const mergedActive = await invoke<{ run: Run; mergedRunIds: string[] }>('runs.queue.merge', {
      botId: bot.id,
      sessionId: r1.sessionId,
      runIds: [qA.runId, qC.runId],
    });
    assert.equal(mergedActive.run.id, qA.runId);
    assert.equal(mergedActive.run.userPaused, undefined);
    assert.equal(mergedActive.run.request.input?.text, 'Part one\n\nPart two\n\nPart three');
    assert.equal(runtime.runs.get(qC.runId)?.status, 'cancelled');

    releaseFirst.resolve();
    const settledMerged = await runtime.runs.wait(qA.runId);
    assert.equal(settledMerged.status, 'succeeded');
    assert.equal(dispatchedRuns.length, 2);
    assert.equal(dispatchedRuns[1]?.text, 'Part one\n\nPart two\n\nPart three');
  } finally {
    await cleanup();
  }
});

test('Cross-model/cross-engine rewind & editAndResend drop incompatible native session handles, synthesize bounded redacted handoff, and handle consecutive rewinds', async () => {
  const capturedPrepared: PreparedRun[] = [];
  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      capturedPrepared.push(execution.prepared);
      const attemptId = execution.attempt({ modelId: 'gpt-5.4' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.delta('Rebuilt answer on active engine.');
      execution.phase(attemptId, 'terminal');
      return { text: 'Rebuilt answer on active engine.' };
    },
  });

  try {
    store.put(STORE_TABLES.model_connections, { id: 'conn-claude', kind: 'claude', enabled: true });
    store.put(STORE_TABLES.model_connections, { id: 'conn-codex', kind: 'codex', enabled: true });

    const bot = await invoke<Bot>('bots.save', {
      name: 'CrossEngineBot',
      role: 'Engineer.',
      selection: { kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
    });
    const session = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Migration' });

    // Seed historical runs: Turn 1 & Turn 2 ran on Claude; Turn 3 ran on Codex with an active Codex harness_sessions handle.
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-claude-1',
      status: 'succeeded',
      lastSeq: 2,
      createdAt: 1_000,
      endedAt: 1_100,
      text: 'Claude reply 1',
      actualModel: { harness: 'claude', connectionId: 'conn-claude', modelId: 'claude-sonnet-4-6' },
      request: {
        requestId: 'req-c1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'User turn 1 with secret sk-1234567890abcdef12345678' },
      },
    });
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-codex-3',
      status: 'succeeded',
      lastSeq: 2,
      createdAt: 3_000,
      endedAt: 3_100,
      text: 'Codex reply 3',
      actualModel: { harness: 'codex', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
      request: {
        requestId: 'req-x3',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'User turn 3 on Codex' },
      },
    });

    const canonicalKey = computeHarnessSessionKey(bot.id, session.id);
    store.put(STORE_TABLES.harness_sessions, {
      id: canonicalKey,
      connectionId: 'conn-codex',
      handle: 'codex-thread-stale-handle',
      fingerprint: 'old-fp',
    });
    store.put(STORE_TABLES.harness_sessions, {
      id: session.id,
      connectionId: 'conn-codex',
      handle: 'legacy-handle',
    });

    const m1 = store.put<Message>(STORE_TABLES.messages, {
      id: 'm1',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'user',
      text: 'Initial architecture goal with key sk-1234567890abcdef12345678',
      runId: 'run-claude-1',
      createdAt: 1_000,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'a1',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'assistant',
      text: 'Claude analyzed the architecture.',
      runId: 'run-claude-1',
      userMessageId: m1.id,
      completedSeq: 1,
      createdAt: 1_100,
    });
    const m2 = store.put<Message>(STORE_TABLES.messages, {
      id: 'm2',
      botId: bot.id,
      sessionId: session.id,
      seq: 3,
      role: 'user',
      text: 'Second turn before model switch',
      runId: 'run-claude-1',
      createdAt: 2_000,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'a2',
      botId: bot.id,
      sessionId: session.id,
      seq: 4,
      role: 'assistant',
      text: 'Claude second reply',
      runId: 'run-claude-1',
      userMessageId: m2.id,
      completedSeq: 2,
      createdAt: 2_100,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm3',
      botId: bot.id,
      sessionId: session.id,
      seq: 5,
      role: 'user',
      text: 'Third turn after switch to Codex',
      runId: 'run-codex-3',
      createdAt: 3_000,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...session,
      nextSeq: 6,
      completedSeq: 2,
    });

    // Preview rewind to m2 detects cross-engine boundary.
    const preview = await invoke<RewindPreview>('conversations.rewindPreview', {
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: m2.id,
    });
    assert.equal(preview.crossEngineRewind?.crossed, true);
    assert.equal(preview.crossEngineRewind?.activeHarness, 'codex');
    assert.equal(preview.crossEngineRewind?.previousHarness, 'claude');
    assert.equal(preview.crossEngineRewind?.priorTurnCount, 1);

    // Edit & resend m2 across the switch boundary -> drops stale handles, builds redacted handoff, and dispatches cleanly!
    const edited = await invoke<{ runId: string; crossEngineRewind?: { crossed: boolean } }>(
      'conversations.editAndResend',
      {
        botId: bot.id,
        sessionId: session.id,
        messageId: m2.id,
        requestId: 'edit-cross-1',
        text: 'Revised turn 2 on Codex',
      },
    );
    assert.equal(edited.crossEngineRewind?.crossed, true);
    assert.equal(store.get(STORE_TABLES.harness_sessions, canonicalKey), undefined);
    assert.equal(store.get(STORE_TABLES.harness_sessions, session.id), undefined);

    const settled = await runtime.runs.wait(edited.runId);
    assert.equal(settled.status, 'succeeded');
    assert.equal(capturedPrepared.length, 1);

    const prepared = capturedPrepared[0]!;
    assert.equal(prepared.metadata?.rewindCrossEngineHandoff, true);
    const systemPrompt = prepared.messages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(systemPrompt.includes('<rewind_handoff>'));
    assert.ok(systemPrompt.includes('Initial architecture goal'));
    assert.ok(!systemPrompt.includes('sk-1234567890abcdef12345678'), 'Secrets must be redacted in rewind handoff');
    assert.ok(!systemPrompt.includes('Third turn after switch to Codex'), 'Post-rewind turns must never leak');

    // Verify dispatch-handoff treats rewindCrossEngineHandoff as explicit fresh session rebuild.
    const intent = resolveExplicitSwitchIntent({
      run: settled,
      prepared,
      selection: { kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
      previous: undefined,
      handoffPolicy: 'ask_on_cross_provider',
      isolatedPrincipalSession: false,
      unattendedFailClosed: false,
      hostedRole: false,
      subagentSlotKind: undefined,
      subagentFallbackToBase: false,
    });
    assert.equal(intent.explicitSwitch, true);
    assert.equal(intent.forceRecoveryRebuild, true);

    // pendingRewindHandoff is cleared after settlement.
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, session.id)?.pendingRewindHandoff, undefined);

    // Consecutive rewind back to Turn 1 leaves zero prior turns -> pendingRewindHandoff stays undefined.
    const commitBackToStart = await invoke<RewindCommitResult>('conversations.rewindCommit', {
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: m1.id,
      restoreFiles: false,
    });
    assert.equal(commitBackToStart.removedMessageCount >= 2, true);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, session.id)?.pendingRewindHandoff, undefined);
  } finally {
    await cleanup();
  }
});

test('[P0-1/P1-1] projectRunSummary preserves userPaused/userPausedAt, pausing edit-locked head wakes pump(), and runtime.isBusy excludes userPaused', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();
  const executedPrompts: string[] = [];

  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      executedPrompts.push(prompt);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Active turn') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta(`Reply: ${prompt}`);
      execution.phase(attemptId, 'terminal');
      return { text: `Reply: ${prompt}` };
    },
  });

  try {
    const bot = await invoke<Bot>('bots.save', { name: 'PauseWakeBot', role: 'Concise.' });
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'pw-1',
      text: 'Active turn',
    });
    await firstStarted.promise;

    const r2 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'pw-2',
      text: 'Edit-locked head turn',
    });
    const r3 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'pw-3',
      text: 'Second queued turn',
    });

    // Edit-lock head queued run (r2), then let r1 settle so pump() stalls behind edit-locked r2.
    await invoke('runs.lockQueuedEdit', { runId: r2.runId, locked: true });
    releaseFirst.resolve();
    await runtime.runs.wait(r1.runId);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(runtime.runs.get(r3.runId)?.status, 'queued');

    // Pausing edit-locked head item r2 must clear editLockedAt AND immediately wake pump() so r3 dispatches!
    const paused = await invoke<Run>('runs.queue.pause', { runId: r2.runId });
    assert.equal(paused.userPaused, true);
    assert.equal(typeof paused.userPausedAt, 'number');
    assert.equal(paused.editLockedAt, undefined);

    // P0-1: projectRunSummary preserves userPaused and userPausedAt for remote/mobile hydration.
    const projected = projectRunSummary(paused) as Record<string, unknown>;
    assert.equal(projected.userPaused, true);
    assert.equal(projected.userPausedAt, paused.userPausedAt);

    // r3 dispatches and settles automatically while r2 remains paused in queue.
    const r3Settled = await runtime.runs.wait(r3.runId);
    assert.equal(r3Settled.status, 'succeeded');
    assert.deepEqual(executedPrompts, ['Active turn', 'Second queued turn']);
    assert.equal(runtime.runs.get(r2.runId)?.status, 'queued');

    // P1-1: runtime.isBusy() must NOT treat userPaused queued turns as busy (so schedules aren't blocked).
    const probeRequest = store.get<Run>(STORE_TABLES.runs, r2.runId)!.request;
    assert.equal(runtime.isBusy(probeRequest), false);
  } finally {
    await cleanup();
  }
});

test('[P1-2] runs.queue.merge syncs merged attachments, replyToMessageId/replyPreview, and voiceDictation onto surviving materialized user message', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();

  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Active base') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta('ok');
      execution.phase(attemptId, 'terminal');
      return { text: 'ok' };
    },
  });

  try {
    const bot = await invoke<Bot>('bots.save', { name: 'MergeMetaBot', role: 'Concise.' });
    const r1 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'mm-1',
      text: 'Active base',
    });
    await firstStarted.promise;

    const r2 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'mm-2',
      text: 'Part A',
    });
    const r3 = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'mm-3',
      text: 'Part B',
    });

    // Materialize both queued user messages with distinct attachments, reply quote, and voiceDictation.
    const run2 = store.get<Run>(STORE_TABLES.runs, r2.runId)!;
    const run3 = store.get<Run>(STORE_TABLES.runs, r3.runId)!;
    const msg2Id = String(run2.request.input?.messageId);
    const msg3Id = String(run3.request.input?.messageId);
    store.put<Message>(STORE_TABLES.messages, {
      id: msg2Id,
      botId: bot.id,
      sessionId: r1.sessionId,
      seq: 10,
      role: 'user',
      text: 'Part A',
      runId: r2.runId,
      createdAt: 1_000,
      attachments: [
        {
          id: 'att-a',
          botId: bot.id,
          sessionId: r1.sessionId,
          name: 'a.txt',
          mimeType: 'text/plain',
          bytes: 10,
          sha256: 'a',
          createdAt: 1_000,
        } as never,
      ],
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: msg3Id,
      botId: bot.id,
      sessionId: r1.sessionId,
      seq: 11,
      role: 'user',
      text: 'Part B',
      runId: r3.runId,
      createdAt: 1_001,
      replyToMessageId: 'orig-msg-1',
      replyPreview: 'Quoted summary',
      voiceDictation: true,
      attachments: [
        {
          id: 'att-b',
          botId: bot.id,
          sessionId: r1.sessionId,
          name: 'b.png',
          mimeType: 'image/png',
          bytes: 20,
          sha256: 'b',
          createdAt: 1_001,
        } as never,
      ],
    });

    await invoke('runs.queue.merge', {
      botId: bot.id,
      sessionId: r1.sessionId,
      runIds: [r2.runId, r3.runId],
    });

    const survivingMsg = store.get<Message>(STORE_TABLES.messages, msg2Id)!;
    assert.equal(survivingMsg.text, 'Part A\n\nPart B');
    assert.deepEqual(
      survivingMsg.attachments?.map((a) => a.id),
      ['att-a', 'att-b'],
    );
    assert.equal(survivingMsg.replyToMessageId, 'orig-msg-1');
    assert.equal(survivingMsg.replyPreview, 'Quoted summary');
    assert.equal(survivingMsg.voiceDictation, true);
    assert.equal(store.get<Message>(STORE_TABLES.messages, msg3Id), undefined);

    releaseFirst.resolve();
    await runtime.runs.wait(r1.runId);
    await runtime.runs.wait(r2.runId);
  } finally {
    await cleanup();
  }
});

test('[P1-4] Cross-engine rewind handoff applies Vault maskText, suppresses duplicate coalescedHistory, and strips internal harness names for non-owners', async () => {
  const capturedPrepared: PreparedRun[] = [];
  const { store, runtime, invoke, cleanup } = setupHarness({
    maskText: (raw) => raw.replaceAll('VAULT_SECRET_TOKEN_999', '[VAULT_REDACTED]'),
    async execute(execution) {
      capturedPrepared.push(execution.prepared);
      const attemptId = execution.attempt({ modelId: 'gpt-5.4' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.delta('Clean handoff reply.');
      execution.phase(attemptId, 'terminal');
      return { text: 'Clean handoff reply.' };
    },
  });

  try {
    store.put(STORE_TABLES.model_connections, { id: 'conn-claude', kind: 'claude', enabled: true });
    store.put(STORE_TABLES.model_connections, { id: 'conn-codex', kind: 'codex', enabled: true });
    const bot = await invoke<Bot>('bots.save', {
      name: 'MaskRewindBot',
      role: 'Assistant.',
      selection: { kind: 'direct', connectionId: 'conn-codex', modelId: 'gpt-5.4' },
    });
    const session = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Vault Rewind' });
    store.put(STORE_TABLES.harness_sessions, {
      id: computeHarnessSessionKey(bot.id, session.id),
      connectionId: 'conn-claude',
      fingerprint: 'fp-claude-1',
    });
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-claude-v1',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 1_000,
      text: 'Claude reply',
      actualModel: { connectionId: 'conn-claude', modelId: 'claude-sonnet', harness: 'claude' },
      request: {
        requestId: 'r-v1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'Turn 1' },
      },
    });
    const m1 = store.put<Message>(STORE_TABLES.messages, {
      id: 'vm1',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'user',
      text: 'Remember vault credential VAULT_SECRET_TOKEN_999 for staging.',
      runId: 'run-claude-v1',
      createdAt: 1_000,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'va1',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'assistant',
      text: 'Noted staging credential VAULT_SECRET_TOKEN_999.',
      runId: 'run-claude-v1',
      userMessageId: m1.id,
      completedSeq: 1,
      createdAt: 1_100,
    });
    const m2 = store.put<Message>(STORE_TABLES.messages, {
      id: 'vm2',
      botId: bot.id,
      sessionId: session.id,
      seq: 3,
      role: 'user',
      text: 'Second turn',
      runId: 'run-claude-v1',
      createdAt: 2_000,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, { ...session, nextSeq: 4, completedSeq: 1 });

    // Check ACL result filter strips previousHarness & activeHarness for non-owners.
    const rawPreview = await invoke<RewindPreview>('conversations.rewindPreview', {
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: m2.id,
    });
    assert.equal(rawPreview.crossEngineRewind?.previousHarness, 'claude');
    assert.equal(rawPreview.crossEngineRewind?.activeHarness, 'codex');

    const aclStore = createRemoteAclStore(store);
    const guest = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'collaborator',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
    });
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const filteredPreview = enforcer.filterRpcResult(
      aclStore.resolvePolicy(guest.id),
      'conversations.rewindPreview',
      { botId: bot.id, sessionId: session.id, targetMessageId: m2.id },
      rawPreview,
    ) as RewindPreview;
    assert.equal(filteredPreview.crossEngineRewind?.crossed, true);
    assert.equal(filteredPreview.crossEngineRewind?.priorTurnCount, 1);
    assert.equal(filteredPreview.crossEngineRewind?.previousHarness, undefined);
    assert.equal(filteredPreview.crossEngineRewind?.activeHarness, undefined);

    // Edit & resend m2: Vault secret must be redacted AND Turn 1 must NOT be duplicated in coalescedHistory.
    const edited = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: session.id,
      messageId: m2.id,
      requestId: 'vault-edit-1',
      text: 'Continue without leaking vault secret',
    });
    await runtime.runs.wait(edited.runId);

    const prepared = capturedPrepared[0]!;
    const systemPrompt = prepared.messages.find((m) => m.role === 'system')?.content ?? '';
    assert.ok(systemPrompt.includes('<rewind_handoff>'));
    assert.ok(systemPrompt.includes('[VAULT_REDACTED]'));
    assert.ok(!systemPrompt.includes('VAULT_SECRET_TOKEN_999'), 'Vault secret must be redacted in rewind handoff');

    // Non-system messages should contain ONLY the current user turn (no duplicate Turn 1 user/assistant coalescedHistory).
    const nonSystemMessages = prepared.messages.filter((m) => m.role !== 'system');
    assert.equal(nonSystemMessages.length, 1);
    assert.equal(nonSystemMessages[0]?.role, 'user');
    assert.ok(nonSystemMessages[0]?.content.includes('Continue without leaking vault secret'));
  } finally {
    await cleanup();
  }
});
