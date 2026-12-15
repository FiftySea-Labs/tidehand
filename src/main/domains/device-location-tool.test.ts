import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenMapsActionForLocation,
  buildSafeMapsUrl,
  decodeLocationAttentionAnswer,
  DEVICE_LOCATION_REQUEST_TYPE,
  encodeLocationAttentionAnswer,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  normalizeMobileClientContext,
  normalizeMobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import type { Data, Execution, Item, Run, Store } from '../../shared/host';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import { createAttention } from '../runtime/attention';
import {
  clearEphemeralRunClientContext,
  executeRequestUserLocation,
  formatMobileTurnContextLines,
  getEphemeralRunClientContext,
  LOCATION_PRIVACY_NOTE,
  setEphemeralRunClientContext,
} from './device-location-tool';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let bucket = tables.get(table);
    if (!bucket) {
      bucket = new Map();
      tables.set(table, bucket);
    }
    return bucket;
  };
  const store: Store = {
    get<T extends Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    put<T extends Item>(table: string, item: T): T {
      ensure(table).set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    list<T extends Item>(table: string): T[] {
      return [...ensure(table).values()].map((row) => structuredClone(row) as T);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
  return store;
}

function makeBotRun(overrides?: Partial<Run> & { origin?: Data; sessionId?: string }): Run {
  const now = Date.now();
  return {
    id: overrides?.id ?? 'run-loc-1',
    version: 1,
    status: overrides?.status ?? 'waiting_input',
    lastSeq: 0,
    text: '',
    request: {
      requestId: 'req-loc-1',
      trigger: overrides?.request?.trigger ?? 'bot_message',
      executor: overrides?.request?.executor ?? { kind: 'bot', id: 'bot-1' },
      target: overrides?.request?.target ?? { sessionId: overrides?.sessionId ?? 'sess-1' },
      input: overrides?.request?.input ?? { text: 'Find coffee near me' },
      origin: overrides?.origin ?? { kind: 'remote_mobile', principalId: 'owner' },
    },
    createdAt: now,
    updatedAt: now,
  };
}

test('mobile-context protocol strips coordinates in city mode and validates bounds in precise mode', () => {
  const city = normalizeMobileLocationSnapshot({
    precision: 'city',
    label: 'Shanghai Xuhui',
    city: 'Shanghai',
    latitude: 31.188,
    longitude: 121.436,
    accuracyMeters: 15,
    capturedAt: '2026-12-02T08:00:00.000Z',
  });
  assert.ok(city);
  assert.equal(city.precision, 'city');
  assert.equal(city.label, 'Shanghai Xuhui');
  assert.equal('latitude' in city, false, 'city snapshot must physically strip latitude');
  assert.equal('longitude' in city, false, 'city snapshot must physically strip longitude');
  assert.equal('accuracyMeters' in city, false);

  const precise = normalizeMobileLocationSnapshot({
    precision: 'precise',
    label: 'Shanghai Xuhui',
    latitude: 31.1882,
    longitude: 121.4368,
    accuracyMeters: 18.4,
    capturedAt: '2026-12-02T08:00:00.000Z',
  });
  assert.ok(precise);
  assert.equal(precise.precision, 'precise');
  assert.equal(precise.latitude, 31.1882);
  assert.equal(precise.longitude, 121.4368);
  assert.equal(precise.accuracyMeters, 18);

  const invalidCoords = normalizeMobileLocationSnapshot({
    precision: 'precise',
    label: 'Invalid',
    latitude: 999,
    longitude: 121,
    capturedAt: '2026-12-02T08:00:00.000Z',
  });
  assert.equal(invalidCoords, null);

  const ctx = normalizeMobileClientContext({
    source: 'mobile',
    platform: 'ios',
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    location: city,
  });
  assert.ok(ctx);
  assert.equal(ctx.timezone, 'Asia/Shanghai');
  const lines = formatMobileTurnContextLines(ctx);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /timezone=Asia\/Shanghai/);
  assert.match(lines[1]!, /city-level/);
  assert.equal(lines[1]!.includes('31.188'), false);
  assert.match(lines[2]!, /offer_mobile_actions/);
});

test('request_user_location short-circuits when turn already attached satisfying precision and prompts when upgrade needed', async () => {
  const store = createMemoryStore();
  store.put('bot_sessions', { id: 'sess-1', version: 1, botId: 'bot-1', visibility: 'private' });
  const run = makeBotRun({ id: 'run-short-circuit' });
  let askCount = 0;

  setEphemeralRunClientContext(run.id, {
    source: 'mobile',
    platform: 'ios',
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    location: {
      precision: 'city',
      label: 'Shanghai Xuhui',
      capturedAt: '2026-12-02T08:00:00.000Z',
    },
  });

  const execution = {
    run,
    prepared: { metadata: {} },
    ask: async () => {
      askCount += 1;
      return {
        decision: 'allow',
        answer: encodeLocationAttentionAnswer({
          precision: 'precise',
          label: 'Shanghai Xuhui',
          latitude: 31.1882,
          longitude: 121.4368,
          accuracyMeters: 12,
          capturedAt: '2026-12-02T08:01:00.000Z',
        }),
      };
    },
  } as unknown as Execution;

  // City request short-circuits using attached city snapshot.
  const cityRes = await executeRequestUserLocation({
    store,
    execution,
    input: { reason: 'Check local weather', preferredPrecision: 'city' },
    intent: () => {},
  });
  assert.equal(cityRes.status, 'shared');
  assert.equal(cityRes.source, 'attached');
  assert.equal(cityRes.label, 'Shanghai Xuhui');
  assert.equal(cityRes.privacyNote, LOCATION_PRIVACY_NOTE);
  assert.equal(askCount, 0);

  // Precise request prompts because attached location is only city-level.
  const preciseRes = await executeRequestUserLocation({
    store,
    execution,
    input: { reason: 'Walking route to nearest cafe', preferredPrecision: 'precise' },
    intent: () => {},
  });
  assert.equal(preciseRes.status, 'shared');
  assert.equal(preciseRes.source, 'device');
  assert.equal(preciseRes.latitude, 31.1882);
  assert.equal(askCount, 1);

  clearEphemeralRunClientContext(run.id);
  assert.equal(getEphemeralRunClientContext(run.id), undefined);
});

test('request_user_location rejects shared sessions, group chats, external IM channels, and supports manual desktop fallback', async () => {
  const store = createMemoryStore();
  store.put('bot_sessions', { id: 'sess-shared', version: 1, botId: 'bot-1', visibility: 'shared' });
  store.put('bot_sessions', { id: 'sess-private', version: 1, botId: 'bot-1', visibility: 'private' });

  const sharedExec = {
    run: makeBotRun({ id: 'run-shared', sessionId: 'sess-shared' }),
    ask: async () => ({ decision: 'allow', answer: 'Shanghai' }),
  } as unknown as Execution;
  await assert.rejects(
    () => executeRequestUserLocation({ store, execution: sharedExec, input: { reason: 'Weather' }, intent: () => {} }),
    (err: { code?: string }) => err.code === 'TOOL_NOT_AVAILABLE',
  );

  const channelExec = {
    run: makeBotRun({
      id: 'run-channel',
      sessionId: 'sess-private',
      origin: { kind: 'channel', chatType: 'direct' },
    }),
    ask: async () => ({ decision: 'allow', answer: 'Shanghai' }),
  } as unknown as Execution;
  await assert.rejects(
    () => executeRequestUserLocation({ store, execution: channelExec, input: { reason: 'Weather' }, intent: () => {} }),
    (err: { code?: string }) => err.code === 'TOOL_NOT_AVAILABLE',
  );

  // Desktop manual fallback text resolves cleanly as city-level manual share.
  const desktopExec = {
    run: makeBotRun({
      id: 'run-desktop',
      sessionId: 'sess-private',
      origin: { kind: 'desktop', principalId: 'owner' },
    }),
    ask: async () => ({ decision: 'allow', answer: 'Hangzhou West Lake' }),
  } as unknown as Execution;
  const manualRes = await executeRequestUserLocation({
    store,
    execution: desktopExec,
    input: { reason: 'Local weather' },
    intent: () => {},
  });
  assert.equal(manualRes.status, 'shared');
  assert.equal(manualRes.source, 'manual');
  assert.equal(manualRes.precision, 'city');
  assert.equal(manualRes.label, 'Hangzhou West Lake');
});

test('ephemeralPrivacy redacts attention_responses and SEC-03 requesterOnly blocks even the host Owner from answering a member location card', async () => {
  const store = createMemoryStore();
  const now = () => Date.now();
  const aclStore = createRemoteAclStore(store, now);
  const member = aclStore.savePrincipal({
    displayName: 'Member A',
    preset: 'family',
    bots: { grants: { 'bot-1': 'chat_isolated' } },
  });
  store.put('bots', { id: 'bot-1', version: 1, name: 'Helper' });
  store.put('bot_sessions', {
    id: 'sess-member',
    version: 1,
    botId: 'bot-1',
    ownerPrincipalId: member.id,
    visibility: 'private',
  });

  const memberRun = makeBotRun({
    id: 'run-member-loc',
    sessionId: 'sess-member',
    origin: { kind: 'remote_mobile', principalId: member.id },
  });
  store.put('runs', memberRun);

  const attention = createAttention(store, (id) => store.get<Run>('runs', id), now);
  const abort = new AbortController();

  const pendingPromise = attention.ask(
    memberRun,
    'input',
    {
      type: DEVICE_LOCATION_REQUEST_TYPE,
      toolName: 'request_user_location',
      reason: 'Nearby transit',
      question: 'Nearby transit',
      ephemeralPrivacy: true,
      requesterOnly: true,
    },
    abort.signal,
  );

  const created = store.list<Item & { runId: string; kind: string; details: Data }>('attention_requests')[0]!;
  assert.ok(created);

  const enforcer = createRemoteAclEnforcer({ store, aclStore, now });
  const ownerPolicy = aclStore.resolvePolicy('owner');
  const memberPolicy = aclStore.resolvePolicy(member.id);

  // SEC-03: Owner must NOT see or respond to member's requesterOnly location request!
  assert.equal(
    enforcer.decorateAttentionForPolicy(ownerPolicy, created as unknown as Record<string, unknown>),
    undefined,
  );
  assert.ok(enforcer.decorateAttentionForPolicy(memberPolicy, created as unknown as Record<string, unknown>));

  const ownerRespondCheck = enforcer.authorizeRpc(ownerPolicy, 'attention.respond', {
    attentionId: created.id,
    decision: 'allow',
  });
  assert.equal(ownerRespondCheck.allowed, false);
  assert.equal(ownerRespondCheck.code, 'ACL_FORBIDDEN');

  // Direct local desktop call (defaulting to owner) is also rejected by attention.ts.
  assert.throws(
    () =>
      attention.handlers['attention.respond']!({
        attentionId: created.id,
        requestId: 'req-owner-attempt',
        expectedVersion: 1,
        decision: 'allow',
        answer: 'Owner City',
      }),
    (err: { code?: string }) => err.code === 'ACL_FORBIDDEN',
  );

  // Member responds with precise coordinates -> resolved in memory, redacted in SQLite!
  const encodedAnswer = encodeLocationAttentionAnswer({
    precision: 'precise',
    label: 'Secret Street 42',
    latitude: 31.2304,
    longitude: 121.4737,
    accuracyMeters: 10,
    capturedAt: '2026-12-02T08:05:00.000Z',
  });
  assert.ok(decodeLocationAttentionAnswer(encodedAnswer));

  attention.handlers['attention.respond']!({
    attentionId: created.id,
    requestId: 'req-member-answer',
    expectedVersion: 1,
    decision: 'allow',
    answer: encodedAnswer,
    origin: { kind: 'remote_mobile', principalId: member.id },
  });

  const resolved = await pendingPromise;
  assert.equal(resolved.decision, 'allow');
  assert.equal(resolved.answer, encodedAnswer);

  // Verify SQLite attention_responses NEVER contains coordinates or location label!
  const persistedResponses = store.list<Item & { redacted?: boolean; answer?: string }>('attention_responses');
  assert.equal(persistedResponses.length, 1);
  assert.equal(persistedResponses[0]!.redacted, true);
  assert.equal(persistedResponses[0]!.answer, undefined);
  assert.equal(JSON.stringify(persistedResponses).includes('31.2304'), false);
  assert.equal(JSON.stringify(persistedResponses).includes('Secret Street'), false);

  // Idempotent retry on redacted location response must succeed without REQUEST_CONFLICT.
  const retryResult = attention.handlers['attention.respond']!({
    attentionId: created.id,
    requestId: 'req-member-answer',
    expectedVersion: 1,
    decision: 'allow',
    answer: encodedAnswer,
    origin: { kind: 'remote_mobile', principalId: member.id },
  }) as { id: string; version: number };
  assert.equal(retryResult.id, created.id);
});

test('RemoteGateway advertises mobile native capabilities, strips invalid/desktop clientContext, and forwards valid mobile context', async () => {
  const store = createMemoryStore();
  let forwardedInput: Data | undefined;
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.2',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (_action, input) => {
      forwardedInput = input;
      return { ok: true, value: { sessionId: 's1', messageId: 'm1', runId: 'r1' } };
    },
  });

  const replies: unknown[] = [];
  await gateway.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios', clientKind: 'mobile' },
    {
      kind: 'session.hello',
      protocolVersion: 1,
      appVersion: '0.1.2',
      allowlistHash: 'any',
      capabilities: [MOBILE_CONTEXT_CAPABILITY, MOBILE_DEVICE_HANDOFF_CAPABILITY],
    },
    (msg) => replies.push(msg),
  );
  const ready = replies[0] as { kind: string; capabilities: string[] };
  assert.equal(ready.kind, 'session.ready');
  assert.equal(ready.capabilities.includes(MOBILE_CONTEXT_CAPABILITY), true);
  assert.equal(ready.capabilities.includes(MOBILE_DEVICE_HANDOFF_CAPABILITY), true);

  // Mobile client with city location -> latitude stripped before reaching host handler.
  await gateway.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios', clientKind: 'mobile' },
    {
      kind: 'rpc.invoke',
      id: 'rpc-1',
      action: 'conversations.send',
      input: {
        botId: 'bot-1',
        requestId: 'req-1',
        text: 'Weather?',
        clientContext: {
          source: 'mobile',
          platform: 'ios',
          timezone: 'Asia/Shanghai',
          locale: 'zh-CN',
          location: {
            precision: 'city',
            label: 'Shanghai',
            latitude: 31.2,
            longitude: 121.4,
            capturedAt: '2026-12-02T08:00:00.000Z',
          },
        },
      },
    },
    () => {},
  );
  assert.ok(forwardedInput?.clientContext);
  const ctx = forwardedInput.clientContext as { location?: Record<string, unknown> };
  assert.equal(ctx.location?.label, 'Shanghai');
  assert.equal('latitude' in (ctx.location ?? {}), false);

  // Desktop remote client -> clientContext stripped unconditionally.
  forwardedInput = undefined;
  await gateway.handleMessage(
    { deviceId: 'dev-mac', deviceName: 'MacBook', platform: 'macos', clientKind: 'desktop' },
    {
      kind: 'rpc.invoke',
      id: 'rpc-2',
      action: 'conversations.send',
      input: {
        botId: 'bot-1',
        requestId: 'req-2',
        text: 'Hi',
        clientContext: {
          source: 'mobile',
          platform: 'ios',
          timezone: 'UTC',
          locale: 'en-US',
        },
      },
    },
    () => {},
  );
  const forwardedDesktop = forwardedInput as Data | undefined;
  assert.equal(forwardedDesktop?.clientContext, undefined);
});

