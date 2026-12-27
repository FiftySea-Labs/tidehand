import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, Run, SteerDeliveryResult } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { Message } from './bots/types';
import { createDomains } from './index';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setupHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
  onSessionChanged?: (botId: string, sessionId: string) => void;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-queued-order-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root,
    onSessionChanged: options.onSessionChanged,
  });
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
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('queued follow-up defers user message until dequeue, preserves U1 -> A1 -> U2 -> A2 order, and hits indexed SQLite plan', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();
  const sessionChangedCalls: Array<{ botId: string; sessionId: string }> = [];

  const { store, runtime, invoke, cleanup } = setupHarness({
    onSessionChanged(botId, sessionId) {
      sessionChangedCalls.push({ botId, sessionId });
    },
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'First question') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta(`Reply to ${prompt}`);
      return { text: `Reply to ${prompt}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'ChronoBot', role: 'Be concise.' });

    // Verify `queryActiveRuns` SQLite query plan hits `idx_records_runs_status_created` (no full-table scan).
    assert.ok(store.db, 'SQLite store must expose db handle');
    const planRows = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT body FROM records
         WHERE scope = 'runs' AND json_extract(body, '$.status') = 'running'
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all() as Array<{ detail?: string }>;
    assert.ok(
      planRows.some((row) => String(row.detail ?? '').includes('idx_records_runs_status_created')),
      `Expected indexed lookup via idx_records_runs_status_created, got: ${JSON.stringify(planRows)}`,
    );

    const r1 = await invoke<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>(
      'conversations.send',
      {
        botId: bot.id,
        requestId: 'ord-1',
        text: 'First question',
      },
    );
    assert.equal(r1.queued, undefined);
    await firstStarted.promise;

    // Send U2 while R1 is actively generating.
    const r2 = await invoke<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>(
      'conversations.send',
      {
        botId: bot.id,
        sessionId: r1.sessionId,
        requestId: 'ord-2',
        text: 'Second follow-up',
      },
    );
    assert.equal(r2.queued, true);

    // Idempotent replay preserves `queued: true` without creating duplicates.
    const r2Replay = await invoke<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>(
      'conversations.send',
      {
        botId: bot.id,
        sessionId: r1.sessionId,
        requestId: 'ord-2',
        text: 'Second follow-up',
      },
    );
    assert.equal(r2Replay.runId, r2.runId);
    assert.equal(r2Replay.messageId, r2.messageId);
    assert.equal(r2Replay.queued, true);

    // While R1 is running, conversations.page MUST contain only U1 — never U2 ahead of A1.
    const midPage = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.deepEqual(
      midPage.items.map((m) => `${m.role}:${m.text}`),
      ['user:First question'],
    );

    const changeCountBeforeRelease = sessionChangedCalls.length;
    releaseFirst.resolve();
    await Promise.all([runtime.runs.wait(r1.runId), runtime.runs.wait(r2.runId)]);

    const finalPage = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.deepEqual(
      finalPage.items.map((m) => `${m.seq}:${m.role}:${m.text}`),
      [
        '1:user:First question',
        '2:assistant:Reply to First question',
        '3:user:Second follow-up',
        '4:assistant:Reply to Second follow-up',
      ],
    );
    assert.equal(finalPage.items[2]?.id, r2.messageId);
    assert.ok(
      sessionChangedCalls.length > changeCountBeforeRelease,
      'materializing deferred U2 must notify onSessionChanged',
    );
  } finally {
    await cleanup();
  }
});

test('reordering, editing, cancelling, and promoting deferred queued runs keep transcript exact with zero ghost bubbles', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();

  const { runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'T1') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta(`ANS:${prompt}`);
      return { text: `ANS:${prompt}` };
    },
    async steer() {
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'QueueOps', role: 'Helper' });
    const r1 = await invoke<{ sessionId: string; runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'qops-1',
      text: 'T1',
    });
    await firstStarted.promise;

    // Queue T2 (will be reordered after T3), T3 (will be edited), T4 (will be cancelled), T5 (will be promoted to steer).
    const r2 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'qops-2',
      text: 'T2',
    });
    const r3 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'qops-3',
      text: 'T3_ORIG',
    });
    const r4 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'qops-4',
      text: 'T4_CANCELLED',
    });
    const r5 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'qops-5',
      text: 'T5_STEER_PROMOTE',
    });

    await invoke('runs.updateQueued', { runId: r3.runId, text: 'T3_EDITED' });
    await invoke('runs.reorderQueued', {
      botId: bot.id,
      sessionId: r1.sessionId,
      runIds: [r3.runId, r2.runId, r4.runId, r5.runId],
    });
    await invoke('runs.cancel', { runId: r4.runId });

    // Promote deferred T5 directly into active R1 as a steered message.
    const promoted = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: r5.runId });
    assert.equal(promoted.delivery, 'steered');

    // Before R1 finishes: transcript should contain ONLY T1 and the newly promoted steered T5 (NOT T2, T3, or cancelled T4).
    const beforeRelease = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.deepEqual(
      beforeRelease.items.map((m) => `${m.role}:${m.text}:${Boolean(m.steered)}`),
      ['user:T1:false', 'user:T5_STEER_PROMOTE:true'],
    );
    assert.equal(beforeRelease.items[1]?.id, r5.messageId);
    assert.equal(beforeRelease.items[1]?.runId, r1.runId);

    releaseFirst.resolve();
    await Promise.all([runtime.runs.wait(r1.runId), runtime.runs.wait(r3.runId), runtime.runs.wait(r2.runId)]);

    const finalPage = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.deepEqual(
      finalPage.items.map((m) => `${m.seq}:${m.role}:${m.text}`),
      [
        '1:user:T1',
        '2:user:T5_STEER_PROMOTE',
        '3:assistant:ANS:T1',
        '4:user:T3_EDITED',
        '5:assistant:ANS:T3_EDITED',
        '6:user:T2',
        '7:assistant:ANS:T2',
      ],
    );
  } finally {
    await cleanup();
  }
});

test('deferred queued run materializes reply quote, A2UI cardAction, attachments, and private mobile location cleanly', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();

  const { runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Initial') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta('OK');
      return { text: 'OK' };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'MetaBot', role: 'Helper' });
    const r1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'meta-1',
      text: 'Initial',
    });
    await firstStarted.promise;

    const staged = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: bot.id,
      name: 'note.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('hello world', 'utf8').toString('base64'),
    });

    const r2 = await invoke<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>(
      'conversations.send',
      {
        botId: bot.id,
        sessionId: r1.sessionId,
        requestId: 'meta-2',
        text: 'Approve deployment',
        attachmentIds: [staged.id],
        replyToMessageId: r1.messageId,
        cardAction: {
          version: 1,
          kind: 'a2ui',
          surfaceId: 'surf-1',
          sourceComponentId: 'btn-ok',
          actionName: 'approve',
          actionLabel: 'Approve deployment',
        },
        origin: { kind: 'remote_mobile' },
        clientContext: {
          source: 'mobile',
          platform: 'ios',
          timezone: 'Asia/Shanghai',
          locale: 'zh-CN',
          location: {
            precision: 'city',
            label: 'Shanghai',
            capturedAt: new Date().toISOString(),
          },
        },
      },
    );
    assert.equal(r2.queued, true);

    releaseFirst.resolve();
    await Promise.all([runtime.runs.wait(r1.runId), runtime.runs.wait(r2.runId)]);

    const finalPage = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    const u2 = finalPage.items.find((m) => m.id === r2.messageId);
    assert.ok(u2, 'deferred U2 must be materialized');
    assert.equal(u2.seq, 3);
    assert.equal(u2.replyToMessageId, r1.messageId);
    assert.equal(u2.replyPreview, 'Initial');
    assert.equal(u2.cardAction?.actionName, 'approve');
    assert.equal(u2.attachments?.length, 1);
    assert.equal(u2.attachments?.[0]?.id, staged.id);
    assert.equal(u2.location?.label, 'Shanghai');
  } finally {
    await cleanup();
  }
});

test('restorePaused queued run does not block new immediate sends and materializes cleanly once resumed', async () => {
  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.delta(`DONE:${prompt}`);
      return { text: `DONE:${prompt}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'RestoreBot', role: 'Helper' });
    const session = await invoke<{ id: string }>('conversations.create', { botId: bot.id, title: 'Recovery' });

    // Seed a restorePaused deferred queued run directly into SQLite (as left by `recoverRunsOnBoot`).
    const pausedRun: Run = {
      id: 'run-paused-1',
      status: 'queued',
      restorePaused: true,
      restorePauseReason: 'interrupted_predecessor',
      lastSeq: 1,
      createdAt: 1_000,
      text: '',
      request: {
        requestId: `conversation:${bot.id}:paused-req`,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: {
          text: 'Paused follow-up',
          messageId: 'msg-paused-1',
          deferredUserMessage: true,
        },
      },
    };
    store.put('runs', pausedRun);

    // Sending a fresh turn must NOT treat `restorePaused` as a blocker: it starts and persists immediately.
    const fresh = await invoke<{ runId: string; messageId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'fresh-after-paused',
      text: 'Fresh prompt',
    });
    assert.equal(fresh.queued, undefined);
    await runtime.runs.wait(fresh.runId);

    // Now resume the paused run: it materializes AFTER the fresh turn cleanly.
    await invoke('runs.resumePausedQueue', { runId: pausedRun.id });
    await runtime.runs.wait(pausedRun.id);

    const finalPage = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: session.id,
    });
    assert.deepEqual(
      finalPage.items.map((m) => `${m.seq}:${m.role}:${m.text}`),
      [
        '1:user:Fresh prompt',
        '2:assistant:DONE:Fresh prompt',
        '3:user:Paused follow-up',
        '4:assistant:DONE:Paused follow-up',
      ],
    );
    assert.equal(finalPage.items[2]?.id, 'msg-paused-1');
  } finally {
    await cleanup();
  }
});

