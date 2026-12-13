import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage } from '@tidehand/remote-protocol';
import type { Run, Store } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from './acl';
import { createRemoteEventBus } from './event-bus';

type TopicEventMessage = Extract<RemoteMessage, { kind: 'topic.event' }>;

function spyStoreGet(store: Store): {
  wrapped: Store;
  reads: Array<{ table: string; id: string }>;
  reset: () => void;
} {
  const reads: Array<{ table: string; id: string }> = [];
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        const origGet = target.get.bind(target) as (table: string, id: string) => unknown;
        return (table: string, id: string) => {
          reads.push({ table, id });
          return origGet(table, id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    wrapped,
    reads,
    reset: () => {
      reads.length = 0;
    },
  };
}

function makeBotRun(options: {
  id: string;
  botId: string;
  sessionId: string;
  status?: Run['status'];
  principalId?: string;
}): Run {
  const now = Date.now();
  return {
    id: options.id,
    status: options.status ?? 'running',
    lastSeq: 0,
    createdAt: now,
    text: '',
    request: {
      requestId: `req-${options.id}`,
      executor: { kind: 'bot', id: options.botId },
      trigger: 'bot_message',
      target: { sessionId: options.sessionId },
      input: { text: 'hello' },
      ...(options.principalId ? { origin: { principalId: options.principalId } } : {}),
    },
  };
}

test('fast-path skips store.get and projection when zero devices are connected', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-fastpath-'));
  const rawStore = openWorkspace(root);
  const aclStore = createRemoteAclStore(rawStore);
  const spy = spyStoreGet(rawStore);
  const bus = createRemoteEventBus({ store: spy.wrapped, aclStore });

  t.after(() => {
    bus.close();
    rawStore.close();
    rmSync(root, { recursive: true, force: true });
  });

  rawStore.put('runs', makeBotRun({ id: 'run-1', botId: 'bot-1', sessionId: 'sess-1' }));
  rawStore.put('bot_sessions', {
    id: 'sess-1',
    botId: 'bot-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  spy.reset();

  let payloadReadCount = 0;
  const trackedPayload: Record<string, unknown> = {};
  Object.defineProperty(trackedPayload, 'text', {
    enumerable: true,
    get() {
      payloadReadCount++;
      return 'streaming token';
    },
  });

  bus.emitRunEvent('run-1', 1, 'delta', trackedPayload);
  bus.emitRunEvent('run-1', 2, 'started', { runStatus: 'running' });
  bus.emitRunEvent('run-1', 3, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-1');
  bus.emitBotSessionsChanged('bot-1', 'sess-1');

  assert.equal(payloadReadCount, 0, 'emitRunEvent must not project payload when no devices are connected');
  assert.deepEqual(spy.reads, [], 'store.get must not be called when zero devices are connected');
});

test('fast-path skips store.get and projection when connected devices do not subscribe to topic', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-unsub-'));
  const rawStore = openWorkspace(root);
  const aclStore = createRemoteAclStore(rawStore);
  const spy = spyStoreGet(rawStore);
  const bus = createRemoteEventBus({
    store: spy.wrapped,
    aclStore,
    getDevicePrincipal: () => OWNER_PRINCIPAL_ID,
  });

  t.after(() => {
    bus.close();
    rawStore.close();
    rmSync(root, { recursive: true, force: true });
  });

  rawStore.put('runs', makeBotRun({ id: 'run-1', botId: 'bot-1', sessionId: 'sess-1' }));
  rawStore.put('bot_sessions', {
    id: 'sess-1',
    botId: 'bot-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const received: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => received.push(msg), ['host:status', 'run:other-run', 'bot:other-bot:sessions']);
  spy.reset();

  let payloadReadCount = 0;
  const trackedPayload: Record<string, unknown> = {};
  Object.defineProperty(trackedPayload, 'text', {
    enumerable: true,
    get() {
      payloadReadCount++;
      return 'chunk';
    },
  });

  bus.emitRunEvent('run-1', 1, 'delta', trackedPayload);
  bus.emitRunEvent('run-1', 2, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-1');
  bus.emitBotSessionsChanged('bot-1', 'sess-1');

  assert.equal(payloadReadCount, 0, 'emitRunEvent must not project payload when no device subscribes to run topic');
  assert.deepEqual(spy.reads, [], 'store.get must not be called when no device subscribes to the topic');
  assert.equal(received.length, 0);
});

test('owner subscriber avoids runs/bot_sessions reads unless run.status lacks status in payload, and preserves settled cleanup', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-owner-'));
  const rawStore = openWorkspace(root);
  const aclStore = createRemoteAclStore(rawStore);
  const spy = spyStoreGet(rawStore);
  const bus = createRemoteEventBus({
    store: spy.wrapped,
    aclStore,
    getDevicePrincipal: () => OWNER_PRINCIPAL_ID,
  });

  t.after(() => {
    bus.close();
    rawStore.close();
    rmSync(root, { recursive: true, force: true });
  });

  rawStore.put('runs', makeBotRun({ id: 'run-owner', botId: 'bot-1', sessionId: 'sess-1', status: 'running' }));
  rawStore.put('bot_sessions', {
    id: 'sess-1',
    botId: 'bot-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const received: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => received.push(msg), ['run:run-owner', 'bot:bot-1:sessions']);
  spy.reset();

  // Delta + status with runStatus + usage + sessions changed should not read runs/bot_sessions for owner.
  bus.emitRunEvent('run-owner', 1, 'delta', { text: 'hi ' });
  bus.emitRunEvent('run-owner', 2, 'started', { runStatus: 'running' });
  bus.emitRunUsage('run-owner');
  bus.emitBotSessionsChanged('bot-1', 'sess-1');

  const runOrSessionReads = spy.reads.filter((r) => r.table === 'runs' || r.table === 'bot_sessions');
  assert.deepEqual(runOrSessionReads, [], 'owner delivery must not read runs or bot_sessions when status is present');

  // Status event without status in payload lazily loads runs record to resolve status.
  bus.emitRunEvent('run-owner', 3, 'waiting', {});
  assert.deepEqual(
    spy.reads.filter((r) => r.table === 'runs'),
    [{ table: 'runs', id: 'run-owner' }],
    'run.status without status in payload must lazily read runs record',
  );

  // Settled event must deliver and evict run topic subscription.
  spy.reset();
  bus.emitRunEvent('run-owner', 4, 'settled', { status: 'completed' });
  assert.equal(bus.subscriberCount('run:run-owner'), 0, 'run.settled must still evict run topic slot');
  assert.deepEqual(
    spy.reads.filter((r) => r.table === 'runs'),
    [],
    'owner settled delivery must not read runs record',
  );

  // real-wait: wait for event-bus 150ms sessions.changed coalescing window
  await new Promise((resolve) => setTimeout(resolve, 200));

  const types = received.map((m) => m.type);
  assert.deepEqual(types, ['run.delta', 'run.status', 'run.usage', 'run.status', 'run.settled', 'sessions.changed']);
  assert.equal(received[3]?.payload.status, 'running');
});

test('non-owner ACL filtering still enforces run and bot_sessions access lazily', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-acl-'));
  const rawStore = openWorkspace(root);
  const aclStore = createRemoteAclStore(rawStore);

  const guestPolicy = aclStore.savePrincipal({
    displayName: 'Guest',
    preset: 'family',
    bots: { grants: { 'bot-allowed': 'chat_isolated' } },
    flows: { grants: {} },
  });

  const principals = new Map<string, string>([
    ['dev-owner', OWNER_PRINCIPAL_ID],
    ['dev-guest', guestPolicy.id],
  ]);

  const spy = spyStoreGet(rawStore);
  const bus = createRemoteEventBus({
    store: spy.wrapped,
    aclStore,
    getDevicePrincipal: (deviceId) => principals.get(deviceId) ?? OWNER_PRINCIPAL_ID,
  });

  t.after(() => {
    bus.close();
    rawStore.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Private owner run + session on bot-allowed (guest must NOT see it).
  rawStore.put(
    'runs',
    makeBotRun({
      id: 'run-private',
      botId: 'bot-allowed',
      sessionId: 'sess-owner',
      status: 'running',
      principalId: OWNER_PRINCIPAL_ID,
    }),
  );
  rawStore.put('bot_sessions', {
    id: 'sess-owner',
    botId: 'bot-allowed',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  // Guest's own run + session on bot-allowed (guest MUST see it).
  rawStore.put(
    'runs',
    makeBotRun({
      id: 'run-guest',
      botId: 'bot-allowed',
      sessionId: 'sess-guest',
      status: 'running',
      principalId: guestPolicy.id,
    }),
  );
  rawStore.put('bot_sessions', {
    id: 'sess-guest',
    botId: 'bot-allowed',
    ownerPrincipalId: guestPolicy.id,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const ownerEvents: TopicEventMessage[] = [];
  const guestEvents: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => ownerEvents.push(msg), [
    'run:run-private',
    'run:run-guest',
    'bot:bot-allowed:sessions',
  ]);
  bus.subscribe('dev-guest', (msg) => guestEvents.push(msg), [
    'run:run-private',
    'run:run-guest',
    'bot:bot-allowed:sessions',
  ]);

  spy.reset();
  bus.emitRunEvent('run-private', 1, 'delta', { text: 'secret' });
  bus.emitRunEvent('run-private', 2, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-private');
  bus.emitBotSessionsChanged('bot-allowed', 'sess-owner');

  bus.emitRunEvent('run-guest', 1, 'delta', { text: 'for guest' });
  bus.emitRunEvent('run-guest', 2, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-guest');
  bus.emitBotSessionsChanged('bot-allowed', 'sess-guest');

  // real-wait: wait for event-bus 150ms sessions.changed coalescing window
  await new Promise((resolve) => setTimeout(resolve, 200));

  // Guest must never receive any event from run-private or sess-owner.
  assert.equal(
    guestEvents.some((e) => e.topic === 'run:run-private'),
    false,
    'unauthorized non-owner must not receive private run events',
  );
  const guestSessionEvents = guestEvents.filter((e) => e.type === 'sessions.changed');
  assert.equal(guestSessionEvents.length, 1);
  assert.deepEqual(guestSessionEvents[0]?.payload.sessionIds, ['sess-guest']);

  // Guest must receive its own run events, and settled must evict run:run-guest from both devices.
  assert.deepEqual(
    guestEvents.filter((e) => e.topic === 'run:run-guest').map((e) => e.type),
    ['run.delta', 'run.settled'],
  );
  assert.equal(bus.subscriberCount('run:run-guest'), 0, 'run.settled must evict topic for authorized subscribers');

  // Owner must have received both private and guest run events plus both session changes.
  assert.equal(
    ownerEvents.some((e) => e.topic === 'run:run-private' && e.type === 'run.delta'),
    true,
  );
  assert.equal(
    ownerEvents.some((e) => e.topic === 'run:run-private' && e.type === 'run.settled'),
    true,
  );
  const ownerSessionEvents = ownerEvents.filter((e) => e.type === 'sessions.changed');
  assert.equal(ownerSessionEvents.length, 1);
  assert.deepEqual(ownerSessionEvents[0]?.payload.sessionIds, ['sess-owner', 'sess-guest']);
});
