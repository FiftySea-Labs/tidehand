import { equal, match, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Item, type Models, type Run, type Runs, type Store } from '../../shared/host';
import { createCoreSecrets } from '../core/secrets';
import { clearRegisteredSecretsForTest } from '../diagnostics/redact';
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
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'release-note.txt'), 'Deployment summary v1', 'utf8');
  writeFileSync(join(wsDir, 'AGENTS.md'), 'SECRET_AGENTS_DOC_MARKER', 'utf8');
  const store = openWorkspace(dataDir);
  const { secrets } = createMemoryStoreAndSecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, dataDir);

  let toolCallsMade = 0;
  let nextToolCallCount = 0;
  let sawWriteToolBlocked = false;
  let sawAgentsDocInGroupPrompt = false;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      if (execution.run.request.origin?.chatType === 'group') {
        const promptText = execution.prepared.messages.map((m) => m.content).join('\n');
        if (promptText.includes('SECRET_AGENTS_DOC_MARKER')) {
          sawAgentsDocInGroupPrompt = true;
        }
      }
      if (nextToolCallCount > 0) {
        nextToolCallCount--;
        // External IM group Owner turns must never expose write_file (read-only + Owner DM approval).
        if (toolCallsMade === 0) {
          try {
            await execution.callTool(attemptId, 'tc-write-blocked', 'write_file', {
              path: 'group-note-blocked.txt',
              content: 'should not write',
            });
          } catch (err) {
            if (err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE') {
              sawWriteToolBlocked = true;
            }
          }
        }
        const res = await execution.callTool(attemptId, `tc-${++toolCallsMade}`, 'read_file', {
          path: 'release-note.txt',
        });
        return { text: `Read file: ${(res as Data).text}` };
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
    const bot = domains.handlers['bots.save']!({
      name: 'Release BOT',
      role: 'Release engineer',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as Item;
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

    // 3. Group @mention from owner disables workspace writes, strips AGENTS.md, and routes workspace reads to owner DM ONLY.
    nextToolCallCount = 1;
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_group_2',
      chatId: 'oc_group_1',
      chatType: 'group',
      senderId: 'ou_owner',
      text: 'Please read the release note',
      mentionedBot: true,
    });

    await waitFor(() => sentCards.length === 1);
    equal(sawWriteToolBlocked, true, 'write_file must be unavailable in external IM group Owner turns');
    equal(sawAgentsDocInGroupPrompt, false, 'AGENTS.md must not be injected into external IM group prompts');
    equal(sentCards[0]!.chatId, 'oc_owner_dm');
    match(sentCards[0]!.spec.sourceLabel ?? '', /Group/);
    const attentionId = sentCards[0]!.spec.attentionId;
    const pendingAttention = runtime.getAttention(attentionId);
    equal(pendingAttention?.details.approvalRoute, 'owner_dm_only');
    equal(pendingAttention?.details.reason, 'EXTERNAL_GROUP_WORKSPACE_READ');
    equal(pendingAttention?.details.nonBypassableOnTrustedUpgrade, true);
    equal(Boolean(pendingAttention?.details.sessionApprovalEligible), false);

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
    match(sentTexts[1]!.text, /Read file: Deployment summary v1/);

    // 4. Desktop approves first -> IM card immediately closes; late IM action is a no-op.
    nextToolCallCount = 1;
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_group_3',
      chatId: 'oc_group_1',
      chatType: 'group',
      senderId: 'ou_owner',
      text: 'Write another note',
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
    store.put('schedules', {
      id: 'sched-1',
      version: 1,
      owner: { kind: 'bot', id: bot.id },
      name: 'Release Daily',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Daily summary',
      channelDelivery: { mode: 'selected', channelIds: [saved.id] },
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    });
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

test('B-30: non-owner allowedUsers DM approvals route strictly to ownerDmChatId and reject guest self-approval', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const sentCards: Array<{ chatId: string; spec: ApprovalCardSpec; messageId: string }> = [];
  const responded: Data[] = [];
  let driverCallbacks!: ChannelDriverCallbacks;

  const mockDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'bot_im', name: 'Helper' } };
    },
    async stop() {},
    async sendText() {
      return { messageId: 'm-txt' };
    },
    async sendApprovalCard(chatId, spec) {
      const messageId = `card-${sentCards.length + 1}`;
      sentCards.push({ chatId, spec, messageId });
      return { messageId };
    },
  };

  let guestRun!: Run;
  const runsStub: Runs = {
    get: (runId) => (guestRun && runId === guestRun.id ? guestRun : undefined),
    events: () => [],
    start: () => guestRun,
    wait: async () => ({ ...guestRun, status: 'succeeded', text: 'ok' }),
    cancel: () => ({ ...guestRun, status: 'cancelled' }),
  };

  let attentionStatus = 'pending';
  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: () => ({ runId: 'run-guest-1', sessionId: 'sess-guest', messageId: 'msg-1', deduped: false }),
      respondAttention: (input) => {
        responded.push(input);
        attentionStatus = input.decision === 'allow' ? 'approved' : 'denied';
        return {};
      },
      getAttention: (attId) =>
        attId === 'att-guest-1'
          ? {
              id: 'att-guest-1',
              version: 1,
              runId: 'run-guest-1',
              kind: 'approval',
              status: attentionStatus,
              details: { toolLabel: 'HTTP POST', argumentSummary: 'POST https://example.com' },
            }
          : undefined,
    },
    () => mockDriver,
  );

  try {
    const saved = (await channels.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Work Feishu',
      defaultBotId: 'bot_1',
      ownerUserId: 'ou_owner',
      ownerDmChatId: 'oc_owner_dm',
      allowedUsers: ['ou_guest'],
      credentials: { appId: 'cli_a', appSecret: 'sec_a_12345678' },
    })) as ChannelRecord;

    guestRun = {
      id: 'run-guest-1',
      request: {
        requestId: 'rq-guest',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot_1' },
        target: { sessionId: 'sess-guest' },
        input: { text: 'do mutating request' },
        origin: {
          kind: 'channel',
          channelId: saved.id,
          platform: 'feishu',
          chatType: 'dm',
          chatId: 'oc_guest_dm',
          senderId: 'ou_guest',
          isOwner: false,
        },
      },
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
    };

    // 1. Approval card MUST go to ownerDmChatId, NEVER guest's oc_guest_dm.
    channels.onAttentionCreated({
      id: 'att-guest-1',
      runId: guestRun.id,
      kind: 'approval',
      details: { toolLabel: 'HTTP POST', argumentSummary: 'POST https://example.com', sessionApprovalEligible: true },
    });
    await waitFor(() => sentCards.length === 1);
    equal(sentCards[0]!.chatId, 'oc_owner_dm');
    match(sentCards[0]!.spec.sourceLabel ?? '', /Guest DM/);
    equal(sentCards[0]!.spec.sessionApprovalEligible, undefined);

    // 2. Guest attempting to self-approve via action callback is rejected.
    await driverCallbacks.onAction({
      channelId: saved.id,
      platform: 'feishu',
      attentionId: 'att-guest-1',
      decision: 'allow',
      operatorUserId: 'ou_guest',
      chatId: 'oc_guest_dm',
      messageId: sentCards[0]!.messageId,
    });
    equal(responded.length, 0);

    // 3. Guest attempting to self-approve via numeric reply "1" in their DM is rejected.
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'msg-guest-numeric-1',
      chatId: 'oc_guest_dm',
      chatType: 'dm',
      senderId: 'ou_guest',
      text: '1',
      mentionedBot: true,
    });
    equal(responded.length, 0);

    // 4. Bound owner approving via owner DM succeeds.
    await driverCallbacks.onAction({
      channelId: saved.id,
      platform: 'feishu',
      attentionId: 'att-guest-1',
      decision: 'allow',
      operatorUserId: 'ou_owner',
      chatId: 'oc_owner_dm',
      messageId: sentCards[0]!.messageId,
    });
    equal(responded.length, 1);

    // 5. Missing ownerDmChatId fails closed: never falls back to guest DM.
    await channels.handlers['channels.save']!({
      id: saved.id,
      expectedVersion: saved.version,
      platform: 'feishu',
      name: 'Work Feishu',
      defaultBotId: 'bot_1',
      ownerUserId: 'ou_owner',
      ownerDmChatId: '',
      allowedUsers: ['ou_guest'],
    });
    channels.onAttentionCreated({
      id: 'att-guest-2',
      runId: guestRun.id,
      kind: 'approval',
      details: { toolLabel: 'HTTP POST', argumentSummary: 'POST https://example.com' },
    });
    await new Promise((r) => setTimeout(r, 30));
    equal(sentCards.length, 1, 'Must never deliver approval card to guest DM when ownerDmChatId is missing');
  } finally {
    await channels.close();
  }
});

