import { equal, match, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Data, Item, Models, Run, Runs, Store } from '../../shared/host';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createChannels } from './index';
import { redactOutboundText } from './redact';
import { TelegramChannelDriver } from './telegram';
import type { ApprovalCardSpec, ChannelDriver, ChannelDriverCallbacks, ChannelRecord } from './types';

function createMemoryStoreAndSecrets() {
  let records = new Map<string, Map<string, Item>>();
  const secretBox = new Map<string, string>();
  const secrets: DomainSecrets = {
    async get(key) {
      return secretBox.get(key);
    },
    async set(key, value) {
      secretBox.set(key, value);
    },
    async remove(key) {
      secretBox.delete(key);
    },
  };
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
  return { store, secrets, secretBox };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('redactOutboundText strips tokens, headers, JWTs, URL passwords, and channel secrets', () => {
  const raw = [
    'api=sk-1234567890abcdefghijklmnop',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345',
    'url=https://user:s3cr3tpass@example.com/path',
    'secret=my-app-secret-value-999',
  ].join('\n');
  const redacted = redactOutboundText(raw, ['my-app-secret-value-999']);
  ok(!redacted.includes('sk-1234567890'));
  ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));
  ok(!redacted.includes('s3cr3tpass'));
  ok(!redacted.includes('my-app-secret-value-999'));
  match(redacted, /\[REDACTED\]/);
});

