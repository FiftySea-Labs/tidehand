import assert from 'node:assert/strict';
import test from 'node:test';
import type { Data, Item, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createChannels } from './index';
import { FeishuChannelDriver } from './feishu';
import { ChannelProgressStream } from './progress-stream';
import { SameOriginOutboundGuard } from './same-origin-guard';
import { TelegramChannelDriver } from './telegram';
import type {
  ApprovalCardSpec,
  ChannelDriver,
  ChannelDriverCallbacks,
  ChannelReactionKind,
  ChannelRecord,
  ProgressPostHandle,
} from './types';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let m = tables.get(table);
    if (!m) {
      m = new Map();
      tables.set(table, m);
    }
    return m;
  };
  return {
    get: (table: string, id: string) => ensure(table).get(id) as never,
    list: (table: string) => [...ensure(table).values()] as never,
    put: (table: string, item: Item) => {
      ensure(table).set(item.id, item);
      return item as never;
    },
    remove: (table: string, id: string) => {
      ensure(table).delete(id);
    },
    transaction: <T>(write: () => T) => write(),
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    get: async (ref: string) => map.get(ref),
    set: async (ref: string, value: string) => {
      map.set(ref, value);
    },
    remove: async (ref: string) => {
      map.delete(ref);
    },
  };
}

function makeFakeRun(id: string, text = ''): Run {
  return {
    id,
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      origin: { kind: 'channel', channelId: 'ch-1', chatId: 'chat-1' },
    },
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now(),
    text,
  };
}

class RecordingProgressDriver implements ChannelDriver {
  readonly supportsStreamingEdit = true;
  readonly supportsStopButton = true;
  readonly supportsReactions = true;

  callbacks?: ChannelDriverCallbacks;
  readonly reactionsAdded: Array<{ chatId: string; messageId: string; kind: ChannelReactionKind }> = [];
  readonly reactionsRemoved: Array<{ chatId: string; messageId: string; kind: 'seen' }> = [];
  readonly progressCreates: Array<{ chatId: string; text: string; stopToken?: string }> = [];
  readonly progressUpdates: Array<{
    chatId: string;
    handle: ProgressPostHandle;
    text: string;
    stopToken?: string;
    final?: boolean;
  }> = [];
  readonly textsSent: Array<{ chatId: string; text: string }> = [];
  editDelayMs = 0;

  async start(_creds: Record<string, string>, _cfg: Record<string, unknown>, callbacks: ChannelDriverCallbacks) {
    this.callbacks = callbacks;
    callbacks.onStatus('connected');
    return { botIdentity: { id: 'bot-rec', name: 'Recorder' } };
  }

  async stop() {}

  async sendText(chatId: string, text: string) {
    this.textsSent.push({ chatId, text });
    return { messageId: `txt-${this.textsSent.length}` };
  }

  async sendApprovalCard(_chatId: string, _spec: ApprovalCardSpec) {
    return { messageId: 'app-1' };
  }

  async addReaction(chatId: string, messageId: string, kind: ChannelReactionKind) {
    this.reactionsAdded.push({ chatId, messageId, kind });
  }

  async removeReaction(chatId: string, messageId: string, kind: 'seen') {
    this.reactionsRemoved.push({ chatId, messageId, kind });
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    this.progressCreates.push({ chatId, text, stopToken: options?.stopToken });
    return { messageId: `prog-${this.progressCreates.length}` };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean },
  ): Promise<void> {
    if (this.editDelayMs > 0 && !options?.final) {
      await new Promise((r) => setTimeout(r, this.editDelayMs));
    }
    this.progressUpdates.push({
      chatId,
      handle,
      text,
      stopToken: options?.stopToken,
      final: options?.final,
    });
  }
}

