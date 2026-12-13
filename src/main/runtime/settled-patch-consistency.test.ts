import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Domains, Item, Models, Run } from '../../shared/host';
import { createDomains } from '../domains';
import { recordRunDeliverableAttachment } from '../domains/attach-file-tool';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';

function createInstrumentedHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settled-patch-'));
  const rawStore = openWorkspace(dir);
  const terminalRunWrites: Array<{ id: string; lastSeq: number; status: string; result?: Data; uiBlocks?: unknown[] }> =
    [];
  const store: typeof rawStore = {
    ...rawStore,
    put<T extends Item>(scope: string, item: T) {
      if (scope === 'runs') {
        const run = item as unknown as Run;
        if (
          run.status === 'succeeded' ||
          run.status === 'partial' ||
          run.status === 'failed' ||
          run.status === 'cancelled' ||
          run.status === 'interrupted'
        ) {
          terminalRunWrites.push({
            id: run.id,
            lastSeq: run.lastSeq,
            status: run.status,
            result: run.result ? structuredClone(run.result) : undefined,
            uiBlocks: run.uiBlocks ? structuredClone(run.uiBlocks) : undefined,
          });
        }
      }
      return rawStore.put(scope, item);
    },
  };
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const settledEvents: Array<{ event: { runId: string; seq: number; type: string; payload: Data }; run: Run }> = [];
  runtime.onEvent((event, run) => {
    if (event.type === 'settled') {
      settledEvents.push({ event, run: structuredClone(run) });
    }
  });
  const invoke = async <T>(method: string, input: Data = {}) => (await domains.handlers[method]!(input)) as T;
  const cleanup = async () => {
    await runtime.shutdown();
    rawStore.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, runtime, domains, invoke, settledEvents, terminalRunWrites, cleanup };
}

test('BOT [[no-update]] settlement writes terminal run once and delivers authoritative result to settled event listeners', async () => {
  const h = createInstrumentedHarness();
  try {
    const models: Models = {
      handlers: {},
      execute: async () => ({ text: '[[no-update]]' }),
    };
    h.runtime.configure(h.domains, models);
    h.runtime.resume();

    const bot = await h.invoke<Item>('bots.save', { name: 'Watcher', role: 'Check silently' });
    const session = await h.invoke<Item>('conversations.create', { botId: bot.id });
    const started = h.runtime.runs.start({
      requestId: 'req-bot-no-update-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'Any updates?' },
    });
    const done = await h.runtime.runs.wait(started.id);
    const persisted = h.store.get<Run>('runs', started.id);

    assert.equal(done.status, 'succeeded');
    assert.equal(persisted?.result?.noUpdate, true);

    const writesForRun = h.terminalRunWrites.filter((w) => w.id === started.id);
    assert.equal(
      writesForRun.length,
      1,
      'terminal run row must be written exactly once without post-settled store.put',
    );

    const settledEv = h.settledEvents.find((e) => e.event.runId === started.id);
    assert.ok(settledEv, 'settled event listener must be invoked');
    assert.equal(
      settledEv.run.result?.noUpdate,
      true,
      'settled event listener must see settlement-attached result.noUpdate',
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(settledEv.run)),
      persisted,
      'settled event run snapshot must match persisted row',
    );
  } finally {
    await h.cleanup();
  }
});

test('Flow settlement attaches definitionVersion and deliverable attachments in a single atomic terminal write', async () => {
  const h = createInstrumentedHarness();
  try {
    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        const meta = h.domains.stageRunAttachment?.(execution.run, {
          name: 'report.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('flow deliverable content', 'utf8'),
          origin: 'deliverable',
        });
        if (meta) recordRunDeliverableAttachment(h.store, execution.run.id, meta);
        return { text: 'Flow finished cleanly.' };
      },
    };
    h.runtime.configure(h.domains, models);
    h.runtime.resume();

    const flow = await h.invoke<Item & { version: number }>('flows.save', {
      name: 'Daily Digest Flow',
      goal: 'Generate a report',
      output: 'Markdown summary',
      steps: [{ id: 's1', title: 'Draft', kind: 'instruction', instruction: 'Write the report' }],
    });
    const started = h.runtime.runs.start({
      requestId: 'req-flow-atomic-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const done = await h.runtime.runs.wait(started.id);
    const persisted = h.store.get<Run>('runs', started.id);

    assert.equal(done.status, 'succeeded');
    assert.equal(persisted?.result?.definitionVersion, flow.version);
    assert.ok(Array.isArray(persisted?.result?.attachments) && persisted.result.attachments.length === 1);

    const writesForRun = h.terminalRunWrites.filter((w) => w.id === started.id);
    assert.equal(writesForRun.length, 1, 'Flow settlement must not perform a second un-sequenced runs write');

    const settledEv = h.settledEvents.find((e) => e.event.runId === started.id);
    assert.ok(settledEv, 'settled event listener must be invoked for Flow run');
    assert.equal(settledEv.run.result?.definitionVersion, flow.version);
    assert.ok(
      Array.isArray(settledEv.run.result?.attachments) && settledEv.run.result.attachments.length === 1,
      'settled event listener must observe Flow deliverable attachments',
    );
    assert.deepEqual(JSON.parse(JSON.stringify(settledEv.run)), persisted);
  } finally {
    await h.cleanup();
  }
});