test('buildOpenMapsActionForLocation strips coordinates in city mode and preserves bounded coordinates for precise navigation', () => {
  const cityAction = buildOpenMapsActionForLocation({
    precision: 'city',
    label: 'Shanghai Xuhui',
    latitude: 31.1882,
    longitude: 121.4368,
    capturedAt: '2026-12-15T08:00:00.000Z',
  });
  assert.ok(cityAction);
  assert.equal(cityAction.kind, 'open_maps');
  assert.equal(cityAction.query, 'Shanghai Xuhui');
  assert.equal('latitude' in cityAction, false);
  assert.equal('longitude' in cityAction, false);
  assert.equal(buildSafeMapsUrl(cityAction, 'ios'), 'maps://?q=Shanghai%20Xuhui');
  assert.equal(buildSafeMapsUrl(cityAction, 'web'), 'https://maps.apple.com/?q=Shanghai%20Xuhui');

  const preciseAction = buildOpenMapsActionForLocation({
    precision: 'precise',
    label: 'Shanghai Xuhui',
    latitude: 31.1882,
    longitude: 121.4368,
    accuracyMeters: 12,
    capturedAt: '2026-12-15T08:00:00.000Z',
  });
  assert.ok(preciseAction);
  assert.equal(preciseAction.latitude, 31.1882);
  assert.equal(preciseAction.longitude, 121.4368);
  assert.equal(buildSafeMapsUrl(preciseAction, 'ios'), 'maps://?q=Shanghai%20Xuhui&ll=31.1882,121.4368');
  assert.equal(buildSafeMapsUrl(preciseAction, 'android'), 'geo:31.1882,121.4368?q=31.1882,121.4368(Shanghai%20Xuhui)');
  assert.equal(
    buildSafeMapsUrl(preciseAction, 'web'),
    'https://maps.apple.com/?q=Shanghai%20Xuhui&ll=31.1882,121.4368',
  );
});