test('ChannelProgressStream debounces sub-debounce replies with zero progress-post flicker', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  const driver = new RecordingProgressDriver();
  const stream = new ChannelProgressStream({
    store,
    getDriver: () => driver,
    getChannel: () => ({ id: 'ch-1', ownerUserId: 'owner-1' }) as ChannelRecord,
    redactForChannel: (_ch, text) => text,
    sameOriginGuard: guard,
    onAuthorizedStop: () => {},
    debounceMs: 200,
  });

  guard.trackRun('sess-1', 'run-fast');
  stream.registerRun({
    runId: 'run-fast',
    channelId: 'ch-1',
    platform: 'slack',
    chatId: 'C1',
    inboundMessageId: 'in-1',
    requesterId: 'owner-1',
    ownerUserId: 'owner-1',
    alreadyStarted: true,
  });

  // Finalize well before 200ms debounce
  const res = await stream.finalizeRun({
    runId: 'run-fast',
    driver,
    finalText: 'Instant answer',
    outcome: 'done',
    canDeliver: true,
    sendOverflowText: async () => {},
  });

  assert.equal(res.deliveredText, false);
  assert.equal(driver.progressCreates.length, 0);
  assert.deepEqual(
    driver.reactionsAdded.map((r) => r.kind),
    ['seen', 'done'],
  );
  assert.equal(driver.reactionsRemoved.length, 1);
  stream.close();
});

