import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Item, Run } from '../../../shared/host';
import { createDomains } from '../index';
import { createRemoteAclStore } from '../../remote/acl';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import type { Message, Session } from './types';

test('settle persists trigger metadata and conversations.page hydrates legacy schedule & proactive messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-msg-trigger-hydrate-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Portfolio Trader',
      role: 'Tracks daily positions',
      workspacePath: ws,
    }) as Item & { id: string };

    const session = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Daily Holdings',
    }) as Session;

    // 1. Simulate a newly settled scheduled run through bots.settle -> persists trigger directly.
    const newSchedRun: Run = {
      id: 'run-sched-new',
      version: 1,
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now() - 5_000,
      text: 'Scheduled holdings sync completed cleanly.',
      request: {
        requestId: 'schedule:s1:1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        origin: {
          scheduleId: 'sched-holdings',
          sourceLabel: 'Daily Holdings Sync',
          scheduledForUtc: 1700000000000,
        },
      },
    };
    store.put<Run>('runs', newSchedRun);
    domains.settle(newSchedRun, undefined);

    const persisted = store.get<Message>('messages', 'run:run-sched-new');
    assert.deepEqual(persisted?.trigger, {
      kind: 'schedule',
      label: 'Daily Holdings Sync',
      sourceId: 'sched-holdings',
      scheduledAt: 1700000000000,
    });

    // 2. Simulate a legacy settled scheduled message without `trigger` stored on the message row.
    const legacyRun: Run = {
      id: 'run-sched-legacy',
      version: 1,
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now() - 2_000,
      text: 'Legacy scheduled run output.',
      request: {
        requestId: 'schedule:s2:1',
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        origin: {
          scheduleId: 'sched-trial-1',
          sourceLabel: 'Dry Run Check',
        },
      },
    };
    store.put<Run>('runs', legacyRun);
    const freshSession = store.get<Session>('bot_sessions', session.id)!;
    store.put<Message>('messages', {
      id: 'run:run-sched-legacy',
      botId: bot.id,
      sessionId: session.id,
      seq: freshSession.nextSeq + 1,
      role: 'assistant',
      text: legacyRun.text,
      runId: legacyRun.id,
      createdAt: Date.now() - 1_500,
    });
    // Also seed a legacy proactive notice without runId or trigger.
    store.put<Message>('messages', {
      id: 'proactive:legacy-notice-1',
      botId: bot.id,
      sessionId: session.id,
      seq: freshSession.nextSeq + 2,
      role: 'assistant',
      text: 'Proactive checks paused for today.',
      createdAt: Date.now() - 1_000,
    });
    // And a normal user->assistant message pair that must NOT gain a trigger.
    store.put<Message>('messages', {
      id: 'user-msg-1',
      botId: bot.id,
      sessionId: session.id,
      seq: freshSession.nextSeq + 3,
      role: 'user',
      text: 'How did it go?',
      createdAt: Date.now() - 500,
    });
    store.put<Message>('messages', {
      id: 'run:run-normal-1',
      botId: bot.id,
      sessionId: session.id,
      seq: freshSession.nextSeq + 4,
      role: 'assistant',
      text: 'All good.',
      runId: 'run-normal-1',
      userMessageId: 'user-msg-1',
      createdAt: Date.now() - 200,
    });
    store.put<Session>('bot_sessions', { ...freshSession, nextSeq: freshSession.nextSeq + 4 });

    const page = domains.handlers['conversations.page']!({
      botId: bot.id,
      sessionId: session.id,
      limit: 20,
    }) as { items: Message[] };

    const byId = new Map(page.items.map((m) => [m.id, m]));
    assert.deepEqual(byId.get('run:run-sched-new')?.trigger, {
      kind: 'schedule',
      label: 'Daily Holdings Sync',
      sourceId: 'sched-holdings',
      scheduledAt: 1700000000000,
    });
    assert.deepEqual(byId.get('run:run-sched-legacy')?.trigger, {
      kind: 'schedule_trial',
      label: 'Dry Run Check',
      sourceId: 'sched-trial-1',
    });
    assert.deepEqual(byId.get('proactive:legacy-notice-1')?.trigger, {
      kind: 'proactive_notice',
    });
    assert.equal(byId.get('run:run-normal-1')?.trigger, undefined);

    // 3. CR P1-4 regression: forking a conversation preserves both persisted and legacy run-derived triggers.
    const forked = domains.handlers['conversations.fork']!({
      botId: bot.id,
      sessionId: session.id,
      fromMessageId: 'run:run-normal-1',
      title: 'Forked Holdings',
    }) as Session;
    const forkedPage = domains.handlers['conversations.page']!({
      botId: bot.id,
      sessionId: forked.id,
      limit: 20,
    }) as { items: Message[] };
    const forkedByText = new Map(forkedPage.items.map((m) => [m.text, m]));
    assert.deepEqual(forkedByText.get('Scheduled holdings sync completed cleanly.')?.trigger, {
      kind: 'schedule',
      label: 'Daily Holdings Sync',
      sourceId: 'sched-holdings',
      scheduledAt: 1700000000000,
    });
    assert.deepEqual(forkedByText.get('Legacy scheduled run output.')?.trigger, {
      kind: 'schedule_trial',
      label: 'Dry Run Check',
      sourceId: 'sched-trial-1',
    });
    assert.deepEqual(forkedByText.get('Proactive checks paused for today.')?.trigger, {
      kind: 'proactive_notice',
    });
    assert.equal(forkedByText.get('All good.')?.trigger, undefined);
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