test('TelegramChannelDriver over loopback mock Bot API: DM TOFU, stranger drop, group @-mention, 429 retry, and 409 conflict', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  const pendingUpdates: Array<Record<string, unknown>> = [];
  const sentMessages: Array<{ chat_id: string; text: string; reply_to_message_id?: number }> = [];
  let forceNextGetUpdatesStatus: { status: number; body: Record<string, unknown> } | undefined;

  const mockApi = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data) : {};
    const method = (req.url ?? '').split('/').pop();

    if (method === 'getMe') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          result: { id: 99001, username: 'tidehand_test_bot', first_name: 'TideHand Test' },
        }),
      );
      return;
    }
    if (method === 'getUpdates') {
      if (forceNextGetUpdatesStatus) {
        const next = forceNextGetUpdatesStatus;
        forceNextGetUpdatesStatus = undefined;
        res.writeHead(next.status, { 'content-type': 'application/json' }).end(JSON.stringify(next.body));
        return;
      }
      const batch = pendingUpdates.splice(0, pendingUpdates.length);
      if (batch.length) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: [] }));
      }, 60);
      return;
    }
    if (method === 'sendMessage') {
      sentMessages.push({
        chat_id: String(body.chat_id),
        text: String(body.text),
        reply_to_message_id: typeof body.reply_to_message_id === 'number' ? body.reply_to_message_id : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          result: { message_id: 500 + sentMessages.length },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: true }));
  });

  await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const address = mockApi.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  const submitted: Array<{ botId: string; sessionKey: string; text: string; origin: Data }> = [];
  const runs: Runs = {
    start(request) {
      const run: Run = {
        id: randomUUID(),
        request,
        status: 'succeeded',
        lastSeq: 1,
        createdAt: Date.now(),
        text: `Reply to: ${request.requestId} sk-abcdefghijklmnopqrstuvwxyz123456`,
      };
      return store.put('runs', run);
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.get<Run>('runs', id)!;
    },
  };
  store.put('bots', { id: 'bot-1', version: 1, name: 'Ops BOT', archived: false });

  const channels = createChannels(
    store,
    runs,
    secrets,
    {
      submitBotMessage(params) {
        submitted.push({
          botId: params.botId,
          sessionKey: params.sessionKey,
          text: params.text,
          origin: params.origin,
        });
        const run = runs.start({
          requestId: params.requestId,
          executor: { kind: 'bot', id: params.botId },
          target: { sessionId: params.sessionKey },
          trigger: 'bot_message',
          origin: params.origin,
        });
        return { runId: run.id, sessionId: params.sessionKey, messageId: 'm1' };
      },
      respondAttention: () => undefined,
      getAttention: () => undefined,
    },
    (channel) => new TelegramChannelDriver(channel.id, { apiBaseUrl, pollTimeoutSec: 1 }),
  );

  try {
    const saved = (await channels.handlers['channels.save']!({
      platform: 'telegram',
      name: 'Personal Telegram',
      defaultBotId: 'bot-1',
      credentials: { botToken: '123456:TEST_TOKEN_SECRET_999' },
    })) as ChannelRecord;

    equal(saved.status, 'connected');
    equal(saved.botIdentity?.username, 'tidehand_test_bot');
    ok(!('secretRef' in saved));

    // 1. Owner DM triggers TOFU claim and receives redacted reply.
    pendingUpdates.push({
      update_id: 1,
      message: {
        message_id: 101,
        from: { id: 7001, first_name: 'Owner' },
        chat: { id: 7001, type: 'private' },
        text: 'Hello from owner',
      },
    });
    await waitFor(() => sentMessages.length >= 1);
    const afterTofu = (channels.handlers['channels.list']!({}) as ChannelRecord[])[0]!;
    equal(afterTofu.ownerUserId, '7001');
    equal(afterTofu.ownerDmChatId, '7001');
    equal(sentMessages[0]!.chat_id, '7001');
    ok(!sentMessages[0]!.text.includes('sk-abcdef'));
    match(sentMessages[0]!.text, /\[REDACTED\]/);

    // 2. Stranger DM is silently dropped.
    pendingUpdates.push({
      update_id: 2,
      message: {
        message_id: 102,
        from: { id: 8888, first_name: 'Stranger' },
        chat: { id: 8888, type: 'private' },
        text: 'Unauthorized DM',
      },
    });

    // 3. Group message without @mention is dropped; with @mention is routed and replies quoting message_id.
    pendingUpdates.push(
      {
        update_id: 3,
        message: {
          message_id: 103,
          from: { id: 9001, first_name: 'Teammate' },
          chat: { id: -5001, type: 'supergroup', title: 'Team' },
          text: 'Casual chatter without mentioning bot',
        },
      },
      {
        update_id: 4,
        message: {
          message_id: 104,
          from: { id: 9001, first_name: 'Teammate' },
          chat: { id: -5001, type: 'supergroup', title: 'Team' },
          text: '@tidehand_test_bot summarize status',
        },
      },
    );

    await waitFor(() => sentMessages.length >= 2);
    equal(submitted.length, 2);
    equal(submitted[1]!.text, 'summarize status');
    equal(submitted[1]!.origin.chatType, 'group');
    equal(sentMessages[1]!.chat_id, '-5001');
    equal(sentMessages[1]!.reply_to_message_id, 104);

    // 4. 429 rate limit recovers and processes subsequent update.
    forceNextGetUpdatesStatus = {
      status: 429,
      body: { ok: false, error_code: 429, parameters: { retry_after: 0.05 } },
    };
    pendingUpdates.push({
      update_id: 5,
      message: {
        message_id: 105,
        from: { id: 7001, first_name: 'Owner' },
        chat: { id: 7001, type: 'private' },
        text: 'After rate limit',
      },
    });
    await waitFor(() => sentMessages.length >= 3);

    // 5. 409 conflict stops polling and reports conflict status cleanly.
    forceNextGetUpdatesStatus = { status: 409, body: { ok: false, error_code: 409, description: 'Conflict' } };
    await waitFor(() => (channels.handlers['channels.list']!({}) as ChannelRecord[])[0]?.status === 'conflict');
    const conflicted = (channels.handlers['channels.list']!({}) as ChannelRecord[])[0]!;
    equal(conflicted.errorCode, 'CHANNEL_CONFLICT');
  } finally {
    await channels.close();
    await new Promise<void>((resolve) => mockApi.close(() => resolve()));
  }
});