test('ChannelProgressStream redacts intermediate edits and serializes finalize after slow in-flight edit', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  const driver = new RecordingProgressDriver();
  driver.editDelayMs = 45;

  const stream = new ChannelProgressStream({
    store,
    getDriver: () => driver,
    getChannel: () => ({ id: 'ch-1', ownerUserId: 'owner-1' }) as ChannelRecord,
    redactForChannel: (_ch, text) => text.replaceAll('SUPER_SECRET_TOKEN', '[REDACTED]'),
    sameOriginGuard: guard,
    onAuthorizedStop: () => {},
    debounceMs: 5,
    platformThrottleMs: { slack: 5 },
  });

  guard.trackRun('sess-1', 'run-serial');
  stream.registerRun({
    runId: 'run-serial',
    channelId: 'ch-1',
    platform: 'slack',
    chatId: 'C1',
    inboundMessageId: 'in-2',
    requesterId: 'owner-1',
    ownerUserId: 'owner-1',
    alreadyStarted: true,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(driver.progressCreates.length, 1);
  assert.equal(store.list(STORE_TABLES.channel_status_posts).length, 1);

  // Emit a delta containing a secret -> triggers slow in-flight edit
  const run = makeFakeRun('run-serial', 'Checking SUPER_SECRET_TOKEN in config');
  stream.onRunEvent({ runId: 'run-serial', seq: 2, type: 'delta', payload: { text: run.text } }, run);

  // Wait just enough for throttled edit to start (still in-flight for 45ms)
  await new Promise((r) => setTimeout(r, 15));

  // Immediately finalize while intermediate edit is still in-flight!
  const finalized = await stream.finalizeRun({
    runId: 'run-serial',
    driver,
    finalText: 'Final clean answer',
    outcome: 'done',
    canDeliver: true,
    sendOverflowText: async () => {},
  });

  assert.equal(finalized.deliveredText, true);
  assert.ok(driver.progressUpdates.length >= 2);
  // Every intermediate edit MUST be redacted
  for (const upd of driver.progressUpdates) {
    assert.ok(!upd.text.includes('SUPER_SECRET_TOKEN'), 'Intermediate progress edit must never leak raw secrets');
  }
  // Final edit MUST be strictly last (never overwritten by an older in-flight edit!)
  const lastUpdate = driver.progressUpdates.at(-1);
  assert.equal(lastUpdate?.final, true);
  assert.equal(lastUpdate?.text, 'Final clean answer');
  assert.equal(lastUpdate?.stopToken, undefined);
  // Persisted status post row cleaned up
  assert.equal(store.list(STORE_TABLES.channel_status_posts).length, 0);
  stream.close();
});

test('ChannelProgressStream enforces strict requester/owner Stop authorization and Same-Origin takeover abort', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  const driver = new RecordingProgressDriver();
  const cancelledRuns: string[] = [];

  const stream = new ChannelProgressStream({
    store,
    getDriver: () => driver,
    getChannel: () => ({ id: 'ch-1', ownerUserId: 'owner-1' }) as ChannelRecord,
    redactForChannel: (_ch, text) => text,
    sameOriginGuard: guard,
    onAuthorizedStop: (runId) => cancelledRuns.push(runId),
    debounceMs: 5,
  });

  guard.trackRun('sess-1', 'run-stop');
  const { stopToken } = stream.registerRun({
    runId: 'run-stop',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'in-3',
    requesterId: 'guest-1',
    ownerUserId: 'owner-1',
    alreadyStarted: true,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(driver.progressCreates.length, 1);

  // 1. Unauthorized bystander is rejected with ephemeral notice
  const ephemerals: string[] = [];
  const rejected = await stream.handleStopAction({
    channelId: 'ch-1',
    platform: 'discord',
    stopToken,
    operatorUserId: 'stranger-99',
    chatId: 'C1',
    respondEphemeral: (msg) => {
      ephemerals.push(msg);
    },
  });
  assert.equal(rejected.authorized, false);
  assert.equal(rejected.reason, 'unauthorized');
  assert.equal(cancelledRuns.length, 0);
  assert.ok(ephemerals[0]?.includes('Only the requester or channel owner'));

  // 2. Channel owner is authorized to stop a guest's run
  const allowed = await stream.handleStopAction({
    channelId: 'ch-1',
    platform: 'discord',
    stopToken,
    operatorUserId: 'owner-1',
    chatId: 'C1',
    respondEphemeral: (msg) => {
      ephemerals.push(msg);
    },
  });
  assert.equal(allowed.authorized, true);
  assert.deepEqual(cancelledRuns, ['run-stop']);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Stopped.');
  assert.equal(driver.progressUpdates.at(-1)?.final, true);
  assert.equal(store.list(STORE_TABLES.channel_status_posts).length, 0);

  // 3. Same-Origin takeover suppresses IM progress updates
  guard.trackRun('sess-2', 'run-takeover');
  stream.registerRun({
    runId: 'run-takeover',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'C2',
    inboundMessageId: 'in-4',
    requesterId: 'owner-1',
    ownerUserId: 'owner-1',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 20));
  const revoked = guard.revokeSession('sess-2');
  stream.onRunsRevoked(revoked);
  await new Promise((r) => setTimeout(r, 10));

  const countBefore = driver.progressUpdates.length;
  stream.onRunEvent(
    { runId: 'run-takeover', seq: 2, type: 'delta', payload: { text: 'Private desktop text' } },
    makeFakeRun('run-takeover', 'Private desktop text'),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(driver.progressUpdates.length, countBefore);
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Continued in TideHand.');
  assert.equal(driver.progressUpdates.at(-1)?.final, true);
  stream.close();
});

test('ChannelProgressStream sweeps orphaned SQLite status posts on channel startup', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  const driver = new RecordingProgressDriver();

  // Simulate an orphaned status post left behind after a crash
  store.put(STORE_TABLES.channel_status_posts, {
    id: 'ch-1:crashed-run-1',
    channelId: 'ch-1',
    platform: 'slack',
    chatId: 'C_CRASH',
    runId: 'crashed-run-1',
    messageId: '1700.999',
    createdAt: Date.now() - 60_000,
  });

  const stream = new ChannelProgressStream({
    store,
    getDriver: () => driver,
    getChannel: () => ({ id: 'ch-1', ownerUserId: 'owner-1' }) as ChannelRecord,
    redactForChannel: (_ch, text) => text,
    sameOriginGuard: guard,
    onAuthorizedStop: () => {},
  });

  const swept = await stream.sweepOrphanedPosts('ch-1', driver);
  assert.equal(swept, 1);
  assert.equal(driver.progressUpdates.length, 1);
  assert.equal(driver.progressUpdates[0]?.chatId, 'C_CRASH');
  assert.equal(driver.progressUpdates[0]?.handle.messageId, '1700.999');
  assert.equal(driver.progressUpdates[0]?.text, 'Interrupted.');
  assert.equal(driver.progressUpdates[0]?.final, true);
  assert.equal(store.list(STORE_TABLES.channel_status_posts).length, 0);
  stream.close();
});

test('createChannels accepts dual-mode credentials (Slack appToken, DingTalk Stream, WeCom WS) and sweeps orphans on start', async () => {
  const store = createMemoryStore();
  const secrets = createMemorySecrets();
  const drivers = new Map<string, RecordingProgressDriver>();

  const channels = createChannels(
    store,
    {
      get: () => undefined,
      wait: async () => makeFakeRun('r1', 'ok'),
      cancel: (id: string) => makeFakeRun(id, ''),
    } as unknown as Runs,
    secrets,
    {
      submitBotMessage: () => ({ runId: 'r1', sessionId: 's1', messageId: 'm1' }),
      respondAttention: () => ({}),
      getAttention: () => undefined,
    },
    (ch) => {
      const d = new RecordingProgressDriver();
      drivers.set(ch.id, d);
      return d;
    },
    { progressDebounceMs: 5 },
  );

  // Slack with optional appToken
  const slack = (await channels.handlers['channels.save']({
    platform: 'slack',
    name: 'Team Slack',
    credentials: { botToken: 'xoxb-12345678', appToken: 'xapp-12345678' },
  })) as Data & { secretNames: string[] };
  assert.deepEqual(slack.secretNames.sort(), ['appToken', 'botToken']);

  // DingTalk Stream mode
  const dtStream = (await channels.handlers['channels.save']({
    platform: 'dingtalk',
    name: 'DT Stream',
    credentials: { clientId: 'ding-key', clientSecret: 'ding-sec' },
  })) as Data & { secretNames: string[] };
  assert.deepEqual(dtStream.secretNames.sort(), ['clientId', 'clientSecret']);

  // DingTalk Legacy Webhook mode still works
  const dtWebhook = (await channels.handlers['channels.save']({
    platform: 'dingtalk',
    name: 'DT Webhook',
    credentials: { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc' },
  })) as Data & { secretNames: string[] };
  assert.deepEqual(dtWebhook.secretNames, ['webhookUrl']);

  // WeCom AI Bot WS mode
  const wcWs = (await channels.handlers['channels.save']({
    platform: 'wecom',
    name: 'WeCom AI Bot',
    credentials: { botId: 'aibot-1', secret: 'wc-sec' },
  })) as Data & { secretNames: string[] };
  assert.deepEqual(wcWs.secretNames.sort(), ['botId', 'secret']);

  // Seed orphan post for Slack channel and reconnect -> automatically swept
  store.put(STORE_TABLES.channel_status_posts, {
    id: `${slack.id}:orphan-1`,
    channelId: String(slack.id),
    platform: 'slack',
    chatId: 'D_ORPHAN',
    runId: 'orphan-1',
    messageId: '1700.555',
    createdAt: Date.now() - 10_000,
  });
  await channels.handlers['channels.reconnect']({ id: slack.id, expectedVersion: slack.version });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.list(STORE_TABLES.channel_status_posts).length, 0);
  const slackDriver = drivers.get(String(slack.id));
  assert.ok(slackDriver?.progressUpdates.some((u) => u.text === 'Interrupted.' && u.final === true));

  await channels.close();
});

test('TelegramChannelDriver supports progress posts, stop callback_query, and reactions', async () => {
  const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let pollCount = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = url.split('/').pop() ?? '';
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    apiCalls.push({ method, body });
    if (method === 'getMe') {
      return new Response(JSON.stringify({ ok: true, result: { id: 777, username: 'tidebot', first_name: 'Tide' } }));
    }
    if (method === 'getUpdates') {
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 100,
                callback_query: {
                  id: 'cq-stop-1',
                  from: { id: 42 },
                  message: { message_id: 55, chat: { id: 9001, type: 'private' } },
                  data: 'stop:tok_abcdef123456',
                },
              },
            ],
          }),
        );
      }
      await new Promise((r) => setTimeout(r, 40));
      return new Response(JSON.stringify({ ok: true, result: [] }));
    }
    if (method === 'sendMessage') {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }));
    }
    return new Response(JSON.stringify({ ok: true, result: true }));
  };

  const stops: Array<{ stopToken: string; operatorUserId: string }> = [];
  const driver = new TelegramChannelDriver('ch-tg-prog', { fetchImpl: mockFetch, pollTimeoutSec: 1 });
  await driver.start(
    { botToken: '123:abc' },
    {},
    {
      onStatus: () => {},
      onMessage: () => {},
      onAction: () => {},
      onStopAction: async (action) => {
        stops.push({ stopToken: action.stopToken, operatorUserId: action.operatorUserId });
        await action.respondEphemeral?.('Stopping task…');
      },
    },
  );
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(stops.length, 1);
  assert.equal(stops[0]?.stopToken, 'tok_abcdef123456');
  assert.equal(stops[0]?.operatorUserId, '42');
  assert.ok(apiCalls.some((c) => c.method === 'answerCallbackQuery' && c.body.text === 'Stopping task…'));

  const handle = await driver.createProgressPost('9001', 'Working…', { stopToken: 'tok_abcdef123456' });
  assert.equal(handle.messageId, '55');
  await driver.updateProgressPost('9001', handle, 'Final answer', { final: true });
  await driver.addReaction('9001', '55', 'seen');
  await driver.removeReaction('9001', '55', 'seen');
  assert.ok(apiCalls.some((c) => c.method === 'editMessageText' && c.body.text === 'Final answer'));
  assert.ok(apiCalls.some((c) => c.method === 'setMessageReaction'));

  await driver.stop();
});

