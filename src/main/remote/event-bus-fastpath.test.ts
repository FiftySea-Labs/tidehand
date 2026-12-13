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
  rawStore.put('group_chats', {
    id: 'group-1',
    name: 'Group 1',
    memberBotIds: ['bot-1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('group_sessions', {
    id: 'gsess-1',
    groupChatId: 'group-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('schedules', {
    id: 'sched-1',
    mode: 'bot',
    targetId: 'bot-1',
    sessionId: 'sess-1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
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

  let flowPayloadReadCount = 0;
  const trackedFlowPayload: Record<string, unknown> = {};
  Object.defineProperty(trackedFlowPayload, 'scheduleId', {
    enumerable: true,
    get() {
      flowPayloadReadCount++;
      return 'sched-1';
    },
  });
  Object.defineProperty(trackedFlowPayload, 'runId', {
    enumerable: true,
    get() {
      flowPayloadReadCount++;
      return 'run-1';
    },
  });

  bus.emitRunEvent('run-1', 1, 'delta', trackedPayload);
  bus.emitRunEvent('run-1', 2, 'started', { runStatus: 'running' });
  bus.emitRunEvent('run-1', 3, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-1');
  bus.emitBotSessionsChanged('bot-1', 'sess-1');
  bus.emitGroupSessionsChanged('group-1', 'gsess-1');
  bus.emitFlowsOverview('schedule.changed', trackedFlowPayload);

  assert.equal(payloadReadCount, 0, 'emitRunEvent must not project payload when no devices are connected');
  assert.equal(flowPayloadReadCount, 0, 'emitFlowsOverview must not project payload when no devices are connected');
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
  rawStore.put('group_chats', {
    id: 'group-1',
    name: 'Group 1',
    memberBotIds: ['bot-1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('group_sessions', {
    id: 'gsess-1',
    groupChatId: 'group-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('schedules', {
    id: 'sched-1',
    mode: 'bot',
    targetId: 'bot-1',
    sessionId: 'sess-1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const received: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => received.push(msg), [
    'host:status',
    'run:other-run',
    'bot:other-bot:sessions',
    'group:other-group:sessions',
  ]);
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

  let flowPayloadReadCount = 0;
  const trackedFlowPayload: Record<string, unknown> = {};
  Object.defineProperty(trackedFlowPayload, 'scheduleId', {
    enumerable: true,
    get() {
      flowPayloadReadCount++;
      return 'sched-1';
    },
  });
  Object.defineProperty(trackedFlowPayload, 'runId', {
    enumerable: true,
    get() {
      flowPayloadReadCount++;
      return 'run-1';
    },
  });

  bus.emitRunEvent('run-1', 1, 'delta', trackedPayload);
  bus.emitRunEvent('run-1', 2, 'settled', { status: 'completed' });
  bus.emitRunUsage('run-1');
  bus.emitBotSessionsChanged('bot-1', 'sess-1');
  bus.emitGroupSessionsChanged('group-1', 'gsess-1');
  bus.emitFlowsOverview('schedule.changed', trackedFlowPayload);

  assert.equal(payloadReadCount, 0, 'emitRunEvent must not project payload when no device subscribes to run topic');
  assert.equal(
    flowPayloadReadCount,
    0,
    'emitFlowsOverview must not project payload when no device subscribes to flows:overview',
  );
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

test('owner subscriber avoids SQLite reads for emitGroupSessionsChanged and emitFlowsOverview while delivering events', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-owner-gf-'));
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

  rawStore.put('group_chats', {
    id: 'group-1',
    name: 'Group 1',
    memberBotIds: ['bot-1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('group_sessions', {
    id: 'gsess-1',
    groupChatId: 'group-1',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('schedules', {
    id: 'sched-1',
    mode: 'bot',
    targetId: 'bot-1',
    sessionId: 'sess-1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('runs', makeBotRun({ id: 'run-sched', botId: 'bot-1', sessionId: 'sess-1' }));

  const received: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => received.push(msg), ['group:group-1:sessions', 'flows:overview']);
  spy.reset();

  bus.emitGroupSessionsChanged('group-1', 'gsess-1');
  bus.emitFlowsOverview('schedule.changed', {
    scheduleId: 'sched-1',
    runId: 'run-sched',
    status: 'running',
  });

  const lazyTables = new Set(['group_chats', 'group_sessions', 'schedules', 'runs', 'bot_sessions']);
  assert.deepEqual(
    spy.reads.filter((r) => lazyTables.has(r.table)),
    [],
    'owner delivery for emitGroupSessionsChanged and emitFlowsOverview must not read SQLite tables',
  );

  // real-wait: wait for event-bus 250ms flows:overview and 150ms group sessions coalescing windows
  await new Promise((resolve) => setTimeout(resolve, 300));

  const groupEvent = received.find((e) => e.type === 'group.sessions.changed');
  assert.ok(groupEvent, 'owner must receive group.sessions.changed');
  assert.deepEqual(groupEvent.payload, { groupChatId: 'group-1', sessionIds: ['gsess-1'] });

  const flowEvent = received.find((e) => e.type === 'schedule.changed');
  assert.ok(flowEvent, 'owner must receive schedule.changed');
  assert.equal(flowEvent.payload.scheduleId, 'sched-1');
  assert.equal(flowEvent.payload.runId, 'run-sched');
});

test('non-owner ACL filtering still enforces group_chats/group_sessions and flows/schedules/runs lazily', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-eb-acl-gf-'));
  const rawStore = openWorkspace(root);
  const aclStore = createRemoteAclStore(rawStore);

  const guestPolicy = aclStore.savePrincipal({
    displayName: 'Guest',
    preset: 'family',
    bots: { grants: { 'bot-allowed': 'chat_isolated' } },
    groups: { grants: { 'group-allowed': 'chat_isolated' } },
    flows: { grants: { 'flow-allowed': 'view_results' } },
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

  rawStore.put('group_chats', {
    id: 'group-allowed',
    name: 'Allowed Group',
    memberBotIds: ['bot-allowed'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('group_sessions', {
    id: 'gsess-owner',
    groupChatId: 'group-allowed',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('group_sessions', {
    id: 'gsess-guest',
    groupChatId: 'group-allowed',
    ownerPrincipalId: guestPolicy.id,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('bot_sessions', {
    id: 'sess-owner',
    botId: 'bot-allowed',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  rawStore.put('bot_sessions', {
    id: 'sess-guest',
    botId: 'bot-allowed',
    ownerPrincipalId: guestPolicy.id,
    visibility: 'private',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  rawStore.put('schedules', {
    id: 'sched-owner',
    mode: 'bot',
    targetId: 'bot-allowed',
    sessionId: 'sess-owner',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put('schedules', {
    id: 'sched-guest',
    mode: 'bot',
    targetId: 'bot-allowed',
    sessionId: 'sess-guest',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  rawStore.put(
    'runs',
    makeBotRun({
      id: 'run-sched-owner',
      botId: 'bot-allowed',
      sessionId: 'sess-owner',
      principalId: OWNER_PRINCIPAL_ID,
    }),
  );
  rawStore.put(
    'runs',
    makeBotRun({
      id: 'run-sched-guest',
      botId: 'bot-allowed',
      sessionId: 'sess-guest',
      principalId: guestPolicy.id,
    }),
  );

  const ownerEvents: TopicEventMessage[] = [];
  const guestEvents: TopicEventMessage[] = [];
  bus.subscribe('dev-owner', (msg) => ownerEvents.push(msg), ['group:group-allowed:sessions', 'flows:overview']);
  bus.subscribe('dev-guest', (msg) => guestEvents.push(msg), [
    'group:group-allowed:sessions',
    'group:group-denied:sessions',
    'flows:overview',
  ]);

  spy.reset();
  // Denied group skips group_chats / group_sessions reads entirely because getGroupGrantMode fails first.
  bus.emitGroupSessionsChanged('group-denied', 'gsess-owner');
  assert.deepEqual(
    spy.reads.filter((r) => r.table === 'group_chats' || r.table === 'group_sessions'),
    [],
    'denied group must not load group_chats or group_sessions',
  );

  // Allowed group lazily loads group_chats + group_sessions and enforces session isolation.
  bus.emitGroupSessionsChanged('group-allowed', 'gsess-owner');
  bus.emitGroupSessionsChanged('group-allowed', 'gsess-guest');

  // Denied flow is blocked for guest while delivered to owner.
  bus.emitFlowsOverview('flow.run.changed', { flowId: 'flow-denied', status: 'running' });

  // real-wait: wait for event-bus 250ms flows:overview and 150ms group sessions coalescing windows
  await new Promise((resolve) => setTimeout(resolve, 300));

  const guestGroupEvents = guestEvents.filter((e) => e.type === 'group.sessions.changed');
  assert.equal(guestGroupEvents.length, 1);
  assert.deepEqual(guestGroupEvents[0]?.payload.sessionIds, ['gsess-guest']);

  const ownerGroupEvents = ownerEvents.filter((e) => e.type === 'group.sessions.changed');
  assert.equal(ownerGroupEvents.length, 1);
  assert.deepEqual(ownerGroupEvents[0]?.payload.sessionIds, ['gsess-owner', 'gsess-guest']);

  assert.equal(
    guestEvents.some((e) => e.topic === 'flows:overview'),
    false,
    'guest must not receive denied flow overview event',
  );
  assert.equal(
    ownerEvents.some((e) => e.topic === 'flows:overview' && e.payload.flowId === 'flow-denied'),
    true,
    'owner must receive flow-denied overview event',
  );

  // Owner private bot schedule must be blocked for guest, while guest schedule is delivered.
  ownerEvents.length = 0;
  guestEvents.length = 0;
  bus.emitFlowsOverview('schedule.changed', {
    scheduleId: 'sched-owner',
    runId: 'run-sched-owner',
    status: 'running',
  });
  // real-wait: wait for event-bus 250ms flows:overview coalescing window
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(guestEvents.length, 0, 'guest must not receive private owner schedule event');
  assert.equal(ownerEvents.length, 1);
  assert.equal(ownerEvents[0]?.payload.scheduleId, 'sched-owner');

  ownerEvents.length = 0;
  guestEvents.length = 0;
  bus.emitFlowsOverview('schedule.changed', {
    scheduleId: 'sched-guest',
    runId: 'run-sched-guest',
    status: 'running',
  });
  // real-wait: wait for event-bus 250ms flows:overview coalescing window
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(guestEvents.length, 1, 'guest must receive its own authorized schedule event');
  assert.equal(guestEvents[0]?.payload.scheduleId, 'sched-guest');
  assert.equal(ownerEvents.length, 1, 'owner must receive guest schedule event');
});