test('Group anti-injection, F10 owner-DM-only approval routing, atomic settlement, and F15/F19 push redaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-channels-p1-'));
  const store = openWorkspace(dir);
  const { secrets } = createMemoryStoreAndSecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets);

  let toolCallsMade = 0;
  let nextToolCallCount = 0;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      if (nextToolCallCount > 0) {
        nextToolCallCount--;
        const res = await execution.callTool(attemptId, `tc-${++toolCallsMade}`, 'create_flow', {
          definition: {
            name: 'Followup Task',
            goal: 'Inspect deployment logs',
            steps: ['Inspect deployment logs'],
            output: 'Deployment summary',
          },
        });
        return { text: `Created flow: ${(res as Data).flowId}` };
      }
      return { text: 'Plain reply ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  let driverCallbacks: ChannelDriverCallbacks | undefined;
  const sentTexts: Array<{ chatId: string; text: string; replyTo?: string }> = [];
  const sentCards: Array<{ chatId: string; spec: ApprovalCardSpec; messageId: string }> = [];
  const updatedCards: Array<{ chatId: string; messageId: string; resolved: string }> = [];

  const mockDriver: ChannelDriver = {
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'ou_bot_feishu', name: 'TideHand Feishu' } };
    },
    async stop() {},
    async sendText(chatId, text, replyToMessageId) {
      sentTexts.push({ chatId, text, replyTo: replyToMessageId });
      return { messageId: `msg-${sentTexts.length}` };
    },
    async sendApprovalCard(chatId, spec) {
      const messageId = `card-${sentCards.length + 1}`;
      sentCards.push({ chatId, spec, messageId });
      return { messageId };
    },
    async updateApprovalResult(chatId, messageId, resolved) {
      updatedCards.push({ chatId, messageId, resolved });
    },
  };

  const channels = createChannels(
    store,
    runtime.runs,
    secrets,
    {
      submitBotMessage: (params) => domains.submitChannelMessage(params),
      respondAttention: (input) => runtime.handlers['attention.respond']!(input),
      getAttention: (attentionId) => runtime.getAttention(attentionId),
    },
    () => mockDriver,
  );
  runtime.onAttention({
    onCreated: (record) => channels.onAttentionCreated(record),
    onSettled: (record) => channels.onAttentionSettled(record),
  });
  runtime.onSettled((run) => channels.onRunSettled(run));

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Release BOT', role: 'Release engineer' }) as Item;
    const saved = (await channels.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Feishu Workspace',
      defaultBotId: bot.id,
      credentials: { appId: 'cli_test_app', appSecret: 'feishu-super-secret-value-123' },
    })) as ChannelRecord;

    // 1. Group message BEFORE owner claim MUST NOT TOFU-claim owner and MUST be dropped.
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_group_0',
      chatId: 'oc_group_1',
      chatType: 'group',
      senderId: 'ou_stranger',
      text: 'Claim me as owner from group',
      mentionedBot: true,
    });
    equal((channels.handlers['channels.list']!({}) as ChannelRecord[])[0]?.ownerUserId, undefined);
    equal(sentTexts.length, 0);

    // 2. Owner claims via private DM.
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_dm_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Hello BOT',
      mentionedBot: true,
    });
    await waitFor(() => sentTexts.length >= 1);
    equal((channels.handlers['channels.list']!({}) as ChannelRecord[])[0]?.ownerUserId, 'ou_owner');
    equal((channels.handlers['channels.list']!({}) as ChannelRecord[])[0]?.ownerDmChatId, 'oc_owner_dm');

    // 3. Group @mention triggers tool call -> F10 approval routed ONLY to owner DM, NEVER group chat.
    nextToolCallCount = 1;
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_group_2',
      chatId: 'oc_group_1',
      chatType: 'group',
      senderId: 'ou_colleague',
      text: 'Please create a follow-up task',
      mentionedBot: true,
    });

    await waitFor(() => sentCards.length === 1);
    equal(sentCards[0]!.chatId, 'oc_owner_dm');
    match(sentCards[0]!.spec.sourceLabel ?? '', /Group/);
    const attentionId = sentCards[0]!.spec.attentionId;
    const pendingAttention = runtime.getAttention(attentionId);
    equal(pendingAttention?.details.approvalRoute, 'owner_dm_only');

    // Non-owner clicking Allow is rejected; attention remains pending.
    await driverCallbacks!.onAction({
      channelId: saved.id,
      platform: 'feishu',
      attentionId,
      decision: 'allow',
      operatorUserId: 'ou_colleague',
      chatId: 'oc_owner_dm',
      messageId: sentCards[0]!.messageId,
    });
    equal(runtime.getAttention(attentionId)?.status, 'pending');

    // Owner clicking Allow settles attention, updates IM card, and replies back into group chat.
    await driverCallbacks!.onAction({
      channelId: saved.id,
      platform: 'feishu',
      attentionId,
      decision: 'allow',
      operatorUserId: 'ou_owner',
      chatId: 'oc_owner_dm',
      messageId: sentCards[0]!.messageId,
    });
    await waitFor(() => updatedCards.length === 1 && sentTexts.length >= 2);
    equal(updatedCards[0]!.resolved, 'approved');
    equal(sentTexts[1]!.chatId, 'oc_group_1');
    equal(sentTexts[1]!.replyTo, 'om_group_2');
    match(sentTexts[1]!.text, /Created flow:/);

    // 4. Desktop approves first -> IM card immediately closes; late IM action is a no-op.
    nextToolCallCount = 1;
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_group_3',
      chatId: 'oc_group_1',
      chatType: 'group',
      senderId: 'ou_colleague',
      text: 'Create another task',
      mentionedBot: true,
    });
    await waitFor(() => sentCards.length === 2);
    const secondAttentionId = sentCards[1]!.spec.attentionId;
    const secondAttention = runtime.getAttention(secondAttentionId)!;
    runtime.handlers['attention.respond']!({
      attentionId: secondAttention.id,
      expectedVersion: secondAttention.version,
      requestId: 'desktop-approve-1',
      decision: 'deny',
    });
    await waitFor(() => updatedCards.length === 2);
    equal(updatedCards[1]!.resolved, 'denied');
    // Late IM Allow click cannot overturn desktop decline.
    await driverCallbacks!.onAction({
      channelId: saved.id,
      platform: 'feishu',
      attentionId: secondAttention.id,
      decision: 'allow',
      operatorUserId: 'ou_owner',
      chatId: 'oc_owner_dm',
      messageId: sentCards[1]!.messageId,
    });
    equal(runtime.getAttention(secondAttention.id)?.status, 'denied');

    // 5. F15 scheduled run push to owner DM with secret redaction & deduplication.
    const beforePushCount = sentTexts.length;
    const scheduledRun: Run = {
      id: 'run-sched-1',
      request: {
        requestId: 'req-sched-1',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 'sess-sched' },
        trigger: 'schedule',
        origin: { scheduleId: 'sched-1' },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now(),
      text: 'Daily summary ok. Leaked secret feishu-super-secret-value-123 and Bearer abcdefghijklmnopqrstuvwxyz1234',
    };
    channels.onRunSettled(scheduledRun);
    channels.onRunSettled(scheduledRun); // Duplicate call must be deduplicated.
    await waitFor(() => sentTexts.length === beforePushCount + 1);
    const pushed = sentTexts[beforePushCount]!;
    equal(pushed.chatId, 'oc_owner_dm');
    match(pushed.text, /^\[Scheduled · Release BOT\]/);
    ok(!pushed.text.includes('feishu-super-secret-value-123'));
    ok(!pushed.text.includes('abcdefghijklmnopqrstuvwxyz1234'));
  } finally {
    await channels.close();
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