test('FeishuChannelDriver supports progress card create/patch, stop card callback, and reactions', async () => {
  const requests: Array<{ method: string; url: string }> = [];
  const patches: Array<{ messageId: string; content: string }> = [];
  let capturedDispatcher: { invoke?: (payload: unknown) => Promise<unknown> } | undefined;

  const fakeClient = {
    request: async (opts: { method: string; url: string }) => {
      requests.push({ method: opts.method, url: opts.url });
      if (opts.url === '/open-apis/bot/v3/info') {
        return { code: 0, bot: { open_id: 'ou_bot', app_name: 'TideHand' } };
      }
      if (opts.method === 'POST' && opts.url.includes('/reactions')) {
        return { code: 0, data: { reaction_id: 'react_1' } };
      }
      return { code: 0 };
    },
    im: {
      v1: {
        message: {
          create: async () => ({ data: { message_id: 'om_prog_1' } }),
          reply: async () => ({ data: { message_id: 'om_prog_1' } }),
          patch: async (args: { path: { message_id: string }; data: { content: string } }) => {
            patches.push({ messageId: args.path.message_id, content: args.data.content });
            return { code: 0 };
          },
        },
      },
    },
  };

  const fakeWsClient = {
    start: async ({ eventDispatcher }: { eventDispatcher: { invoke?: (payload: unknown) => Promise<unknown> } }) => {
      capturedDispatcher = eventDispatcher;
    },
    close: () => {},
  };

  const stops: string[] = [];
  const driver = new FeishuChannelDriver('ch-fs-prog', {
    clientFactory: () => fakeClient as never,
    wsClientFactory: () => fakeWsClient as never,
  });

  await driver.start(
    { appId: 'cli_test', appSecret: 'sec_test' },
    { feishuDomain: 'feishu' },
    {
      onStatus: () => {},
      onMessage: () => {},
      onAction: () => {},
      onStopAction: (action) => {
        stops.push(action.stopToken);
        action.respondEphemeral?.('Stopping task…');
      },
    },
  );

  const handle = await driver.createProgressPost('oc_chat_1', 'Working…', { stopToken: 'fs_stop_12345678' });
  assert.equal(handle.messageId, 'om_prog_1');
  await driver.updateProgressPost('oc_chat_1', handle, 'All done', { final: true });
  assert.equal(patches.length, 1);
  assert.ok(patches[0]?.content.includes('All done'));
  assert.ok(!patches[0]?.content.includes('tidehand_stop'));

  await driver.addReaction('oc_chat_1', 'om_prog_1', 'seen');
  await driver.removeReaction('oc_chat_1', 'om_prog_1', 'seen');
  assert.ok(requests.some((r) => r.method === 'POST' && r.url.includes('/messages/om_prog_1/reactions')));
  assert.ok(requests.some((r) => r.method === 'DELETE' && r.url.includes('/reactions/react_1')));

  // Trigger card.action.trigger for Stop button
  const cardRes = await capturedDispatcher?.invoke?.({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_user_1' },
      context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_prog_1' },
      action: { value: { kind: 'tidehand_stop', stopToken: 'fs_stop_12345678' } },
    },
  });
  assert.deepEqual(stops, ['fs_stop_12345678']);
  assert.ok(JSON.stringify(cardRes).includes('Stopping task'));

  // Missing open_chat_id resolves chatId from progress card tracking (T3-P1-2)
  const resolvedChats: string[] = [];
  await driver.start(
    { appId: 'cli_test', appSecret: 'sec_test' },
    { feishuDomain: 'feishu' },
    {
      onStatus: () => {},
      onMessage: () => {},
      onAction: () => {},
      onStopAction: (action) => {
        resolvedChats.push(action.chatId);
        action.respondEphemeral?.('Stopping task…');
      },
    },
  );
  await driver.createProgressPost('oc_fallback_chat', 'Working…', { stopToken: 'fs_stop_fallback99' });
  await capturedDispatcher?.invoke?.({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_user_1' },
      context: { open_message_id: 'om_prog_1' },
      action: { value: { kind: 'tidehand_stop', stopToken: 'fs_stop_fallback99' } },
    },
  });
  assert.deepEqual(resolvedChats, ['oc_fallback_chat']);

  // P2-4: Finalizing without passing stopToken still cleans up stopTokenChats via tracked messageId -> stopToken
  await driver.updateProgressPost('oc_fallback_chat', { messageId: 'om_prog_1' }, 'Done', { final: true });
  resolvedChats.length = 0;
  await capturedDispatcher?.invoke?.({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_user_1' },
      context: { open_message_id: 'om_prog_1' },
      action: { value: { kind: 'tidehand_stop', stopToken: 'fs_stop_fallback99' } },
    },
  });
  assert.deepEqual(resolvedChats, [''], 'stopTokenChats must be cleaned up when progress card finalizes');

  await driver.stop();
});

