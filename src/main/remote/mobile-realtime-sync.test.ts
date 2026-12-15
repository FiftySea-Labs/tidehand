import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProactiveFeedbackUiBlock, RemoteMessage } from '@tidehand/remote-protocol';
import { createDomains } from '../domains';
import { shouldEmitBotSessionsChangedForRunEvent } from '../core/host/remote-domain-hooks';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore } from './acl';
import { createRemoteEventBus } from './event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';
import { STORE_TABLES } from '../../shared/store-tables';
import type { Item } from '../../shared/host';

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-realtime-sync-'));
  const store = openWorkspace(dir);
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeDevice(deviceId: string, principalId = 'owner'): RemoteDeviceContext {
  return {
    deviceId,
    deviceName: deviceId,
    platform: 'android',
    clientKind: 'mobile',
    principalId,
    transportMode: 'relay',
    capabilities: new Set(['delta-sync-v1', 'proactive-v1']),
  };
}

test('Host BOT mutations (send, retry, editAndResend, proactive feedbackAction) emit onSessionChanged', () => {
  const { store, cleanup } = createTempStore();
  try {
    const runtime = createRuntime(store);
    const changed: Array<{ botId: string; sessionId: string }> = [];
    const domains = createDomains(store, runtime.runs, {} as never, () => {}, {
      onSessionChanged: (botId, sessionId) => changed.push({ botId, sessionId }),
    });

    const bot = domains.handlers['bots.save']!({ name: 'Cat Boss', role: 'Helper' }) as { id: string };

    // 1. conversations.send -> emits onSessionChanged (idempotent replay does not duplicate)
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-send-1',
      text: 'Hello from Desktop',
    }) as { sessionId: string; messageId: string; runId: string };
    assert.deepEqual(changed, [{ botId: bot.id, sessionId: sent.sessionId }]);

    domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-send-1',
      text: 'Hello from Desktop',
    });
    assert.equal(changed.length, 1, 'idempotent replay must not double-emit onSessionChanged');

    // Settle first run so editAndResend / retry / proactive tests can proceed.
    const run1 = store.get<Item>(STORE_TABLES.runs, sent.runId)!;
    store.put(STORE_TABLES.runs, { ...run1, status: 'failed', error: 'TEST_ERR', endedAt: Date.now() });

    // 2. conversations.retry -> emits onSessionChanged
    changed.length = 0;
    const retried = domains.handlers['conversations.retry']!({
      botId: bot.id,
      runId: sent.runId,
      requestId: 'req-retry-1',
    }) as { sessionId: string; runId: string };
    assert.deepEqual(changed, [{ botId: bot.id, sessionId: retried.sessionId }]);

    const run2 = store.get<Item>(STORE_TABLES.runs, retried.runId)!;
    store.put(STORE_TABLES.runs, { ...run2, status: 'succeeded', endedAt: Date.now() });

    // 3. conversations.editAndResend -> emits onSessionChanged
    changed.length = 0;
    const edited = domains.handlers['conversations.editAndResend']!({
      botId: bot.id,
      sessionId: sent.sessionId,
      messageId: sent.messageId,
      requestId: 'req-edit-1',
      text: 'Edited prompt',
    }) as { sessionId: string; runId: string };
    assert.deepEqual(changed, [{ botId: bot.id, sessionId: edited.sessionId }]);

    const run3 = store.get<Item>(STORE_TABLES.runs, edited.runId)!;
    store.put(STORE_TABLES.runs, { ...run3, status: 'succeeded', endedAt: Date.now() });

    // 4. proactive.feedbackAction (act & dismiss) -> emit onSessionChanged
    const blockAct: ProactiveFeedbackUiBlock = {
      kind: 'proactive_feedback',
      id: 'pfb-act-1',
      sourceKind: 'heartbeat',
      sourceKey: 'heartbeat:default',
      sourceLabel: 'Initiative',
      dataSources: [],
      actions: [{ id: 'plan', label: 'Review plan', prompt: 'Show the replication plan first', style: 'primary' }],
      createdAt: Date.now(),
      feedbackState: 'active',
    };
    const blockDismiss: ProactiveFeedbackUiBlock = {
      kind: 'proactive_feedback',
      id: 'pfb-dismiss-1',
      sourceKind: 'heartbeat',
      sourceKey: 'heartbeat:default',
      sourceLabel: 'Initiative',
      dataSources: [],
      actions: [],
      createdAt: Date.now(),
      feedbackState: 'active',
    };
    store.put(STORE_TABLES.messages, {
      id: 'msg-proactive-1',
      botId: bot.id,
      sessionId: sent.sessionId,
      role: 'assistant',
      seq: 100,
      text: 'Ready to replicate.',
      uiBlocks: [blockAct, blockDismiss],
      createdAt: Date.now(),
    } as never);

    changed.length = 0;
    const acted = domains.handlers['proactive.feedbackAction']!({
      botId: bot.id,
      sessionId: sent.sessionId,
      messageId: 'msg-proactive-1',
      blockId: 'pfb-act-1',
      action: 'act',
      actionId: 'plan',
    }) as { ok: boolean; runId: string; sessionId: string };
    assert.equal(acted.ok, true);
    assert.ok(acted.runId);
    assert.ok(
      changed.some((entry) => entry.botId === bot.id && entry.sessionId === sent.sessionId),
      'proactive.feedbackAction(act) must emit onSessionChanged',
    );

    changed.length = 0;
    domains.handlers['proactive.feedbackAction']!({
      botId: bot.id,
      sessionId: sent.sessionId,
      messageId: 'msg-proactive-1',
      blockId: 'pfb-dismiss-1',
      action: 'dismiss',
    });
    assert.deepEqual(changed, [{ botId: bot.id, sessionId: sent.sessionId }]);
  } finally {
    cleanup();
  }
});