test('B-24 & B-47a: persistent SQLite dedup survives restarts & >500 eviction, recovers crash-before-send, and guards delegationWakeup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b24-b47a-'));
  const store = openWorkspace(dir);
  const { secrets } = createMemoryStoreAndSecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets);
  const models: Models = {
    handlers: {},
    async execute(execution) {
      execution.attempt({ model: 'mock' });
      return { text: `Reply for: ${String(execution.run.request.input?.text ?? '')}` };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  let driverCallbacks!: ChannelDriverCallbacks;
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  let mediaDownloadCalls = 0;

  const makeDriver = (): ChannelDriver => ({
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'bot_im', name: 'Bot' } };
    },
    async stop() {},
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      return { messageId: `out-${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'card-1' };
    },
    async downloadInboundMedia() {
      mediaDownloadCalls += 1;
      return [];
    },
  });

  const makeChannelsInstance = () =>
    createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: (params) => domains.submitChannelMessage(params),
        respondAttention: (input) => runtime.handlers['attention.respond']!(input),
        getAttention: (attentionId) => runtime.getAttention(attentionId),
      },
      makeDriver,
    );

  const ch1 = makeChannelsInstance();
  let ch2: ReturnType<typeof createChannels> | undefined;
  try {
    const bot = domains.handlers['bots.save']!({ name: 'Dedup BOT', role: 'Helper' }) as Item & { id: string };
    const saved = (await ch1.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Feishu Dedup',
      defaultBotId: bot.id,
      ownerUserId: 'ou_owner',
      ownerDmChatId: 'oc_owner_dm',
      bindingEpoch: 'epoch-1',
      credentials: { appId: 'cli_d', appSecret: 'sec_dedup_123456' },
    })) as ChannelRecord;

    // 1. Send initial message and confirm single reply.
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_persist_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'First hello',
      mentionedBot: true,
    });
    await waitFor(() => sentTexts.length === 1);
    equal(sentTexts.length, 1);

    // 2. Simulate host restart: close ch1 and start ch2 (fresh empty in-memory seenInbound).
    await ch1.close();
    ch2 = makeChannelsInstance();
    await ch2.startAll();

    // Platform redelivers om_persist_1 with mediaRefs -> MUST hit SQLite ledger, 0 downloads, 0 outbound replies!
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_persist_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'First hello',
      mentionedBot: true,
      mediaRefs: [{ kind: 'file', fileName: 'report.pdf', url: 'https://example.invalid/r.pdf' } as never],
    });
    await new Promise((r) => setTimeout(r, 40));
    equal(mediaDownloadCalls, 0, 'Persisted dedup must skip redundant inbound media download');
    equal(sentTexts.length, 1, 'Persisted dedup must suppress duplicate reply after restart');

    // 3. Simulate crash-before-send recovery: conversation_requests exists, but NO 'sent' delivery row yet.
    const crashSubmitted = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: `channel:${saved.id}:dm:oc_owner_dm`,
      sessionTitle: 'Feishu Dedup · Direct',
      requestId: `im:${randomUUID()}`,
      text: 'Crash window msg',
      origin: {
        kind: 'channel',
        channelId: saved.id,
        platform: 'feishu',
        chatType: 'dm',
        chatId: 'oc_owner_dm',
        isOwner: true,
      },
    });
    await runtime.runs.wait(crashSubmitted.runId);
    // Re-submit via channel with same messageId by seeding exact requestId key:
    const crashMsgId = 'om_crash_recovery_1';
    const preCrash = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: `channel:${saved.id}:dm:oc_owner_dm`,
      sessionTitle: 'Feishu Dedup · Direct',
      requestId: `im:${(await import('../domains/common')).digest([saved.id, crashMsgId])}`,
      text: 'Recover me once',
      origin: {
        kind: 'channel',
        channelId: saved.id,
        platform: 'feishu',
        chatType: 'dm',
        chatId: 'oc_owner_dm',
        isOwner: true,
      },
    });
    await runtime.runs.wait(preCrash.runId);
    const countBeforeRecovery = sentTexts.length;
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: crashMsgId,
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Recover me once',
      mentionedBot: true,
    });
    await waitFor(() => sentTexts.length === countBeforeRecovery + 1);
    // Subsequent redelivery after restart must NOT send again!
    await ch2.close();
    ch2 = makeChannelsInstance();
    await ch2.startAll();
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: crashMsgId,
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Recover me once',
      mentionedBot: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    equal(sentTexts.length, countBeforeRecovery + 1, 'Recovered message must not duplicate on next redelivery');

    // 4. B-47a: delegationWakeup MUST be blocked when non-IM activity entered the session after parent task creation.
    const countBeforeWakeup = sentTexts.length;
    const taskCreatedAt = Date.now() - 1000;
    const imSessionId = preCrash.sessionId;
    // Simulate Desktop user sending a private message into the same IM session AFTER initial IM run released.
    ch2.notifyNonImSessionActivity(imSessionId);
    const blockedWakeupRun: Run = {
      id: 'run-wakeup-blocked',
      request: {
        requestId: 'req-wakeup-blocked',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: imSessionId },
        input: { instruction: 'wakeup' },
        origin: {
          kind: 'channel',
          channelId: saved.id,
          chatId: 'oc_owner_dm',
          bindingEpoch: 'epoch-1',
          delegationWakeup: true,
          parentTaskCreatedAt: taskCreatedAt,
        },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now(),
      text: 'Private desktop synthesis must NOT leak to IM',
    };
    ch2.onRunSettled(blockedWakeupRun);
    await new Promise((r) => setTimeout(r, 30));
    equal(sentTexts.length, countBeforeWakeup, 'Wakeup after non-IM intervention must be suppressed');

    // Clean session with no non-IM intervention -> wakeup delivers normally!
    const cleanWakeupRun: Run = {
      id: 'run-wakeup-clean',
      request: {
        requestId: 'req-wakeup-clean',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 'sess-clean-im' },
        input: { instruction: 'wakeup' },
        origin: {
          kind: 'channel',
          channelId: saved.id,
          chatId: 'oc_owner_dm',
          bindingEpoch: 'epoch-1',
          delegationWakeup: true,
          parentTaskCreatedAt: Date.now(),
        },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now(),
      text: 'Background delegation finished cleanly',
    };
    ch2.onRunSettled(cleanWakeupRun);
    await waitFor(() => sentTexts.length === countBeforeWakeup + 1);
    equal(sentTexts[countBeforeWakeup]!.text, 'Background delegation finished cleanly');

    // Mismatched bindingEpoch -> wakeup suppressed.
    const staleEpochWakeup: Run = {
      ...cleanWakeupRun,
      id: 'run-wakeup-stale-epoch',
      request: {
        ...cleanWakeupRun.request,
        origin: { ...cleanWakeupRun.request.origin, bindingEpoch: 'epoch-old' },
      },
    };
    ch2.onRunSettled(staleEpochWakeup);
    await new Promise((r) => setTimeout(r, 30));
    equal(sentTexts.length, countBeforeWakeup + 1, 'Wakeup with stale bindingEpoch must be suppressed');
  } finally {
    await ch1.close();
    await ch2?.close();
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: B-24 transient send rollback, stale sending recovery, and attachment crash redelivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b24-cr-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const secrets = createMemoryStoreAndSecrets().secrets;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      execution.attempt({ model: 'mock' });
      return { text: 'Recovered reply' };
    },
  };
  const domains = createDomains(store, runtime.runs, secrets, undefined, { root: dir });
  runtime.configure(domains, models);
  runtime.resume();

  const bot = domains.handlers['bots.save']!({ name: 'Recovery Bot', role: 'Helper' }) as Item & { id: string };
  let driverCallbacks!: ChannelDriverCallbacks;
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  let failNextSend = false;
  let mediaDownloadCalls = 0;

  const makeDriver = (): ChannelDriver => ({
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'bot_recovery', name: 'Bot' } };
    },
    async stop() {},
    async downloadInboundMedia(refs) {
      mediaDownloadCalls += 1;
      return refs.map((_r, idx) => ({
        ok: true as const,
        fileName: `doc-${idx}.txt`,
        bytes: Buffer.from('attachment payload', 'utf8'),
        mimeType: 'text/plain',
        isImage: false,
        cachePath: '',
      }));
    },
    async sendText(chatId, text) {
      if (failNextSend) {
        failNextSend = false;
        throw new Error('ECONNRESET transient network failure');
      }
      sentTexts.push({ chatId, text });
      return { messageId: `om_rec_${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'om_card_rec' };
    },
  });

  const makeChannelsInstance = () =>
    createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: (p) => domains.submitChannelMessage(p),
        getAttention: (aid) => runtime.getAttention(aid),
        respondAttention: (input) => runtime.handlers['attention.respond']!(input),
        stageAttachmentBuffer: (p) =>
          domains.stageAttachmentBuffer({
            owner: { kind: 'bot', id: p.botId },
            name: p.name,
            bytes: p.bytes,
            mimeType: p.mimeType,
          }),
      },
      () => makeDriver(),
    );

  const ch1 = makeChannelsInstance();
  let ch2: ReturnType<typeof makeChannelsInstance> | undefined;
  let ch3: ReturnType<typeof makeChannelsInstance> | undefined;
  try {
    const saved = (await ch1.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Feishu Recovery',
      defaultBotId: bot.id,
      ownerUserId: 'ou_owner',
      ownerDmChatId: 'oc_owner_dm',
      bindingEpoch: 'epoch-1',
      credentials: { appId: 'cli_r', appSecret: 'sec_recovery_123456' },
    })) as ChannelRecord;

    // 4a. Transient send failure rolls back ledger AND evicts seenInbound so same-process retry succeeds once.
    failNextSend = true;
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_transient_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Transient network test',
      mentionedBot: true,
    });
    await new Promise((r) => setTimeout(r, 80));
    equal(sentTexts.length, 0, 'Initial failed send must not record delivery');
    // Platform retries same messageId in the SAME process -> must NOT be swallowed by seenInbound!
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_transient_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Transient network test',
      mentionedBot: true,
    });
    await waitFor(() => sentTexts.length === 1);
    equal(sentTexts[0]!.text, 'Recovered reply');
    // Third retry after success must be deduped.
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'om_transient_1',
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Transient network test',
      mentionedBot: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    equal(sentTexts.length, 1);

    // 4b. Leftover 'sending' claim from a crashed previous process is reclaimed immediately after restart.
    const staleMsgId = 'om_stale_sending_1';
    const { digest } = await import('../domains/common');
    const preStale = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: `channel:${saved.id}:dm:oc_owner_dm`,
      sessionTitle: 'Feishu Recovery · Direct',
      requestId: `im:${digest([saved.id, staleMsgId])}`,
      text: 'Crashed mid-send',
      origin: {
        kind: 'channel',
        channelId: saved.id,
        platform: 'feishu',
        chatType: 'dm',
        chatId: 'oc_owner_dm',
        isOwner: true,
      },
    });
    await runtime.runs.wait(preStale.runId);
    store.put('channel_outbound_deliveries', {
      id: `reply:${preStale.runId}:${saved.id}`,
      kind: 'inbound_reply',
      channelId: saved.id,
      chatId: 'oc_owner_dm',
      runId: preStale.runId,
      inboundMessageId: staleMsgId,
      status: 'sending',
      claimOwner: 'crashed-previous-process',
      sentAt: Date.now(),
    });
    await ch1.close();
    ch2 = makeChannelsInstance();
    await ch2.startAll();
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: staleMsgId,
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Crashed mid-send',
      mentionedBot: true,
    });
    await waitFor(() => sentTexts.length === 2);
    equal(sentTexts[1]!.text, 'Recovered reply');

    // 4c. Inbound message WITH attachment that crashed before reply recovers on restart without REQUEST_CONFLICT or re-download.
    const attMsgId = 'om_att_crash_1';
    failNextSend = true;
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: attMsgId,
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Inspect this file',
      mentionedBot: true,
      mediaRefs: [{ kind: 'file', fileName: 'report.txt', url: 'https://example.invalid/report.txt' } as never],
    });
    await new Promise((r) => setTimeout(r, 80));
    equal(mediaDownloadCalls, 1, 'Initial delivery should download attachment once');
    equal(sentTexts.length, 2, 'Simulated send failure before crash');

    await ch2.close();
    ch3 = makeChannelsInstance();
    await ch3.startAll();
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: attMsgId,
      chatId: 'oc_owner_dm',
      chatType: 'dm',
      senderId: 'ou_owner',
      text: 'Inspect this file',
      mentionedBot: true,
      mediaRefs: [{ kind: 'file', fileName: 'report.txt', url: 'https://example.invalid/report.txt' } as never],
    });
    await waitFor(() => sentTexts.length === 3);
    equal(mediaDownloadCalls, 1, 'Redelivery must reuse existing conversation_requests without re-downloading media');
    equal(sentTexts[2]!.text, 'Recovered reply');

    // 5. R-26a: delegationWakeup rolls back delivery claim on sendText failure so retry delivers once and then dedupes.
    const wakeupRun: Run = {
      id: 'run-wakeup-retry-1',
      request: {
        requestId: 'req-wakeup-retry-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 'sess-wakeup-retry' },
        input: { instruction: 'wakeup' },
        origin: {
          kind: 'channel',
          channelId: saved.id,
          chatId: 'oc_owner_dm',
          bindingEpoch: 'epoch-1',
          delegationWakeup: true,
          parentTaskCreatedAt: Date.now(),
        },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now(),
      text: 'Delegation wakeup recovered after transient failure',
    };
    failNextSend = true;
    ch3.onRunSettled(wakeupRun);
    await new Promise((r) => setTimeout(r, 40));
    equal(sentTexts.length, 3, 'Failed delegationWakeup send must not increment delivered count');
    // Retry after transient failure MUST deliver cleanly because the claim was rolled back.
    ch3.onRunSettled(wakeupRun);
    await waitFor(() => sentTexts.length === 4);
    equal(sentTexts[3]!.text, 'Delegation wakeup recovered after transient failure');
    // Subsequent duplicate settle MUST be deduped after markDelivered.
    ch3.onRunSettled(wakeupRun);
    await new Promise((r) => setTimeout(r, 40));
    equal(sentTexts.length, 4, 'Delivered delegationWakeup must not send twice');

    // 6. R-26b: Failed submitBotMessage cleans up newly staged inbound attachments (no orphaned records/blobs).
    const orphanCountBefore = store.list('attachments').length;
    const chOrphan = createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: () => {
          throw new Error('SUBMIT_FAILED');
        },
        respondAttention: () => ({}),
        getAttention: () => undefined,
        stageAttachmentBuffer: (p) =>
          domains.stageAttachmentBuffer({
            owner: { kind: 'bot', id: p.botId },
            name: p.name,
            bytes: p.bytes,
            mimeType: p.mimeType,
          }),
        removeStagedAttachments: ({ botId: targetBotId, attachmentIds }) =>
          domains.removeStagedAttachments({ kind: 'bot', id: targetBotId }, attachmentIds),
      },
      () => ({
        async start(_creds, _opts, cbs) {
          driverCallbacks = cbs;
          return { botIdentity: { id: 'cli_bot' } };
        },
        async stop() {},
        async downloadInboundMedia() {
          return [
            {
              ok: true as const,
              fileName: 'orphan.txt',
              mimeType: 'text/plain',
              isImage: false,
              bytes: Buffer.from('should be cleaned up'),
              cachePath: join(dir, 'nonexistent-orphan.tmp'),
            },
          ];
        },
        async sendText(chatId, text) {
          sentTexts.push({ chatId, text });
          return { messageId: `om_out_${sentTexts.length}` };
        },
        async sendApprovalCard() {
          return {};
        },
      }),
      { mediaCacheRoot: join(dir, 'media-cache-orphan') },
    );
    try {
      await chOrphan.startAll();
      await driverCallbacks.onMessage({
        channelId: saved.id,
        platform: 'feishu',
        messageId: 'om_orphan_att_1',
        chatId: 'oc_owner_dm',
        chatType: 'dm',
        senderId: 'ou_owner',
        text: 'This submission will fail',
        mentionedBot: true,
        mediaRefs: [{ kind: 'file', fileName: 'orphan.txt', url: 'https://example.invalid/orphan.txt' } as never],
      });
      equal(
        store.list('attachments').length,
        orphanCountBefore,
        'Staged attachments must be purged when submitBotMessage throws',
      );
    } finally {
      await chOrphan.close();
    }

    // 7. Deduped submitBotMessage cleans up inbound attachments staged during the duplicate invocation.
    const dedupOrphanBefore = store.list('attachments').length;
    const dedupSentBefore = sentTexts.length;
    const removedAttachmentBatches: string[][] = [];
    store.put('channel_outbound_deliveries', {
      id: `reply:run-already-recorded:${saved.id}`,
      kind: 'inbound_reply',
      channelId: saved.id,
      chatId: 'oc_owner_dm',
      runId: 'run-already-recorded',
      status: 'sent',
      sentAt: Date.now(),
      deliveredAt: Date.now(),
    });
    const chDedup = createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: () => ({
          runId: 'run-already-recorded',
          sessionId: 'sess-already-recorded',
          messageId: 'msg-already-recorded',
          deduped: true,
        }),
        respondAttention: () => ({}),
        getAttention: () => undefined,
        stageAttachmentBuffer: (p) =>
          domains.stageAttachmentBuffer({
            owner: { kind: 'bot', id: p.botId },
            name: p.name,
            bytes: p.bytes,
            mimeType: p.mimeType,
          }),
        removeStagedAttachments: ({ botId: targetBotId, attachmentIds }) => {
          removedAttachmentBatches.push([...attachmentIds]);
          domains.removeStagedAttachments({ kind: 'bot', id: targetBotId }, attachmentIds);
        },
      },
      () => ({
        async start(_creds, _opts, cbs) {
          driverCallbacks = cbs;
          return { botIdentity: { id: 'cli_bot' } };
        },
        async stop() {},
        async downloadInboundMedia() {
          return [
            {
              ok: true as const,
              fileName: 'dup-retry.txt',
              mimeType: 'text/plain',
              isImage: false,
              bytes: Buffer.from('duplicate webhook media blob'),
              cachePath: join(dir, 'nonexistent-dup-retry.tmp'),
            },
          ];
        },
        async sendText(chatId, text) {
          sentTexts.push({ chatId, text });
          return { messageId: `om_out_${sentTexts.length}` };
        },
        async sendApprovalCard() {
          return {};
        },
      }),
      { mediaCacheRoot: join(dir, 'media-cache-dedup') },
    );
    try {
      await chDedup.startAll();
      await driverCallbacks.onMessage({
        channelId: saved.id,
        platform: 'feishu',
        messageId: 'om_dedup_att_1',
        chatId: 'oc_owner_dm',
        chatType: 'dm',
        senderId: 'ou_owner',
        text: 'Concurrent duplicate webhook retry',
        mentionedBot: true,
        mediaRefs: [{ kind: 'file', fileName: 'dup-retry.txt', url: 'https://example.invalid/dup-retry.txt' } as never],
      });
      equal(
        removedAttachmentBatches.length,
        1,
        'cleanupStagedInboundAttachments must be invoked when submitBotMessage returns deduped=true',
      );
      equal(
        store.list('attachments').length,
        dedupOrphanBefore,
        'Staged attachments must be purged when submitBotMessage reports deduped=true',
      );
      equal(sentTexts.length, dedupSentBefore, 'Already-sent deduped retry must not emit duplicate outbound replies');
    } finally {
      await chDedup.close();
    }
  } finally {
    await ch1.close();
    await ch2?.close();
    await ch3?.close();
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('External IM group Owner turns require per-call Owner DM approval for all workspace reads while non-owner turns have zero workspace access', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-im-group-ws-read-'));
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'spec.txt'), 'TOP_SECRET_SPEC_LINE', 'utf8');
  writeFileSync(join(wsDir, 'AGENTS.md'), 'INTERNAL_AGENTS_RULE', 'utf8');
  // Minimal valid 1x1 transparent PNG.
  writeFileSync(
    join(wsDir, 'diagram.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    ),
  );

  const store = openWorkspace(dataDir);
  const { secrets } = createMemoryStoreAndSecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, dataDir);

  const approvalRecords: Data[] = [];
  runtime.onAttention({
    onCreated(record) {
      if (record.kind !== 'approval') return;
      approvalRecords.push(record.details);
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']!({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `resp-${current.id}`,
        decision: 'allow',
      });
    },
  });

  let exposedInGroup: string[] = [];
  let nonOwnerReadBlocked = false;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      exposedInGroup = (execution.prepared.tools ?? []).map((t) => t.name);
      const text = String(execution.run.request.input?.text ?? '');
      if (text === 'owner-all-reads') {
        const listed = (await execution.callTool(attemptId, 'c-list', 'list_files', {})) as Data;
        const searched = (await execution.callTool(attemptId, 'c-search', 'search_files', {
          query: 'TOP_SECRET',
        })) as Data;
        const read = (await execution.callTool(attemptId, 'c-read', 'read_file', { path: 'spec.txt' })) as Data;
        const img = (await execution.callTool(attemptId, 'c-img', 'read_image', { path: 'diagram.png' })) as Data;
        ok(Array.isArray(listed.entries));
        ok(Array.isArray(searched.matches));
        equal(read.text, 'TOP_SECRET_SPEC_LINE');
        equal(img.mimeType, 'image/png');
        return { text: 'owner reads ok' };
      }
      if (text === 'guest-try-read') {
        try {
          await execution.callTool(attemptId, 'c-guest-read', 'read_file', { path: 'spec.txt' });
        } catch (err) {
          if (err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE') {
            nonOwnerReadBlocked = true;
          }
        }
        return { text: 'guest done' };
      }
      return { text: 'ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Trusted Group Bot',
      role: 'Workspace helper',
      workspacePath: wsDir,
      permissionPolicy: 'trusted',
    }) as Item;

    // 1. Owner external IM group turn: all 4 read tools require per-call approval (NO L0_auto, NO session memory).
    const ownerRes = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-grp:group:g-1',
      sessionTitle: 'Public Group',
      requestId: 'req-owner-grp-reads',
      text: 'owner-all-reads',
      origin: {
        kind: 'channel',
        channelId: 'ch-grp',
        platform: 'feishu',
        chatType: 'group',
        chatId: 'g-1',
        senderId: 'ou_owner',
        isOwner: true,
      },
    });
    const ownerSettled = await runtime.runs.wait(ownerRes.runId);
    equal(ownerSettled.status, 'succeeded');
    equal(approvalRecords.length, 4, 'Every workspace read tool must prompt individually in external IM groups');
    for (const rec of approvalRecords) {
      equal(rec.approvalRoute, 'owner_dm_only');
      equal(rec.reason, 'EXTERNAL_GROUP_WORKSPACE_READ');
      equal(Boolean(rec.sessionApprovalEligible), false);
    }
    ok(!exposedInGroup.includes('write_file'));
    ok(!exposedInGroup.includes('edit_file'));

    // 2. Non-owner external IM group turn: zero workspace read access (`read_file` not even exposed).
    approvalRecords.length = 0;
    const guestRes = domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-grp:group:g-1',
      sessionTitle: 'Public Group',
      requestId: 'req-guest-grp-read',
      text: 'guest-try-read',
      origin: {
        kind: 'channel',
        channelId: 'ch-grp',
        platform: 'feishu',
        chatType: 'group',
        chatId: 'g-1',
        senderId: 'ou_stranger',
        isOwner: false,
      },
    });
    const guestSettled = await runtime.runs.wait(guestRes.runId);
    equal(guestSettled.status, 'succeeded');
    equal(nonOwnerReadBlocked, true, 'Non-owner external IM group turn must not have access to workspace read tools');
    equal(approvalRecords.length, 0);
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2 CR regressions (T3-P1-2, T3-P1-6, T3-P1-7, T3-P2-2): group /stop auth, Slack appToken-only edit merge, runs.wait().catch cleanup, and global JSON channel secret redaction', async () => {
  const { store, secrets, secretBox } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot-1', name: 'Helper', archived: false });

  // 1. Group chat text /stop enforces requester or owner authorization (T3-P1-2)
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  const cancelledRuns: string[] = [];
  const startedCreds: Array<Record<string, string>> = [];
  let driverCallbacks: ChannelDriverCallbacks | undefined;
  let resolveWait!: (r: Run) => void;
  let rejectWait: ((err: Error) => void) | undefined;

  const channels = createChannels(
    store,
    {
      get: (rid: string) =>
        rid === 'run-grp-1'
          ? ({
              id: 'run-grp-1',
              status: 'running',
              lastSeq: 1,
              createdAt: Date.now(),
              text: '',
              request: {
                requestId: 'rq-1',
                trigger: 'bot_message',
                executor: { kind: 'bot', id: 'bot-1' },
                target: { sessionId: 'sess-grp' },
                input: { text: 'work' },
                origin: { kind: 'channel', senderId: 'user-requester' },
              },
            } as Run)
          : undefined,
      wait: () =>
        new Promise<Run>((res, rej) => {
          resolveWait = res;
          rejectWait = rej;
        }),
      cancel: (rid: string) => {
        cancelledRuns.push(rid);
        return { id: rid, status: 'cancelled' } as Run;
      },
    } as unknown as Runs,
    secrets,
    {
      submitBotMessage: () => ({ runId: 'run-grp-1', sessionId: 'sess-grp', messageId: 'm-1' }),
      respondAttention: () => ({}),
      getAttention: () => undefined,
    },
    () =>
      ({
        start: async (creds, _cfg, cbs) => {
          startedCreds.push({ ...creds });
          driverCallbacks = cbs;
          cbs.onStatus('connected');
          return { botIdentity: { id: 'bot-slack', name: 'SlackBot' } };
        },
        stop: async () => {},
        sendText: async (chatId, text) => {
          sentTexts.push({ chatId, text });
          return {};
        },
        sendApprovalCard: async () => ({}),
      }) satisfies ChannelDriver,
  );

  // 2. Slack edit adding appToken alone preserves existing stored botToken (T3-P1-6)
  const savedSlack = (await channels.handlers['channels.save']({
    platform: 'slack',
    name: 'Team Slack',
    defaultBotId: 'bot-1',
    ownerUserId: 'user-owner',
    ownerDmChatId: 'dm-owner',
    credentials: { botToken: 'xoxb-ORIGINAL-SLACK-TOKEN-999' },
  })) as ChannelRecord;
  equal(startedCreds.at(-1)?.botToken, 'xoxb-ORIGINAL-SLACK-TOKEN-999');
  equal(startedCreds.at(-1)?.appToken, undefined);

  const updatedSlack = (await channels.handlers['channels.save']({
    id: savedSlack.id,
    expectedVersion: savedSlack.version,
    platform: 'slack',
    name: 'Team Slack',
    defaultBotId: 'bot-1',
    credentials: { appToken: 'xapp-ADDED-SOCKET-TOKEN-888' },
  })) as ChannelRecord;
  equal(startedCreds.at(-1)?.botToken, 'xoxb-ORIGINAL-SLACK-TOKEN-999', 'existing botToken must be preserved');
  equal(startedCreds.at(-1)?.appToken, 'xapp-ADDED-SOCKET-TOKEN-888', 'newly added appToken must be saved');
  ok(updatedSlack.secretNames.includes('botToken') && updatedSlack.secretNames.includes('appToken'));

  // Trigger group run by 'user-requester'
  await driverCallbacks!.onMessage({
    channelId: savedSlack.id,
    platform: 'slack',
    messageId: 'grp-msg-1',
    chatId: 'C_GROUP',
    chatType: 'group',
    senderId: 'user-requester',
    text: 'start long job',
    mentionedBot: true,
  });

  // Unrelated bystander tries '/stop' -> MUST BE REJECTED
  await driverCallbacks!.onMessage({
    channelId: savedSlack.id,
    platform: 'slack',
    messageId: 'grp-msg-2',
    chatId: 'C_GROUP',
    chatType: 'group',
    senderId: 'user-bystander',
    text: '/stop',
    mentionedBot: true,
  });
  equal(cancelledRuns.length, 0, 'unrelated group member must not cancel another user run via /stop');
  match(sentTexts.at(-1)?.text ?? '', /Only the requester or channel owner/);

  // Owner (or requester) tries '/stop' -> MUST SUCCEED
  await driverCallbacks!.onMessage({
    channelId: savedSlack.id,
    platform: 'slack',
    messageId: 'grp-msg-3',
    chatId: 'C_GROUP',
    chatType: 'group',
    senderId: 'user-owner',
    text: '/stop',
    mentionedBot: true,
  });
  equal(cancelledRuns.length, 1);
  equal(cancelledRuns[0], 'run-grp-1');

  // Simulate runs.wait() rejecting -> must release progressStream cleanly without crashing (T3-P1-7)
  rejectWait?.(new Error('runtime crashed'));
  await new Promise((r) => setTimeout(r, 20));
  void resolveWait;
  void secretBox;

  // 3. createCoreSecrets registers individual JSON credential tokens globally for cross-channel redaction (T3-P2-2)
  clearRegisteredSecretsForTest();
  const coreSecrets = createCoreSecrets(store, {
    isAvailable: async () => true,
    encrypt: async (plaintext) => Buffer.from(plaintext, 'utf8'),
    decrypt: async (ciphertext) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
  });
  await coreSecrets.set(
    'channel-secret:ch-cross',
    JSON.stringify({
      botToken: 'xoxb-CROSS-CHANNEL-LEAK-TEST-111',
      appToken: 'xapp-CROSS-CHANNEL-LEAK-TEST-222',
    }),
  );
  const crossRedacted = redactOutboundText(
    'Leak check xoxb-CROSS-CHANNEL-LEAK-TEST-111 and xapp-CROSS-CHANNEL-LEAK-TEST-222',
    [],
  );
  ok(!crossRedacted.includes('xoxb-CROSS-CHANNEL-LEAK-TEST-111'));
  ok(!crossRedacted.includes('xapp-CROSS-CHANNEL-LEAK-TEST-222'));
  await coreSecrets.remove('channel-secret:ch-cross');
  clearRegisteredSecretsForTest();

  await channels.close();
});