test('ChannelProgressStream CR regressions (T3-P0-4, T3-P1-1, T3-P1-2, T3-P1-3, T3-P1-7): waiting/resumed, tool_start reset, thread Stop, fail-closed empty chatId, single takeover notice, releaseRun', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  const driver = new RecordingProgressDriver();
  const cancelled: string[] = [];

  const stream = new ChannelProgressStream({
    store,
    getDriver: () => driver,
    getChannel: () => ({ id: 'ch-1', ownerUserId: 'U_OWNER' }) as ChannelRecord,
    redactForChannel: (_id, text) => text,
    sameOriginGuard: guard,
    onAuthorizedStop: (runId) => cancelled.push(runId),
    debounceMs: 0,
    platformThrottleMs: { discord: 0 },
  });

  // 1. waiting/resumed events + tool_start clearing pre-tool narration (T3-P1-1)
  guard.trackRun('sess-1', 'run-tool');
  stream.registerRun({
    runId: 'run-tool',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'parent-chan',
    threadId: 'thread-chan',
    inboundMessageId: 'msg-1',
    requesterId: 'U_REQ',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 15));

  // Pre-tool narration
  stream.onRunEvent(
    { runId: 'run-tool', seq: 1, type: 'delta', payload: { text: 'Let me check that…' } },
    makeFakeRun('run-tool', 'Let me check that…'),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(driver.progressUpdates.at(-1)?.text.includes('Let me check that…'));

  // tool_start clears pre-tool narration so subsequent post-tool delta never concatenates onto it
  stream.onRunEvent(
    { runId: 'run-tool', seq: 2, type: 'tool_start', payload: { label: 'Read file' } },
    makeFakeRun('run-tool', ''),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Working… (Read file)');

  // Real runs.ts 'waiting' and 'resumed' events
  stream.onRunEvent(
    {
      runId: 'run-tool',
      seq: 3,
      type: 'waiting',
      payload: { kind: 'approval', status: 'waiting_approval', runStatus: 'waiting_approval' },
    },
    makeFakeRun('run-tool', ''),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Waiting for approval…');

  stream.onRunEvent(
    { runId: 'run-tool', seq: 4, type: 'resumed', payload: { status: 'running', runStatus: 'running' } },
    makeFakeRun('run-tool', ''),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Working… (Read file)');

  stream.onRunEvent(
    { runId: 'run-tool', seq: 5, type: 'tool_end', payload: { label: 'Read file' } },
    makeFakeRun('run-tool', ''),
  );
  stream.onRunEvent(
    { runId: 'run-tool', seq: 6, type: 'delta', payload: { text: 'Clean final answer.' } },
    makeFakeRun('run-tool', 'Clean final answer.'),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(driver.progressUpdates.at(-1)?.text, 'Clean final answer.');

  // 2. Fail-closed on empty chatId, and allow Discord threadId match (T3-P0-4, T3-P1-2)
  guard.trackRun('sess-2', 'run-thread');
  const { stopToken: threadStopTok } = stream.registerRun({
    runId: 'run-thread',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'parent-chan',
    threadId: 'thread-chan',
    inboundMessageId: 'msg-2',
    requesterId: 'U_REQ',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 15));

  const emptyChatStop = await stream.handleStopAction({
    channelId: 'ch-1',
    platform: 'discord',
    stopToken: threadStopTok,
    operatorUserId: 'U_REQ',
    chatId: '',
  });
  assert.equal(emptyChatStop.authorized, false);
  assert.equal(emptyChatStop.reason, 'expired');

  const threadChatStop = await stream.handleStopAction({
    channelId: 'ch-1',
    platform: 'discord',
    stopToken: threadStopTok,
    operatorUserId: 'U_REQ',
    chatId: 'thread-chan',
  });
  assert.equal(threadChatStop.authorized, true);
  assert.deepEqual(cancelled, ['run-thread']);

  // 3. abortForTakeover + finalizeRun emits 'Continued in TideHand.' ONLY ONCE (T3-P1-3)
  driver.progressUpdates.length = 0;
  guard.trackRun('sess-3', 'run-takeover');
  stream.registerRun({
    runId: 'run-takeover',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'msg-3',
    requesterId: 'U_REQ',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 15));
  stream.abortForTakeover('run-takeover');
  await stream.finalizeRun({
    runId: 'run-takeover',
    driver,
    finalText: 'Should be suppressed',
    outcome: 'done',
    canDeliver: false,
    sendOverflowText: async () => {},
  });
  const takeoverNotices = driver.progressUpdates.filter((u) => u.text === 'Continued in TideHand.');
  assert.equal(takeoverNotices.length, 1, 'must never emit duplicate Continued in TideHand. notices');

  // 4. releaseRun immediately frees state and stopToken (T3-P1-7)
  const { stopToken: relTok } = stream.registerRun({
    runId: 'run-rel',
    channelId: 'ch-1',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'msg-4',
    requesterId: 'U_REQ',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  stream.releaseRun('run-rel');
  const afterRel = await stream.handleStopAction({
    channelId: 'ch-1',
    platform: 'discord',
    stopToken: relTok,
    operatorUserId: 'U_REQ',
    chatId: 'C1',
  });
  assert.equal(afterRel.authorized, false);

  stream.close();
});

test('Track 3 CR2 (P2-3 & P2-4): slow createProgressPost racing with releaseRun/finalizeRun does not persist orphans, and clearOwner immediately revokes Stop authority', async () => {
  const store = createMemoryStore();
  const guard = new SameOriginOutboundGuard();
  let resolveCreateA!: (handle: ProgressPostHandle) => void;
  let resolveCreateB!: (handle: ProgressPostHandle) => void;
  let createIdx = 0;
  const slowDriver: ChannelDriver = {
    supportsStreamingEdit: true,
    supportsStopButton: true,
    start: async () => ({}),
    stop: async () => {},
    sendText: async () => ({}),
    sendApprovalCard: async () => ({}),
    createProgressPost: () =>
      new Promise<ProgressPostHandle>((resolve) => {
        createIdx += 1;
        if (createIdx === 1) resolveCreateA = resolve;
        else resolveCreateB = resolve;
      }),
    updateProgressPost: async () => {},
  };

  let liveChannelRecord: ChannelRecord = {
    id: 'ch-race',
    ownerUserId: 'U_OWNER',
  } as ChannelRecord;
  const cancelled: string[] = [];

  const stream = new ChannelProgressStream({
    store,
    getDriver: () => slowDriver,
    getChannel: () => liveChannelRecord,
    redactForChannel: (_id, text) => text,
    sameOriginGuard: guard,
    onAuthorizedStop: (runId) => cancelled.push(runId),
    debounceMs: 0,
  });

  // 1. P2-3a: createProgressPost resolves AFTER releaseRun() -> zero orphaned channel_status_posts rows
  guard.trackRun('sess-a', 'run-race-rel');
  stream.registerRun({
    runId: 'run-race-rel',
    channelId: 'ch-race',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'm-a',
    requesterId: 'U_GUEST',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 5));
  stream.releaseRun('run-race-rel');
  resolveCreateA({ messageId: 'late-post-1' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    store.list(STORE_TABLES.channel_status_posts).length,
    0,
    'late createProgressPost after releaseRun must never persist an orphaned status post',
  );

  // 2. P2-3b: createProgressPost resolves AFTER finalizeRun() started -> zero orphaned rows and finalize returns deliveredText:false
  guard.trackRun('sess-b', 'run-race-fin');
  stream.registerRun({
    runId: 'run-race-fin',
    channelId: 'ch-race',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'm-b',
    requesterId: 'U_GUEST',
    ownerUserId: 'U_OWNER',
    alreadyStarted: true,
  });
  await new Promise((r) => setTimeout(r, 5));
  const finPromise = stream.finalizeRun({
    runId: 'run-race-fin',
    driver: slowDriver,
    finalText: 'Final answer',
    outcome: 'done',
    canDeliver: true,
    sendOverflowText: async () => {},
  });
  resolveCreateB({ messageId: 'late-post-2' });
  const finRes = await finPromise;
  assert.equal(finRes.deliveredText, false);
  assert.equal(
    store.list(STORE_TABLES.channel_status_posts).length,
    0,
    'late createProgressPost after finalizeRun must never persist an orphaned status post',
  );

  // 3. P2-4: channels.clearOwner clears liveChannel.ownerUserId -> old owner immediately loses Stop authority on another user's run
  guard.trackRun('sess-c', 'run-clear-owner');
  const { stopToken } = stream.registerRun({
    runId: 'run-clear-owner',
    channelId: 'ch-race',
    platform: 'discord',
    chatId: 'C1',
    inboundMessageId: 'm-c',
    requesterId: 'U_GUEST',
    ownerUserId: 'U_OWNER',
    alreadyStarted: false,
  });
  liveChannelRecord = { ...liveChannelRecord, ownerUserId: undefined };
  const stopAfterClear = await stream.handleStopAction({
    channelId: 'ch-race',
    platform: 'discord',
    stopToken,
    operatorUserId: 'U_OWNER',
    chatId: 'C1',
  });
  assert.equal(stopAfterClear.authorized, false);
  assert.equal(stopAfterClear.reason, 'unauthorized');
  assert.deepEqual(cancelled, []);

  stream.close();
});