test('RemoteGateway auto-subscribes run and bot session topics for proactive.feedbackAction and attention.respond', async () => {
  const { store, cleanup } = createTempStore();
  try {
    const aclStore = createRemoteAclStore(store);
    const eventBus = createRemoteEventBus({ store, aclStore });
    const received: Array<Extract<RemoteMessage, { kind: 'topic.event' }>> = [];
    const ownerDev = makeDevice('dev-android-owner', 'owner');
    eventBus.registerSink(ownerDev.deviceId, (ev) => received.push(ev), 'relay', ownerDev.capabilities);

    store.put(STORE_TABLES.bots, { id: 'bot-cat', name: 'Cat Boss', role: 'Helper', version: 1 } as never);
    store.put(STORE_TABLES.bot_sessions, { id: 'sess-cat-1', botId: 'bot-cat', title: 'Main', version: 1 } as never);
    store.put(STORE_TABLES.runs, {
      id: 'run-desktop-approval',
      status: 'waiting_approval',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-cat' },
        target: { sessionId: 'sess-cat-1' },
        input: { text: 'Run task' },
      },
      createdAt: Date.now(),
    } as never);
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-1',
      runId: 'run-desktop-approval',
      kind: 'approval',
      status: 'pending',
      version: 1,
      details: { botId: 'bot-cat', sessionId: 'sess-cat-1' },
      createdAt: Date.now(),
    } as never);

    const gateway = createRemoteGateway({
      store,
      aclStore,
      eventBus,
      hostVersion: '0.1.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action) => {
        if (action === 'proactive.feedbackAction') {
          return {
            ok: true,
            value: { ok: true, action: 'act', sessionId: 'sess-cat-1', messageId: 'msg-u1', runId: 'run-proactive-1' },
          };
        }
        if (action === 'attention.respond') {
          return { ok: true, value: { id: 'att-1', version: 2 } };
        }
        return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
      },
    });

    const actRes = await gateway.dispatchInvoke(ownerDev, 'proactive.feedbackAction', {
      botId: 'bot-cat',
      sessionId: 'sess-cat-1',
      messageId: 'msg-p1',
      blockId: 'blk-1',
      action: 'act',
      actionId: 'plan',
    });
    assert.equal(actRes.ok, true);
    assert.equal(eventBus.subscriberCount('run:run-proactive-1'), 1);
    assert.equal(eventBus.subscriberCount('bot:bot-cat:sessions'), 1);

    const attRes = await gateway.dispatchInvoke(ownerDev, 'attention.respond', {
      attentionId: 'att-1',
      expectedVersion: 1,
      requestId: 'req-att-1',
      decision: 'allow',
    });
    assert.equal(attRes.ok, true);
    assert.equal(eventBus.subscriberCount('run:run-desktop-approval'), 1);

    gateway.close();
  } finally {
    cleanup();
  }
});