test('request_user_location short-circuits from persisted private message location on retry when ephemeral context was evicted', async () => {
  const store = createMemoryStore();
  store.put('bot_sessions', { id: 'sess-retry', version: 1, botId: 'bot-1', visibility: 'private' });
  store.put('messages', {
    id: 'msg-retry-1',
    botId: 'bot-1',
    sessionId: 'sess-retry',
    seq: 1,
    role: 'user',
    text: 'Nearest cafe',
    createdAt: Date.now(),
    location: {
      precision: 'precise',
      label: 'Shanghai Xuhui',
      latitude: 31.1882,
      longitude: 121.4368,
      accuracyMeters: 15,
      capturedAt: '2026-12-15T08:00:00.000Z',
    },
  });
  const run = makeBotRun({
    id: 'run-retry-persisted-loc',
    sessionId: 'sess-retry',
    request: {
      requestId: 'req-retry-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-retry' },
      input: { text: 'Nearest cafe', messageId: 'msg-retry-1' },
      origin: { kind: 'remote_mobile', principalId: 'owner' },
    },
  });
  let askCount = 0;
  const execution = {
    run,
    prepared: { metadata: {} },
    ask: async () => {
      askCount += 1;
      return { decision: 'deny' };
    },
  } as unknown as Execution;

  const res = await executeRequestUserLocation({
    store,
    execution,
    input: { reason: 'Nearest cafe', preferredPrecision: 'precise' },
    intent: () => {},
  });
  assert.equal(res.status, 'shared');
  assert.equal(res.source, 'attached');
  assert.equal(res.latitude, 31.1882);
  assert.equal(askCount, 0);

  // Defense-in-depth: mismatched sessionId/botId on input.messageId must NEVER reuse another session's location.
  store.put('bot_sessions', { id: 'sess-other', version: 1, botId: 'bot-1', visibility: 'private' });
  const crossSessionRun = makeBotRun({
    id: 'run-cross-session-loc',
    sessionId: 'sess-other',
    request: {
      requestId: 'req-cross-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-other' },
      input: { text: 'Nearest cafe', messageId: 'msg-retry-1' },
      origin: { kind: 'remote_mobile', principalId: 'owner' },
    },
  });
  let crossAskCount = 0;
  const crossExec = {
    run: crossSessionRun,
    prepared: { metadata: {} },
    ask: async () => {
      crossAskCount += 1;
      return { decision: 'deny' };
    },
  } as unknown as Execution;
  const crossRes = await executeRequestUserLocation({
    store,
    execution: crossExec,
    input: { reason: 'Nearest cafe', preferredPrecision: 'precise' },
    intent: () => {},
  });
  assert.equal(crossRes.status, 'declined');
  assert.equal(crossAskCount, 1);
});