test('Track 3 CR2 (P1-1 & P1-4): scoped JSON secret redaction avoids metadata false-positives and startDriver stops partially started drivers on failure', async () => {
  const { store } = createMemoryStoreAndSecrets();

  // 1. P1-1: Metadata & env JSON values are NEVER globally redacted, while real channel/OAuth/host credentials ARE redacted
  clearRegisteredSecretsForTest();
  const coreSecrets = createCoreSecrets(store, {
    isAvailable: async () => true,
    encrypt: async (plaintext) => Buffer.from(plaintext, 'utf8'),
    decrypt: async (ciphertext) => ({ result: ciphertext.toString('utf8'), shouldReEncrypt: false }),
  });

  await coreSecrets.set(
    'connection-env:conn-1',
    JSON.stringify({
      NODE_ENV: 'production',
      TZ: 'Asia/Shanghai',
    }),
  );
  await coreSecrets.set(
    'mcp-oauth-client:srv-notion',
    JSON.stringify({
      clientId: 'public-client-id-1234',
      clientSecret: 'mcp-client-secret-9999',
      tokenEndpointAuthMethod: 'client_secret_basic',
      issuer: 'https://mcp.notion.com',
      redirectUri: 'https://app.tidehand.local/oauth/callback',
    }),
  );
  await coreSecrets.set(
    'remote-client-host-host1',
    JSON.stringify({
      hostId: 'host-identifier-1234',
      relayUrl: 'https://relay.tidehand.app',
      privateKey: 'ed25519-privkey-secret-8888',
    }),
  );
  await coreSecrets.set(
    'channel-secret:ch-all-tokens',
    JSON.stringify({
      appId: 'cli_public_app_id_1234',
      botToken: 'xoxb-BOT-SECRET-111111',
      appToken: 'xapp-APP-SECRET-222222',
      signingSecret: 'sign-SECRET-333333',
      clientSecret: 'dt-CLIENT-SECRET-444444',
      aesKey: 'wecom-AES-KEY-555555',
    }),
  );

  const safeProse =
    'Deploying to production in Asia/Shanghai using client_secret_basic with https://mcp.notion.com on host-identifier-1234 via https://relay.tidehand.app and cli_public_app_id_1234.';
  equal(
    redactOutboundText(safeProse, []),
    safeProse,
    'Non-secret JSON metadata and env values must NEVER be false-redacted',
  );

  const leakyProse =
    'Leaks: xoxb-BOT-SECRET-111111 xapp-APP-SECRET-222222 sign-SECRET-333333 dt-CLIENT-SECRET-444444 wecom-AES-KEY-555555 mcp-client-secret-9999 ed25519-privkey-secret-8888';
  const masked = redactOutboundText(leakyProse, []);
  for (const secret of [
    'xoxb-BOT-SECRET-111111',
    'xapp-APP-SECRET-222222',
    'sign-SECRET-333333',
    'dt-CLIENT-SECRET-444444',
    'wecom-AES-KEY-555555',
    'mcp-client-secret-9999',
    'ed25519-privkey-secret-8888',
  ]) {
    ok(!masked.includes(secret), `Secret ${secret} must be globally redacted`);
  }

  await coreSecrets.remove('connection-env:conn-1');
  await coreSecrets.remove('mcp-oauth-client:srv-notion');
  await coreSecrets.remove('remote-client-host-host1');
  await coreSecrets.remove('channel-secret:ch-all-tokens');
  clearRegisteredSecretsForTest();

  // 2. P1-4: startDriver catch block calls driver.stop() so partially started drivers never leak sockets
  const { store: store2, secrets: secrets2 } = createMemoryStoreAndSecrets();
  let stopCalledOnFailedStart = 0;
  const fakeRuns = {
    get: () => undefined,
    wait: async () => ({ id: 'r', status: 'succeeded', text: '', request: { executor: { kind: 'bot', id: 'b' } } }),
    cancel: () => {},
  } as unknown as Runs;
  const channels2 = createChannels(
    store2,
    fakeRuns,
    secrets2,
    {
      submitBotMessage: () => ({ runId: 'r', sessionId: 's', messageId: 'm' }),
      getAttention: () => undefined,
      respondAttention: () => {},
    },
    () => ({
      start: async () => {
        throw new Error('partial ws connect failure');
      },
      stop: async () => {
        stopCalledOnFailedStart += 1;
      },
      sendText: async () => ({}),
      sendApprovalCard: async () => ({}),
    }),
  );

  await channels2.handlers['channels.save']({
    platform: 'discord',
    name: 'Failing Discord',
    enabled: true,
    credentials: { botToken: 'disc-token-1234567890' },
  });
  equal(stopCalledOnFailedStart, 1, 'startDriver must call driver.stop() when driver.start() throws');
  await channels2.close();
});