test('promoteQueuedToSteer preserves reply/location metadata, quotes replyPreview, and rejects cardAction', async () => {
  const firstStarted = createDeferred();
  const releaseFirst = createDeferred();
  const steeredPrompts: string[] = [];

  const { runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (prompt === 'Turn one') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      execution.delta('OK');
      return { text: 'OK' };
    },
    async steer(_runId, message) {
      steeredPrompts.push(String(message.content ?? ''));
      return 'steered';
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SteerMetaBot', role: 'Helper' });
    const r1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'sm-1',
      text: 'Turn one',
    });
    await firstStarted.promise;

    // Queued message with cardAction must NOT be promoted into plain-text steer.
    const cardQueued = await invoke<{ runId: string; messageId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'sm-card',
      text: 'Confirm action',
      cardAction: {
        version: 1,
        kind: 'a2ui',
        surfaceId: 'surf-steer',
        sourceComponentId: 'btn-1',
        actionName: 'confirm',
        actionLabel: 'Confirm action',
      },
    });
    assert.equal(cardQueued.queued, true);
    const cardPromote = await invoke<{ delivery: string; reason?: string }>('runs.promoteQueuedToSteer', {
      runId: cardQueued.runId,
    });
    assert.equal(cardPromote.delivery, 'queued');
    assert.equal(cardPromote.reason, 'STEER_UNSUPPORTED');
    await invoke('runs.cancel', { runId: cardQueued.runId });

    // Queued message with replyToMessageId + private mobile location must preserve all metadata on promote.
    const metaQueued = await invoke<{ runId: string; messageId: string; queued?: boolean }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'sm-meta',
      text: 'Please adjust this',
      replyToMessageId: r1.messageId,
      origin: { kind: 'remote_mobile' },
      clientContext: {
        source: 'mobile',
        platform: 'ios',
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        location: {
          precision: 'city',
          label: 'Shanghai',
          capturedAt: new Date().toISOString(),
        },
      },
    });
    assert.equal(metaQueued.queued, true);
    const promoted = await invoke<{ delivery: string; runId: string; messageId?: string }>(
      'runs.promoteQueuedToSteer',
      {
        runId: metaQueued.runId,
      },
    );
    assert.equal(promoted.delivery, 'steered');
    assert.equal(promoted.runId, r1.runId);
    assert.equal(promoted.messageId, metaQueued.messageId);
    assert.equal(steeredPrompts.length, 1);
    assert.ok(
      steeredPrompts[0]?.includes('Replying to earlier message: "Turn one"'),
      'steered prompt must include reply quote context',
    );

    releaseFirst.resolve();
    await runtime.runs.wait(r1.runId);

    const page = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    const steeredMsg = page.items.find((m) => m.id === metaQueued.messageId);
    assert.ok(steeredMsg, 'promoted steered message must exist in transcript');
    assert.equal(steeredMsg.steered, true);
    assert.equal(steeredMsg.replyToMessageId, r1.messageId);
    assert.equal(steeredMsg.replyPreview, 'Turn one');
    assert.equal(steeredMsg.location?.label, 'Shanghai');

    // Once R1 is settled, runs.steerActive fallback starts immediately with queued: false.
    const afterSettle = await invoke<{ delivery: string; runId: string; queued?: boolean }>('runs.steerActive', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'sm-after-settle',
      text: 'Fresh turn after settle',
    });
    assert.equal(afterSettle.delivery, 'queued');
    assert.equal(afterSettle.queued, false);
    await runtime.runs.wait(afterSettle.runId);
  } finally {
    await cleanup();
  }
});