test('Suppressed follow-up settlement redacts run text before emitting settled event', async () => {
  const h = createInstrumentedHarness();
  try {
    const bot = await h.invoke<Item>('bots.save', { name: 'FollowUp Bot', role: 'Follow up' });
    const session = await h.invoke<Item>('conversations.create', { botId: bot.id });
    const cfg = await h.invoke<Item & { version: number }>('followUps.setEnabled', { botId: bot.id, enabled: true });
    await h.invoke('followUps.save', { botId: bot.id, sessionId: session.id, title: 'Check in', dueAt: 1 });

    const models: Models = {
      handlers: {},
      execute: async () => {
        // Disable follow-ups mid-run so settlement suppresses publication.
        await h.invoke('followUps.setEnabled', {
          botId: bot.id,
          enabled: false,
          expectedVersion: cfg.version,
        });
        return { text: 'Confidential follow-up text that must be suppressed' };
      },
    };
    h.runtime.configure(h.domains, models);
    h.domains.tick?.(Date.now());
    const run = h.store.list<Run>('runs').find((r) => r.request.trigger === 'follow_up');
    assert.ok(run, 'follow-up run must be queued');

    h.runtime.resume();
    await h.runtime.runs.wait(run.id);
    const persisted = h.store.get<Run>('runs', run.id);

    assert.equal(persisted?.text, '');
    assert.equal(persisted?.result?.followUpPublished, false);

    const writesForRun = h.terminalRunWrites.filter((w) => w.id === run.id);
    assert.equal(writesForRun.length, 1, 'suppressed follow-up must commit a single terminal write');

    const settledEv = h.settledEvents.find((e) => e.event.runId === run.id);
    assert.ok(settledEv);
    assert.equal(settledEv.run.text, '', 'settled event listener must not receive suppressed follow-up text');
    assert.equal(settledEv.run.result?.followUpPublished, false);
    assert.deepEqual(JSON.parse(JSON.stringify(settledEv.run)), persisted);
  } finally {
    await h.cleanup();
  }
});

test('domains.settle() returning uiBlocks patch is merged atomically and throwing preserves RESULT_PERSIST_FAILED recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-settled-recovery-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    let shouldThrow = false;
    const settledEvents: Array<{ runId: string; run: Run }> = [];
    runtime.onEvent((event, run) => {
      if (event.type === 'settled') {
        settledEvents.push({ runId: event.runId, run: structuredClone(run) });
      }
    });

    const domains: Domains = {
      handlers: {},
      prepare: () => ({ messages: [{ role: 'user', content: 'hi' }], sessionMode: 'new_ephemeral' }),
      settle: ((run: Run) => {
        if (shouldThrow) throw new Error('simulated settlement failure');
        return {
          uiBlocks: [...(run.uiBlocks ?? []), { type: 'proactive_feedback', id: 'fb-1' }],
          result: { ...(run.result ?? {}), proactiveEmitted: true },
        };
      }) as Domains['settle'],
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-1',
    };
    const models: Models = {
      handlers: {},
      execute: async () => ({ text: 'Heads up!' }),
    };

    runtime.configure(domains, models);
    runtime.resume();

    // 1. Returned patch is merged into the single terminal write and settled event.
    const r1 = runtime.runs.start({
      requestId: 'req-patch-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'ping' },
    });
    const done1 = await runtime.runs.wait(r1.id);
    const ev1 = settledEvents.find((e) => e.runId === r1.id);
    assert.ok(ev1);
    assert.equal(done1.status, 'succeeded');
    assert.equal(done1.uiBlocks?.length, 1);
    assert.equal(done1.result?.proactiveEmitted, true);
    assert.deepEqual(ev1.run.uiBlocks, done1.uiBlocks);
    assert.equal(ev1.run.result?.proactiveEmitted, true);

    // 2. Throwing inside domains.settle() rolls back and recovers with RESULT_PERSIST_FAILED.
    shouldThrow = true;
    const r2 = runtime.runs.start({
      requestId: 'req-patch-throw-2',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'boom' },
    });
    const done2 = await runtime.runs.wait(r2.id);
    const ev2List = settledEvents.filter((e) => e.runId === r2.id);
    assert.equal(done2.status, 'interrupted');
    assert.equal(done2.error, 'RESULT_PERSIST_FAILED');
    assert.equal(done2.text, 'Heads up!');
    assert.equal(
      ev2List.length,
      1,
      'failed settlement transaction must roll back before emitting recovery settled event',
    );
    assert.equal(ev2List[0]?.run.status, 'interrupted');
    assert.equal(ev2List[0]?.run.error, 'RESULT_PERSIST_FAILED');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
