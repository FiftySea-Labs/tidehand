import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMentionToken } from '@tidehand/composer-kit';
import { HostError, type Data, type Item, type Models, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  probeWebContentsHasUnsentDraft,
  shouldActivateNewBrowserTab,
  UNSENT_FORM_DRAFT_PROBE_SCRIPT,
} from '../browser/electron-views';
import { createChannels } from '../channels';
import { FeishuChannelDriver } from '../channels/feishu';
import type { ChannelDriver, ChannelDriverCallbacks, InboundChannelMessage } from '../channels/types';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { createScheduler, STARTUP_MISFIRE_GRACE_MS } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalRules } from './approval-rules';
import { hasNonInlineContextRefs, isEligibleDirectReplyPayload } from './bots/ask-user-direct-reply';
import type { Message } from './bots/types';
import { attentionSourceProvider } from './inbox-sources';
import type { InboxSourceContext } from './inbox-types';
import { createDomains } from './index';

function createBotHarness(options: { execute: Models['execute'] }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-track4-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const waitAttention = async (
    predicate: (record: { id: string; runId: string; kind: string; status: string; details: Data }) => boolean,
    timeoutMs = 5_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const list = runtime.handlers['attention.list']!({}) as Array<{
        id: string;
        runId: string;
        kind: string;
        status: string;
        details: Data;
      }>;
      const match = list.find((item) => item.status === 'pending' && predicate(item));
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for pending attention record');
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, waitAttention, cleanup };
}

test('R5-18: ask_user direct reply rejects non-inline/tray contextRefs, hashes contextRefs in fingerprint, and returns sessionRunId', async () => {
  // Unit check: inline @file ref stays eligible, tray /skill ref is rejected.
  const inlineText = `Inspect ${formatMentionToken('file', 'docs/spec.md', 'spec.md')}`;
  assert.equal(hasNonInlineContextRefs(inlineText, [{ kind: 'file', id: 'docs/spec.md', label: 'spec.md' }]), false);
  assert.equal(
    isEligibleDirectReplyPayload({
      rawText: inlineText,
      contextRefs: [{ kind: 'file', id: 'docs/spec.md', label: 'spec.md' }],
    }),
    true,
  );
  assert.equal(
    isEligibleDirectReplyPayload({
      rawText: 'Run the review',
      contextRefs: [{ kind: 'skill', id: 'ws:code-review', label: 'code-review' }],
    }),
    false,
  );

  let turn = 0;
  const h = createBotHarness({
    async execute(execution) {
      turn += 1;
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (turn === 1) {
        const res = (await execution.callTool(attemptId, 'ask-1', 'tool_call', {
          name: 'ask_user',
          arguments: {
            title: 'Confirm scope',
            questions: [{ id: 'scope', question: 'Which environment?', type: 'text' }],
          },
        })) as Data;
        execution.phase(attemptId, 'terminal');
        return { text: `Answered: ${String(res?.replyText ?? '')}` };
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'Queued turn finished' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'ScopeBot',
      role: 'Clarifies deployment targets.',
      permissionPolicy: 'workspace_auto',
    });

    const first = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-init',
      text: 'Deploy release',
    });
    const pendingCard = await h.waitAttention((a) => a.runId === first.runId);

    // 1. Sending a message with a tray /skill contextRef MUST NOT hijack the ask_user card.
    const skillSend = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-skill-send',
      text: 'Check release notes',
      contextRefs: [{ kind: 'skill', id: 'sys:release-check', label: 'release-check' }],
    });
    assert.equal(skillSend.resolvedAttentionId, undefined);
    assert.notEqual(skillSend.runId, first.runId);
    assert.equal(h.runtime.getAttention(pendingCard.id)?.status, 'pending');
    const queuedRun = h.runtime.runs.get(skillSend.runId);
    assert.deepEqual(queuedRun?.request.input?.contextRefs, [
      { kind: 'skill', id: 'sys:release-check', label: 'release-check' },
    ]);

    // 2. Reusing the same requestId with different contextRefs must throw REQUEST_CONFLICT.
    await assert.rejects(
      () =>
        h.invoke('conversations.send', {
          botId: bot.id,
          sessionId: first.sessionId,
          requestId: 'req-skill-send',
          text: 'Check release notes',
          contextRefs: [{ kind: 'file', id: 'CHANGELOG.md', label: 'CHANGELOG.md' }],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'REQUEST_CONFLICT',
    );

    // 3. Direct reply with inline @file ref resolves ask_user and returns sessionRunId matching persisted message.
    const directAnswer = await h.invoke<{ messageId: string; runId: string; resolvedAttentionId?: string }>(
      'conversations.send',
      {
        botId: bot.id,
        sessionId: first.sessionId,
        requestId: 'req-direct-inline',
        text: inlineText,
        contextRefs: [{ kind: 'file', id: 'docs/spec.md', label: 'spec.md' }],
      },
    );
    assert.equal(directAnswer.resolvedAttentionId, pendingCard.id);
    assert.equal(directAnswer.runId, first.runId);
    const persistedMsg = h.store.get<Message>('messages', directAnswer.messageId);
    assert.equal(persistedMsg?.runId, first.runId);

    await Promise.all([h.runtime.runs.wait(first.runId), h.runtime.runs.wait(skillSend.runId)]);
  } finally {
    await h.cleanup();
  }
});