test('materializeDeferredUserMessageIfNeeded skips cancelling/cancelled runs and retry recovers unmaterialized failed deferred runs', async () => {
  const { store, runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const prompt = execution.prepared.messages.at(-1)?.content ?? '';
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.delta(`RECOVERED:${prompt}`);
      return { text: `RECOVERED:${prompt}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'RetryDeferredBot', role: 'Helper' });
    const session = await invoke<{ id: string }>('conversations.create', { botId: bot.id, title: 'Retry' });

    // Seed a deferred run that already failed before prepare() could materialize its user message.
    const failedDeferredRun: Run = {
      id: 'run-deferred-failed',
      status: 'failed',
      error: 'RESOURCE_CONFLICT',
      lastSeq: 1,
      createdAt: 1_000,
      endedAt: 1_100,
      text: '',
      request: {
        requestId: `conversation:${bot.id}:failed-deferred`,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: {
          text: 'Retry my deferred turn',
          messageId: 'msg-deferred-failed',
          deferredUserMessage: true,
          location: {
            precision: 'city',
            label: 'Hangzhou',
            capturedAt: new Date().toISOString(),
          },
        },
      },
    };
    store.put('runs', failedDeferredRun);

    // Direct call to materializeDeferredUserMessageIfNeeded on a cancelling/failed run must be a no-op.
    const { materializeDeferredUserMessageIfNeeded } = await import('./bots/deferred-user-message');
    const cancellingRun: Run = { ...failedDeferredRun, id: 'run-cancelling', status: 'cancelling' };
    store.put('runs', cancellingRun);
    let wroteMessage = false;
    const didMaterialize = materializeDeferredUserMessageIfNeeded(
      {
        store,
        getSession: () => {
          throw new Error('must not be called');
        },
        writeMessage: () => {
          wroteMessage = true;
          throw new Error('must not be called');
        },
      },
      bot.id,
      session.id,
      { ...cancellingRun, status: 'preparing' },
    );
    assert.equal(didMaterialize, false);
    assert.equal(wroteMessage, false);

    // Mark the synthetic cancelling run as cancelled so the session is idle before testing retry.
    store.put('runs', { ...cancellingRun, status: 'cancelled', endedAt: 1_200 });

    // Retrying the failed unmaterialized deferred run must NOT throw MESSAGE_NOT_FOUND, and must materialize U2 cleanly.
    const retried = await invoke<{ runId: string; messageId: string; queued?: boolean }>('conversations.retry', {
      botId: bot.id,
      runId: failedDeferredRun.id,
      requestId: 'retry-failed-deferred-1',
    });
    assert.equal(retried.messageId, 'msg-deferred-failed');
    assert.equal(retried.queued, undefined);
    await runtime.runs.wait(retried.runId);

    const page = await invoke<{ items: Message[] }>('conversations.page', {
      botId: bot.id,
      sessionId: session.id,
    });
    assert.equal(page.items.length, 2);
    assert.equal(page.items[0]?.seq, 1);
    assert.equal(page.items[0]?.role, 'user');
    assert.equal(page.items[0]?.id, 'msg-deferred-failed');
    assert.equal(page.items[0]?.text, 'Retry my deferred turn');
    assert.equal(page.items[0]?.location?.label, 'Hangzhou');
    assert.equal(page.items[1]?.seq, 2);
    assert.equal(page.items[1]?.role, 'assistant');
    assert.ok(page.items[1]?.text.includes('label="Hangzhou"'), 'retried turn must inject persisted location context');
    assert.ok(page.items[1]?.text.includes('Retry my deferred turn'));
  } finally {
    await cleanup();
  }
});