test('RemoteEventBus evicts oldest idle session topic when at cap while preserving core and active run topics', () => {
  const { store, cleanup } = createTempStore();
  try {
    const aclStore = createRemoteAclStore(store);
    const bus = createRemoteEventBus({
      store,
      aclStore,
      isTopicTerminal: () => false,
    });
    const devId = 'dev-cap-sessions';
    bus.registerSink(devId, () => {});

    const initial: Array<
      'host:status' | 'attention:inbox' | 'flows:overview' | `bot:${string}:sessions` | `run:${string}`
    > = ['host:status', 'attention:inbox', 'flows:overview', 'run:active-1'];
    for (let i = 0; initial.length < 32; i += 1) {
      initial.push(`bot:bot-${i}:sessions`);
    }
    bus.subscribe(devId, () => {}, initial);
    assert.equal(bus.subscriberCount('bot:bot-0:sessions'), 1);

    // Refresh bot-0 recency so bot-1 becomes the oldest idle session topic.
    bus.subscribeIfRoom(devId, ['bot:bot-0:sessions']);
    const afterNewBot = bus.subscribeIfRoom(devId, ['bot:bot-fresh:sessions']);
    assert.equal(afterNewBot.includes('bot:bot-fresh:sessions'), true);
    assert.equal(afterNewBot.includes('bot:bot-0:sessions'), true, 'recently touched bot-0 must remain subscribed');
    assert.equal(afterNewBot.includes('bot:bot-1:sessions'), false, 'oldest idle session topic must be evicted');
    assert.equal(afterNewBot.includes('host:status'), true);
    assert.equal(afterNewBot.includes('run:active-1'), true);

    bus.close();
  } finally {
    cleanup();
  }
});

test('shouldEmitBotSessionsChangedForRunEvent broadcasts BOT start/resume/steer/settle and skips internal reflections', () => {
  const normalBotRun = {
    request: {
      requestId: 'req-normal',
      trigger: 'bot_message' as const,
      executor: { kind: 'bot' as const, id: 'bot-cat' },
      target: { sessionId: 'sess-1' },
    },
  };
  for (const eventType of ['queued', 'preparing', 'started', 'resumed', 'steer_injected', 'settled']) {
    assert.equal(shouldEmitBotSessionsChangedForRunEvent(normalBotRun, eventType), true, eventType);
  }
  assert.equal(shouldEmitBotSessionsChangedForRunEvent(normalBotRun, 'delta'), false);
  assert.equal(shouldEmitBotSessionsChangedForRunEvent(normalBotRun, 'reasoning_delta'), false);

  const internalReflectionRun = {
    request: {
      requestId: 'req-reflect',
      trigger: 'proactive' as const,
      executor: { kind: 'bot' as const, id: 'bot-cat' },
      target: { sessionId: 'sess-1' },
      origin: { kind: 'loop_capture' },
    },
  };
  assert.equal(shouldEmitBotSessionsChangedForRunEvent(internalReflectionRun, 'started'), false);
  assert.equal(shouldEmitBotSessionsChangedForRunEvent(internalReflectionRun, 'settled'), false);
});