test('R5-19 & R5-34(Feishu): IM ask_user delivers on interactive-card platforms and Feishu sendText preserves threadId', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-im-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });

  const sentTexts: Array<{ chatId: string; text: string; replyTo?: string; threadId?: string }> = [];
  let driverCallbacks: ChannelDriverCallbacks | undefined;
  let respondedAttention: Data | undefined;

  const fakeTelegramDriver: ChannelDriver = {
    supportsInteractiveCards: true,
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'tg-bot-1', name: 'TG' } };
    },
    async stop() {},
    async sendText(chatId: string, body: string, replyToMessageId?: string, options?: { threadId?: string }) {
      sentTexts.push({ chatId, text: body, replyTo: replyToMessageId, threadId: options?.threadId });
      return { messageId: `out-${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'card-1' };
    },
  };

  const secrets = new Map<string, string>();
  const channels = createChannels(
    store,
    runtime.runs,
    {
      async set(id: string, value: string) {
        secrets.set(id, value);
      },
      async get(id: string) {
        return secrets.get(id);
      },
      async remove(id: string) {
        secrets.delete(id);
      },
    },
    {
      submitBotMessage: (params) => domains.submitChannelMessage(params),
      respondAttention: (input) => {
        respondedAttention = input;
        return runtime.handlers['attention.respond']!(input);
      },
      getAttention: (id) => runtime.getAttention(id),
    },
    () => fakeTelegramDriver,
  );

  try {
    const bot = (await domains.handlers['bots.save']!({
      name: 'ImAskBot',
      role: 'Asks IM users questions.',
      permissionPolicy: 'workspace_auto',
    })) as { id: string };

    const saved = (await channels.handlers['channels.save']!({
      platform: 'telegram',
      name: 'Team Telegram',
      enabled: true,
      defaultBotId: bot.id,
      credentials: { botToken: 'fake-token-secret-xyz' },
    })) as { id: string; version: number };

    await channels.startAll();
    assert.ok(driverCallbacks);

    // Owner DM starts a channel-originated run with threadId.
    const inboundStart: InboundChannelMessage = {
      channelId: saved.id,
      platform: 'telegram',
      messageId: 'in-1',
      chatId: 'dm-owner-1',
      chatType: 'dm',
      threadId: 'thread-42',
      senderId: 'owner-u1',
      text: 'Prepare release',
      mentionedBot: true,
    };

    runtime.configure(domains, {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ modelId: 'fake' });
        execution.phase(attemptId, 'send_intent');
        execution.phase(attemptId, 'accepted');
        const answer = (await execution.callTool(attemptId, 'ask-im', 'tool_call', {
          name: 'ask_user',
          arguments: {
            title: 'Deploy target',
            questions: [
              {
                id: 'env',
                question: 'Pick target environment',
                type: 'single_select',
                options: [
                  {
                    value: 'staging',
                    label: 'Staging fake-token-secret-xyz',
                    description: 'Uses fake-token-secret-xyz',
                  },
                  { value: 'prod', label: 'Production' },
                ],
              },
            ],
          },
        })) as Data;
        execution.phase(attemptId, 'terminal');
        return { text: `Selected: ${String(answer?.replyText ?? '')}` };
      },
    });
    runtime.resume();

    // Wire attention creation notification to channels.
    void driverCallbacks!.onMessage(inboundStart);

    // Wait for pending ask_user attention record.
    let pending: { id: string; runId: string; kind: string; details: Data; expiresAt?: number } | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const list = runtime.handlers['attention.list']!({}) as Array<{
        id: string;
        runId: string;
        kind: string;
        status: string;
        details: Data;
        expiresAt?: number;
      }>;
      pending = list.find((item) => item.status === 'pending' && item.kind === 'input');
      if (pending) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(pending, 'Expected pending ask_user attention');

    channels.onAttentionCreated(pending);
    await new Promise((r) => setTimeout(r, 30));

    // Interactive-card driver without sendInputCard must receive redacted formatted text prompt + threadId.
    const askPrompt = sentTexts.find((item) => item.text.includes('Pick target environment'));
    assert.ok(askPrompt, 'Expected ask_user text prompt to be delivered on Telegram driver');
    assert.equal(askPrompt.chatId, 'dm-owner-1');
    assert.equal(askPrompt.threadId, 'thread-42');
    assert.equal(askPrompt.text.includes('fake-token-secret-xyz'), false);

    // User replies "1" to choose option 1 ("Staging") via numeric interaction slot.
    await driverCallbacks!.onMessage({
      channelId: saved.id,
      platform: 'telegram',
      messageId: 'in-2',
      chatId: 'dm-owner-1',
      chatType: 'dm',
      threadId: 'thread-42',
      senderId: 'owner-u1',
      text: '1',
      mentionedBot: true,
    });
    assert.ok(respondedAttention, 'Numeric reply must resolve pending ask_user');
    assert.equal(respondedAttention?.decision, 'allow');

    // Settled input confirmation must preserve threadId when present on origin.
    channels.onAttentionSettled({ id: pending.id, status: 'approved' });
    await new Promise((r) => setTimeout(r, 20));
    const settledNotice = sentTexts.find((item) => item.text === '[Input Submitted]');
    assert.ok(settledNotice, 'Expected [Input Submitted] confirmation text');
    assert.equal(settledNotice.chatId, 'dm-owner-1');
    assert.equal(settledNotice.threadId, 'thread-42');

    await runtime.runs.wait(pending.runId);
  } finally {
    await channels.close();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }

  // Feishu sendText preserves threadId when replyToMessageId is absent.
  const feishuDriver = new FeishuChannelDriver('ch-feishu-1');
  const replyCalls: Array<{ path: Data; data: Data }> = [];
  const createCalls: Array<{ params: Data; data: Data }> = [];
  (feishuDriver as unknown as { client: unknown }).client = {
    im: {
      v1: {
        message: {
          async reply(payload: { path: Data; data: Data }) {
            replyCalls.push(payload);
            return { data: { message_id: 'om_reply_1' } };
          },
          async create(payload: { params: Data; data: Data }) {
            createCalls.push(payload);
            return { data: { message_id: 'om_create_1' } };
          },
        },
      },
    },
  };

  await feishuDriver.sendText('oc_chat_1', 'Topic update', undefined, { threadId: 'om_root_topic_1' });
  assert.equal(replyCalls.length, 1);
  assert.deepEqual(replyCalls[0], {
    path: { message_id: 'om_root_topic_1' },
    data: {
      msg_type: 'text',
      content: JSON.stringify({ text: 'Topic update' }),
      reply_in_thread: true,
    },
  });
  assert.equal(createCalls.length, 0);

  // Mapped omt_ topic ID resolves to its recorded root message ID.
  (feishuDriver as unknown as { threadRoots: Map<string, string> }).threadRoots.set('omt_topic_9', 'om_root_9');
  await feishuDriver.sendText('oc_chat_1', 'Background topic reply', undefined, { threadId: 'omt_topic_9' });
  assert.equal(replyCalls.length, 2);
  assert.equal(replyCalls[1]?.path.message_id, 'om_root_9');
  assert.equal(replyCalls[1]?.data.reply_in_thread, true);

  // Plain send without replyToMessageId or threadId still uses im.v1.message.create.
  await feishuDriver.sendText('oc_chat_1', 'Top-level message');
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0]?.data.receive_id, 'oc_chat_1');

  // P2P quote message carrying root_id without thread_id MUST NOT pass threadId or set reply_in_thread.
  const inboundCaptured: InboundChannelMessage[] = [];
  await feishuDriver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
      message: {
        message_id: 'om_p2p_quote_2',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        root_id: 'om_p2p_quoted_root',
        message_type: 'text',
        content: JSON.stringify({ text: 'Quoted reply in P2P' }),
      },
    },
    {
      onMessage: async (m) => {
        inboundCaptured.push(m);
      },
    },
  );
  assert.equal(inboundCaptured.length, 1);
  assert.equal(inboundCaptured[0]?.threadId, undefined);
  await feishuDriver.sendText('oc_p2p_1', 'Normal P2P reply', 'om_p2p_quote_2', {
    threadId: inboundCaptured[0]?.threadId,
  });
  assert.equal(replyCalls.length, 3);
  assert.equal(replyCalls[2]?.path.message_id, 'om_p2p_quote_2');
  assert.equal('reply_in_thread' in (replyCalls[2]?.data ?? {}), false);

  // Genuine topic message records thread_id and root_id.
  await feishuDriver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
      message: {
        message_id: 'om_topic_msg_2',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        thread_id: 'omt_topic_real',
        root_id: 'om_topic_root_real',
        message_type: 'text',
        content: JSON.stringify({ text: 'Inside topic' }),
      },
    },
    {
      onMessage: async (m) => {
        inboundCaptured.push(m);
      },
    },
  );
  assert.equal(inboundCaptured[1]?.threadId, 'omt_topic_real');

  // Threaded reply failure (e.g. withdrawn root message or P2P chat) gracefully falls back to message.create.
  const fallbackCreateCalls: Array<{ params: Data; data: Data }> = [];
  (feishuDriver as unknown as { client: unknown }).client = {
    im: {
      v1: {
        message: {
          async reply() {
            throw new Error('withdrawn_or_not_thread');
          },
          async create(payload: { params: Data; data: Data }) {
            fallbackCreateCalls.push(payload);
            return { data: { message_id: `om_fallback_${fallbackCreateCalls.length}` } };
          },
        },
      },
    },
  };
  const fallbackWithReplyTo = await feishuDriver.sendText('oc_group_1', 'Fallback 1', 'om_topic_msg_2', {
    threadId: 'omt_topic_real',
  });
  assert.equal(fallbackWithReplyTo.messageId, 'om_fallback_1');
  const fallbackThreadOnly = await feishuDriver.sendText('oc_group_1', 'Fallback 2', undefined, {
    threadId: 'omt_topic_real',
  });
  assert.equal(fallbackThreadOnly.messageId, 'om_fallback_2');
  assert.equal(fallbackCreateCalls.length, 2);
  assert.equal(fallbackCreateCalls[0]?.data.receive_id, 'oc_group_1');
  assert.equal(fallbackCreateCalls[1]?.data.receive_id, 'oc_group_1');
});

test('R5-20: scheduler cold startup catches up recurring tasks within STARTUP_MISFIRE_GRACE_MS and marks older misses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-sched-'));
  const store = openWorkspace(root);
  let nowMs = Date.UTC(2026, 10, 27, 7, 0);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  runtime.configure(domains, {
    handlers: {},
    supportsReadOnly: () => true,
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.phase(attemptId, 'terminal');
      return { text: 'scheduled ok' };
    },
  });

  try {
    const bot = (await domains.handlers['bots.save']!({
      name: 'SchedBot',
      role: 'Runs daily checks.',
      permissionPolicy: 'workspace_auto',
    })) as { id: string };
    const scheduler = createScheduler(store, runtime, domains, () => nowMs);

    // Recurring daily schedule at 07:05 UTC.
    const withinGrace = (await scheduler.handlers['schedules.save']!({
      name: 'Daily Digest',
      owner: { kind: 'bot', id: bot.id },
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Summarize updates.',
      timeZone: 'UTC',
      frequency: 'daily',
      time: '07:05',
    })) as { id: string };

    // Simulate brief restart finishing 3 minutes after 07:05 UTC (inside 5-min STARTUP_MISFIRE_GRACE_MS).
    assert.equal(STARTUP_MISFIRE_GRACE_MS, 5 * 60_000);
    nowMs = Date.UTC(2026, 10, 27, 7, 8);
    scheduler.reconcile(true);
    scheduler.reconcile(true);

    const occWithin = store
      .list<Item & { scheduleId: string; status: string; runId?: string }>('schedule_occurrences')
      .filter((o) => o.scheduleId === withinGrace.id);
    assert.equal(occWithin.length, 1);
    assert.equal(occWithin[0]?.status, 'claimed');
    assert.ok(occWithin[0]?.runId);
    assert.equal(runtime.runs.get(occWithin[0]!.runId!)?.request.origin?.readOnlyCatchUp, false);

    // One-time schedules MUST NOT use the recurring 5-minute cold-start grace window:
    // once(catchUp: false) is marked missed when late on cold start, while once(catchUp: true) honors readOnlyCatchUp.
    nowMs = Date.UTC(2026, 10, 27, 7, 30);
    const onceNoCatchUp = (await scheduler.handlers['schedules.save']!({
      name: 'Once Strict',
      owner: { kind: 'bot', id: bot.id },
      mode: 'bot',
      targetId: bot.id,
      instruction: 'One-off without catchUp.',
      timeZone: 'UTC',
      frequency: 'once',
      date: '2026-11-27',
      time: '07:35',
      catchUp: false,
    })) as { id: string };
    const onceWithCatchUp = (await scheduler.handlers['schedules.save']!({
      name: 'Once CatchUp',
      owner: { kind: 'bot', id: bot.id },
      mode: 'bot',
      targetId: bot.id,
      instruction: 'One-off with read-only catchUp.',
      timeZone: 'UTC',
      frequency: 'once',
      date: '2026-11-27',
      time: '07:35',
      catchUp: true,
    })) as { id: string };

    // Cold start 10 minutes after 07:35 UTC (beyond 5-min cold-start grace window):
    // onceNoCatchUp marks missed (and stays active with terminalIssue), while onceWithCatchUp runs read-only catch-up.
    nowMs = Date.UTC(2026, 10, 27, 7, 45);
    scheduler.reconcile(true);

    const occOnceStrict = store
      .list<Item & { scheduleId: string; status: string; reason?: string }>('schedule_occurrences')
      .filter((o) => o.scheduleId === onceNoCatchUp.id);
    assert.equal(occOnceStrict.length, 1);
    assert.equal(occOnceStrict[0]?.status, 'missed');
    assert.equal(occOnceStrict[0]?.reason, 'APP_UNAVAILABLE');

    const occOnceCatchUp = store
      .list<Item & { scheduleId: string; status: string; runId?: string }>('schedule_occurrences')
      .filter((o) => o.scheduleId === onceWithCatchUp.id);
    assert.equal(occOnceCatchUp.length, 1);
    assert.equal(occOnceCatchUp[0]?.status, 'claimed');
    assert.ok(occOnceCatchUp[0]?.runId);
    assert.equal(runtime.runs.get(occOnceCatchUp[0]!.runId!)?.request.origin?.readOnlyCatchUp, true);

    // Schedule missed by 10 minutes (> STARTUP_MISFIRE_GRACE_MS) must still be marked missed.
    nowMs = Date.UTC(2026, 10, 27, 8, 0);
    const beyondGrace = (await scheduler.handlers['schedules.save']!({
      name: 'Hourly Check',
      owner: { kind: 'bot', id: bot.id },
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Check metrics.',
      timeZone: 'UTC',
      frequency: 'daily',
      time: '08:05',
    })) as { id: string };

    nowMs = Date.UTC(2026, 10, 27, 8, 15);
    scheduler.reconcile(true);
    const occBeyond = store
      .list<Item & { scheduleId: string; status: string; reason?: string }>('schedule_occurrences')
      .filter((o) => o.scheduleId === beyondGrace.id);
    assert.equal(occBeyond.length, 1);
    assert.equal(occBeyond[0]?.status, 'missed');
    assert.equal(occBeyond[0]?.reason, 'APP_UNAVAILABLE');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-34(Browser): tab activation avoids stealing watched window focus and unsent draft probe skips dirty tabs safely', async () => {
  // Tab focus rules.
  assert.equal(shouldActivateNewBrowserTab({ source: 'user', isProfileWindowWatched: true }), true);
  assert.equal(shouldActivateNewBrowserTab({ source: 'cdp_agent', isProfileWindowWatched: true }), false);
  assert.equal(shouldActivateNewBrowserTab({ source: 'cdp_agent', isProfileWindowWatched: false }), true);
  assert.equal(
    shouldActivateNewBrowserTab({
      source: 'popup',
      isProfileWindowWatched: true,
      openerTabId: 'tab-active',
      activeTabId: 'tab-active',
    }),
    true,
  );
  assert.equal(
    shouldActivateNewBrowserTab({
      source: 'popup',
      isProfileWindowWatched: true,
      openerTabId: 'tab-bg',
      activeTabId: 'tab-active',
    }),
    false,
  );
  assert.equal(
    shouldActivateNewBrowserTab({
      source: 'popup',
      isProfileWindowWatched: false,
      openerTabId: 'tab-bg',
      activeTabId: 'tab-active',
    }),
    true,
  );

  // Unsent form draft probe checks.
  assert.ok(UNSENT_FORM_DRAFT_PROBE_SCRIPT.includes('contenteditable'));
  assert.ok(UNSENT_FORM_DRAFT_PROBE_SCRIPT.includes('searchbox'));

  assert.equal(
    await probeWebContentsHasUnsentDraft({
      isDestroyed: () => false,
      executeJavaScript: async () => true,
    }),
    true,
  );
  assert.equal(
    await probeWebContentsHasUnsentDraft({
      isDestroyed: () => false,
      executeJavaScript: async () => false,
    }),
    false,
  );
  // Timeout fails open (false) without hanging.
  assert.equal(
    await probeWebContentsHasUnsentDraft(
      {
        isDestroyed: () => false,
        executeJavaScript: () => new Promise(() => {}),
      },
      25,
    ),
    false,
  );
  // Destroyed webContents immediately returns false.
  assert.equal(
    await probeWebContentsHasUnsentDraft({
      isDestroyed: () => true,
      executeJavaScript: async () => true,
    }),
    false,
  );
});

test('R5-31② & R5-32: Inbox routes delegated object_call attention to root entity and ensureDefaultWorkspace revokes rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r5-inbox-ws-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });

  try {
    // 1. Inbox entity resolution for delegated object_call BOT attention.
    const childRun: Run = {
      id: 'run-child-bot',
      version: 1,
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: 1_700_000_000_000,
      text: '',
      request: {
        requestId: 'req-child-1',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-child' },
        target: { sessionId: 'sess-internal-call' },
        input: { text: 'inspect' },
      },
    };
    store.put('runs', childRun);
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-delegated-1',
      version: 1,
      runId: childRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: 1_700_000_000_100,
      details: {
        toolName: 'run_shell',
        rootBotId: 'bot-root',
        rootSessionId: 'sess-root-interactive',
        rootRunId: 'run-root-1',
      },
    });

    const childFlowRun: Run = {
      id: 'run-child-flow-bot',
      version: 1,
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: 1_700_000_000_200,
      text: '',
      request: {
        requestId: 'req-child-2',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-child' },
        target: { sessionId: 'sess-internal-call-2' },
        input: { text: 'step' },
      },
    };
    store.put('runs', childFlowRun);
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-delegated-flow',
      version: 1,
      runId: childFlowRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: 1_700_000_000_300,
      details: {
        toolName: 'write_file',
        rootFlowId: 'flow-root-1',
        rootRunId: 'run-flow-root-1',
      },
    });

    const ctx: InboxSourceContext = {
      store,
      nowMs: 1_700_000_001_000,
      principalId: 'owner',
      activeBotIds: new Set(['bot-root', 'bot-child']),
      activeFlowIds: new Set(['flow-root-1']),
      activeGroupIds: new Set(),
      botNames: new Map([
        ['bot-root', 'Coordinator'],
        ['bot-child', 'Worker'],
      ]),
      flowNames: new Map([['flow-root-1', 'Release Flow']]),
      groupNames: new Map(),
      browserHandoffProfiles: new Set(),
      adapters: {},
    };
    const items = attentionSourceProvider.collect(ctx);
    const botDelegatedItem = items.find((i) => i.ref === 'att-delegated-1');
    assert.deepEqual(botDelegatedItem?.entity, {
      kind: 'bot',
      id: 'bot-root',
      name: 'Coordinator',
      sessionId: 'sess-root-interactive',
      runId: 'run-root-1',
    });

    const flowDelegatedItem = items.find((i) => i.ref === 'att-delegated-flow');
    assert.deepEqual(flowDelegatedItem?.entity, {
      kind: 'flow',
      id: 'flow-root-1',
      name: 'Release Flow',
      runId: 'run-flow-root-1',
    });

    // 2. R5-32: bots.ensureDefaultWorkspace(resetToDefault: true) revokes executor approval rules.
    const customWorkspace = mkdtempSync(join(tmpdir(), 'tidehand-r5-custom-ws-'));
    try {
      const bot = (await domains.handlers['bots.save']!({
        name: 'WorkspaceBot',
        role: 'Works in custom dir.',
        workspacePath: customWorkspace,
        permissionPolicy: 'workspace_auto',
      })) as { id: string; version: number; workspacePath?: string };

      const rules = createApprovalRules(store);
      rules.save({
        executor: { kind: 'bot', id: bot.id },
        scopeKey: 'shell:git status',
        scopeLabel: 'git status',
        toolName: 'run_shell',
        workspacePath: customWorkspace,
        policySnapshot: 'workspace_auto',
      });
      assert.equal(rules.listForExecutor({ kind: 'bot', id: bot.id }).length, 1);

      const resetBot = (await domains.handlers['bots.ensureDefaultWorkspace']!({
        id: bot.id,
        expectedVersion: bot.version,
        resetToDefault: true,
      })) as { id: string; workspacePath?: string };
      assert.notEqual(resetBot.workspacePath, customWorkspace);
      assert.equal(rules.listForExecutor({ kind: 'bot', id: bot.id }).length, 0);
    } finally {
      rmSync(customWorkspace, { recursive: true, force: true });
    }
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
