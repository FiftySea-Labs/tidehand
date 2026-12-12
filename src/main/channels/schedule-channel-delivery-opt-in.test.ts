import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Run } from '../../shared/host';
import { STORE_TABLES, type ChannelOutboundDeliveryRecord } from '../../shared/store-tables';
import { createBots } from '../domains/bots';
import { executeChannelOutboundTool } from '../domains/channel-outbound-tools';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { listUnifiedScheduleOccurrences } from '../schedules/occurrence-history';
import { openWorkspace } from '../storage/sqlite';
import { createChannels } from './index';
import type { ChannelRecord } from './types';

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMemorySecrets() {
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

test('new channels default pushSchedules and pushFollowUps to false, and legacy un-scoped pushSchedules=true stops implicit broadcast', async () => {
  const root = makeTempDir('tidehand-sched-ch-optin-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const secrets = makeMemorySecrets();
  const sent: Array<{ channelId: string; chatId: string; text: string }> = [];

  try {
    store.put('bots', { id: 'bot-a', name: 'Adou', archived: false, version: 1, role: 'assistant', historyEpoch: 1 });

    const channels = createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: () => ({ sessionId: 's1', messageId: 'm1', runId: 'r1' }),
        getAttention: () => undefined,
        respondAttention: () => {},
      },
      (ch) => ({
        supportsInteractiveCards: false,
        start: async () => ({}),
        stop: async () => {},
        sendText: async (chatId, text) => {
          sent.push({ channelId: ch.id, chatId, text });
          return { messageId: `m-${sent.length}` };
        },
        sendApprovalCard: async () => ({}),
      }),
    );

    // 1. Newly saved channel omits push toggles -> all default false.
    const saved = (await channels.handlers['channels.save']!({
      platform: 'weixin',
      name: 'Personal WeChat',
      enabled: true,
      credentials: { botToken: 'wx-token-1' },
      defaultBotId: 'bot-a',
      ownerUserId: 'wx-owner@im.wechat',
      ownerDmChatId: 'wx-owner@im.wechat',
    })) as ChannelRecord;

    assert.equal(saved.pushSchedules, false);
    assert.equal(saved.pushFollowUps, false);
    assert.equal(saved.pushScheduleApprovals, false);
    assert.equal(saved.pushSchedulesScope, 'explicit_only');

    // 2. Simulate a legacy channel stored by an older version with `pushSchedules: true` and NO `pushSchedulesScope`.
    store.put<ChannelRecord>(STORE_TABLES.channels, {
      id: 'legacy-wx',
      version: 1,
      platform: 'weixin',
      name: 'Legacy WeChat',
      enabled: true,
      status: 'connected',
      defaultBotId: 'bot-a',
      ownerUserId: 'wx-owner@im.wechat',
      ownerDmChatId: 'wx-owner@im.wechat',
      allowedUsers: [],
      groupPolicy: 'disabled',
      pushSchedules: true,
      pushFollowUps: true,
      secretRef: saved.secretRef,
      secretNames: ['botToken'],
      updatedAt: Date.now(),
    });
    await channels.startAll();

    const listed = channels.handlers['channels.list']!({}) as ChannelRecord[];
    const legacyView = listed.find((c) => c.id === 'legacy-wx');
    assert.equal(legacyView?.pushSchedules, false, 'Legacy un-scoped pushSchedules=true must appear off');

    // Legacy desktop schedule (no channelDelivery field) must NOT broadcast to legacy-wx or saved.
    store.put('bot_sessions', {
      id: 'desktop-sess',
      version: 1,
      botId: 'bot-a',
      title: 'Desktop chat',
      purpose: 'chat',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextSeq: 1,
      completedSeq: 0,
    });
    store.put('schedules', {
      id: 'sched-legacy',
      version: 1,
      owner: { kind: 'bot', id: 'bot-a' },
      name: 'Daily Notion Sync',
      mode: 'bot',
      targetId: 'bot-a',
      sessionId: 'desktop-sess',
      instruction: 'Sync Notion',
      enabled: true,
      frequency: 'daily',
      time: '22:00',
      timeZone: 'Asia/Shanghai',
    });

    const legacyRun: Run = {
      id: 'run-legacy-1',
      request: {
        requestId: 'req-legacy-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-a' },
        target: { sessionId: 'desktop-sess' },
        origin: { scheduleId: 'sched-legacy', sourceLabel: 'Daily Notion Sync' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: 'Sync completed with no writes.',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    channels.onRunSettled(legacyRun);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sent.length, 0, 'Legacy un-scoped WeChat channel must not receive desktop schedule broadcasts');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('per-schedule channelDelivery routes BOT & Flow runs, suppresses trials, mirrors to channel session, appends card hint, and records failures', async () => {
  const root = makeTempDir('tidehand-sched-ch-delivery-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const secrets = makeMemorySecrets();
  const bots = createBots(
    store,
    runtime.runs,
    () => ({ epoch: 1, items: [] }),
    () => [],
  );
  const sent: Array<{ channelId: string; chatId: string; text: string }> = [];
  let failNextWithCode: string | undefined;

  try {
    const bot = bots.handlers['bots.save']!({ name: '阿斗', role: 'Assistant' }) as { id: string };
    store.put('flows', {
      id: 'flow-daily',
      name: '每日简报流程',
      definition: { name: '每日简报流程' },
      archived: false,
    });

    const channels = createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: (params) => bots.submitChannelMessage(params),
        mirrorScheduledPushToChannelSession: (params) => bots.mirrorChannelScheduledPush(params),
        getAttention: () => undefined,
        respondAttention: () => {},
      },
      (ch) => ({
        supportsInteractiveCards: false,
        start: async () => ({}),
        stop: async () => {},
        sendText: async (chatId, text) => {
          if (failNextWithCode) {
            const code = failNextWithCode;
            failNextWithCode = undefined;
            throw new HostError(code);
          }
          sent.push({ channelId: ch.id, chatId, text });
          return { messageId: `wx-msg-${sent.length}` };
        },
        sendApprovalCard: async () => ({}),
      }),
    );

    // Channel created with pushSchedules=false (default).
    const wx = (await channels.handlers['channels.save']!({
      platform: 'weixin',
      name: '个人微信',
      enabled: true,
      credentials: { botToken: 'wx-tok-2' },
      defaultBotId: bot.id,
      ownerUserId: 'wx-u1@im.wechat',
      ownerDmChatId: 'wx-u1@im.wechat',
    })) as ChannelRecord;
    await channels.startAll();

    // Desktop chat session + explicit schedule selecting WeChat.
    const desktopSess = bots.createChatSession(bot.id, '桌面工作台');
    store.put('schedules', {
      id: 'sched-explicit',
      version: 1,
      owner: { kind: 'bot', id: bot.id },
      name: '每日整理',
      mode: 'bot',
      targetId: bot.id,
      sessionId: desktopSess,
      instruction: 'Check Notion',
      channelDelivery: { mode: 'selected', channelIds: [wx.id] },
      enabled: true,
      frequency: 'daily',
      time: '22:00',
      timeZone: 'Asia/Shanghai',
    });

    // 1. Manual schedule_trial must NEVER push to external IM.
    const trialRun: Run = {
      id: 'run-trial-1',
      request: {
        requestId: 'req-trial-1',
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: desktopSess },
        origin: { scheduleId: 'sched-explicit', sourceLabel: '每日整理' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: '试运行输出',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    channels.onRunSettled(trialRun);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sent.length, 0, 'Manual schedule_trial must never push to external IM');

    // 2. Scheduled run with interactive card pushes with fallback note and mirrors into WeChat channel session.
    const schedRun: Run = {
      id: 'run-sched-1',
      request: {
        requestId: 'req-sched-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: desktopSess },
        origin: { scheduleId: 'sched-explicit', sourceLabel: '每日整理', scheduledForUtc: 1797084000000 },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: '今日整理完成，无新增文档。',
      uiBlocks: [{ id: 'block-1', kind: 'a2ui', surfaceId: 'card-1', messages: [] }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('runs', schedRun);
    store.put('schedule_occurrences', {
      id: 'sched-explicit:1797084000000',
      scheduleId: 'sched-explicit',
      scheduleVersion: 1,
      scheduledForUtc: 1797084000000,
      nominalLocal: '2026-12-12T22:00',
      status: 'claimed',
      runId: schedRun.id,
    });

    channels.onRunSettled(schedRun);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.chatId, 'wx-u1@im.wechat');
    assert.match(sent[0]!.text, /\[Scheduled · 阿斗\]/);
    assert.match(sent[0]!.text, /含交互卡片，请在搭把手桌面端或手机端查看并操作/);

    // Verify mirrored message landed in the WeChat DM session with schedule_push trigger attribution.
    const channelSessions = store
      .list<{ id: string; botId: string; purpose: string; purposeRef?: string; lastAssistantMessageAt?: number }>(
        STORE_TABLES.bot_sessions,
      )
      .filter((s) => s.botId === bot.id && s.purpose === 'channel');
    assert.equal(channelSessions.length, 1);
    assert.equal(channelSessions[0]!.purposeRef, `channel:${wx.id}:dm:wx-u1@im.wechat`);
    assert.equal(channelSessions[0]!.lastAssistantMessageAt, undefined, 'Mirror must not bump unread timestamp');

    const mirroredMsgs = bots.sessionMessages(bot.id, channelSessions[0]!.id);
    assert.equal(mirroredMsgs.length, 1);
    assert.equal(mirroredMsgs[0]!.trigger?.kind, 'schedule_push');
    assert.equal(mirroredMsgs[0]!.trigger?.label, '每日整理');
    assert.equal(mirroredMsgs[0]!.trigger?.sourceId, 'sched-explicit');

    // Verify occurrence history attaches delivery receipt for owner, strips it for non-owner.
    const ownerOccs = listUnifiedScheduleOccurrences(store, runtime, { scheduleId: 'sched-explicit' });
    assert.equal(ownerOccs[0]?.channelDeliveries?.length, 1);
    assert.equal(ownerOccs[0]?.channelDeliveries?.[0]?.status, 'sent');
    assert.equal(ownerOccs[0]?.channelDeliveries?.[0]?.channelName, '个人微信');

    // 3. Flow schedule with explicit channelDelivery pushes even though executor is a Flow!
    store.put('schedules', {
      id: 'sched-flow',
      version: 1,
      owner: { kind: 'flow', id: 'flow-daily' },
      name: '每日流程简报',
      mode: 'flow',
      targetId: 'flow-daily',
      channelDelivery: { mode: 'selected', channelIds: [wx.id] },
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });
    const flowRun: Run = {
      id: 'run-flow-1',
      request: {
        requestId: 'req-flow-1',
        trigger: 'schedule',
        executor: { kind: 'flow', id: 'flow-daily' },
        target: { flowId: 'flow-daily' },
        origin: { scheduleId: 'sched-flow', sourceLabel: '每日流程简报' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: '流程汇总已完成。',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    channels.onRunSettled(flowRun);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 2);
    assert.match(sent[1]!.text, /\[Scheduled · 每日简报流程\]/);

    // 4. Send failure records structured failed status + errorCode (no silent rollback) and allows retry!
    failNextWithCode = 'WEIXIN_REPLY_WINDOW_EXPIRED';
    const failRun: Run = {
      id: 'run-fail-1',
      request: {
        requestId: 'req-fail-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: desktopSess },
        origin: { scheduleId: 'sched-explicit', sourceLabel: '每日整理' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: '窗口过期测试',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    channels.onRunSettled(failRun);
    await new Promise((r) => setTimeout(r, 30));
    const failedLedger = store.get<ChannelOutboundDeliveryRecord>(
      STORE_TABLES.channel_outbound_deliveries,
      `reply:${failRun.id}:${wx.id}`,
    );
    assert.equal(failedLedger?.status, 'failed');
    assert.equal(failedLedger?.errorCode, 'WEIXIN_REPLY_WINDOW_EXPIRED');

    // Retry after failure can re-claim and succeed.
    channels.onRunSettled(failRun);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 3);
    const recoveredLedger = store.get<ChannelOutboundDeliveryRecord>(
      STORE_TABLES.channel_outbound_deliveries,
      `reply:${failRun.id}:${wx.id}`,
    );
    assert.equal(recoveredLedger?.status, 'sent');

    // 5. Schedule bound directly to the WeChat DM session pushes once and does NOT duplicate-mirror.
    const imSessionId = channelSessions[0]!.id;
    const msgCountBeforeImSched = bots.sessionMessages(bot.id, imSessionId).length;
    store.put('schedules', {
      id: 'sched-bound-im',
      version: 1,
      owner: { kind: 'bot', id: bot.id },
      name: '微信内建提醒',
      mode: 'bot',
      targetId: bot.id,
      sessionId: imSessionId,
      instruction: 'Remind me',
      channelDelivery: { mode: 'bound_channel' },
      enabled: true,
      frequency: 'daily',
      time: '08:00',
      timeZone: 'Asia/Shanghai',
    });
    const boundImRun: Run = {
      id: 'run-bound-im-1',
      request: {
        requestId: 'req-bound-im-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: imSessionId },
        origin: { scheduleId: 'sched-bound-im', sourceLabel: '微信内建提醒' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 1,
      text: '喝水提醒',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    channels.onRunSettled(boundImRun);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 4);
    assert.equal(
      bots.sessionMessages(bot.id, imSessionId).length,
      msgCountBeforeImSched,
      'Schedules bound directly to the channel DM session must not double-mirror',
    );

    // 6. Autonomous channel_send_message permits owner_dm when schedule explicitly authorizes that channel.
    const toolRes = await executeChannelOutboundTool({
      store,
      execution: {
        run: schedRun,
        signal: new AbortController().signal,
        log: () => {},
        progress: () => {},
        attention: async () => ({ decision: 'allow' }),
      } as unknown as Parameters<typeof executeChannelOutboundTool>[0]['execution'],
      name: 'channel_send_message',
      input: { channelId: wx.id, chatId: 'wx-u1@im.wechat', text: 'Explicit tool alert' },
      intent: () => {},
      channelBridge: channels.outboundBridge,
      approve: async () => {
        throw new Error('Should not prompt for explicitly authorized schedule channel');
      },
    });
    assert.equal(toolRes.delivered, true);

    // 7. Non-owner principal cannot save schedule with non-none channelDelivery.
    const scheduler = createScheduler(store, runtime, {
      handlers: {},
      ensureSession: bots.ensureSession,
      createChatSession: bots.createChatSession,
      prepare: bots.prepare,
      settle: bots.settle,
      callTool: async () => ({}),
    });
    assert.throws(
      () =>
        scheduler.handlers['schedules.save']!({
          name: 'Member attempt',
          mode: 'bot',
          owner: { kind: 'bot', id: bot.id },
          targetId: bot.id,
          instruction: 'Test',
          frequency: 'daily',
          time: '10:00',
          timeZone: 'Asia/Shanghai',
          channelDelivery: { mode: 'selected', channelIds: [wx.id] },
          origin: { principalId: 'member-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR regressions: channel_send_message guardrails, cross-BOT defaultBot mirror, CHANNEL_REBOUND ledger, settled callback, and non-owner omit', async () => {
  const root = makeTempDir('tidehand-sched-ch-cr-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const secrets = makeMemorySecrets();
  try {
    const bots = createBots(
      store,
      runtime.runs,
      () => ({ epoch: 1, items: [] }),
      () => [],
    );
    const botA = bots.handlers['bots.save']!({ name: '阿斗', role: '默认助手' }) as { id: string };
    const botB = bots.handlers['bots.save']!({ name: '采采', role: '复盘助手' }) as { id: string };

    const sent: Array<{ chatId: string; text: string }> = [];
    const settledEvents: Array<{
      runId: string;
      scheduleId?: string;
      channelId: string;
      status: string;
      errorCode?: string;
    }> = [];
    const channels = createChannels(
      store,
      runtime.runs,
      secrets,
      {
        submitBotMessage: () => ({ runId: 'r-unused', sessionId: 's-unused', messageId: 'm-unused' }),
        respondAttention: () => ({}),
        getAttention: () => undefined,
        mirrorScheduledPushToChannelSession: (params) => bots.mirrorChannelScheduledPush(params),
        onScheduleDeliverySettled: (ev) => settledEvents.push(ev),
        listRunAttachments: (runId) =>
          runId === 'run-cross-bot'
            ? [{ id: 'att-1', name: 'report.pdf', mimeType: 'application/pdf', kind: 'file', bytes: 1024 }]
            : [],
      },
      () => ({
        supportsInteractiveCards: false,
        start: async () => ({}),
        stop: async () => {},
        sendText: async (chatId, text) => {
          sent.push({ chatId, text });
          return { messageId: `m-${sent.length}` };
        },
        sendApprovalCard: async () => ({}),
      }),
    );

    // Enable channel with explicit broadcast enabled to test `{ mode: 'none' }` precedence too.
    const wx = (await channels.handlers['channels.save']!({
      platform: 'weixin',
      name: '个人微信',
      enabled: true,
      defaultBotId: botA.id,
      pushSchedules: true,
      credentials: { botToken: 'wx-tok-cr' },
    })) as { id: string };
    const storedWx = store.get<ChannelRecord>(STORE_TABLES.channels, wx.id)!;
    store.put(STORE_TABLES.channels, {
      ...storedWx,
      ownerDmChatId: 'wx-owner-1@im.wechat',
      ownerUserId: 'wx-owner-1@im.wechat',
      status: 'connected',
    });

    // Save a schedule on botB that explicitly pushes to wx (whose defaultBotId is botA).
    store.put(STORE_TABLES.schedules, {
      id: 'sched-cross',
      version: 1,
      name: '每日复盘',
      mode: 'bot',
      targetId: botB.id,
      owner: { kind: 'bot', id: botB.id },
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      channelDelivery: { mode: 'selected', channelIds: [wx.id] },
    });
    const crossRun = {
      id: 'run-cross-bot',
      status: 'succeeded',
      lastSeq: 1,
      text: '今日复盘已完成，请查收报告。',
      request: {
        executor: { kind: 'bot', id: botB.id },
        target: { sessionId: 'desktop-sess-b' },
        trigger: 'schedule',
        origin: { scheduleId: 'sched-cross', sourceLabel: '每日复盘', scheduledForUtc: Date.now() },
      },
      result: { text: '今日复盘已完成，请查收报告。' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;

    channels.onRunSettled(crossRun);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // P0-3 + P2-1 + P1-1: delivered with attachment note, settled event fired, mirrored ONLY onto botA (channel defaultBotId) with executor label, zero orphan sessions on botB.
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.text, /含交付附件，请在搭把手查看/);
    assert.equal(settledEvents.length, 1);
    assert.equal(settledEvents[0]!.status, 'sent');
    const allSessions = store.list<{ id: string; botId: string; purpose?: string }>(STORE_TABLES.bot_sessions);
    const botAChannelSessions = allSessions.filter((s) => s.botId === botA.id && s.purpose === 'channel');
    const botBChannelSessions = allSessions.filter((s) => s.botId === botB.id && s.purpose === 'channel');
    assert.equal(botAChannelSessions.length, 1, 'Mirror must land in channel.defaultBotId (botA)');
    assert.equal(botBChannelSessions.length, 0, 'Cross-BOT push must not create an orphan channel session on botB');
    const botAMsgs = bots.sessionMessages(botA.id, botAChannelSessions[0]!.id);
    assert.equal(botAMsgs.length, 1);
    assert.equal(botAMsgs[0]!.trigger?.kind, 'schedule_push');
    assert.equal(botAMsgs[0]!.trigger?.label, '采采 · 每日复盘');

    // P0-2a: Manual schedule_trial must NEVER bypass approval in channel_send_message even when schedule authorizes channel.
    const trialRun: Run = {
      ...crossRun,
      id: 'run-trial-block',
      request: { ...crossRun.request, trigger: 'schedule_trial' },
    };
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution: {
            run: trialRun,
            signal: new AbortController().signal,
            log: () => {},
            progress: () => {},
            attention: async () => ({ decision: 'allow' }),
          } as unknown as Parameters<typeof executeChannelOutboundTool>[0]['execution'],
          name: 'channel_send_message',
          input: { channelId: wx.id, chatId: 'wx-owner-1@im.wechat', text: 'Should be blocked' },
          intent: () => {},
          channelBridge: channels.outboundBridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CHANNEL_PUSH_NOT_PERMITTED',
    );

    // P0-2b: Explicit `{ mode: 'none' }` must block channel_send_message even when channel broadcast is enabled.
    store.put(STORE_TABLES.schedules, {
      id: 'sched-explicit-none',
      version: 1,
      name: '仅应用内',
      mode: 'bot',
      targetId: botA.id,
      owner: { kind: 'bot', id: botA.id },
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      channelDelivery: { mode: 'none' },
    });
    const noneRun = {
      id: 'run-none-block',
      status: 'running',
      lastSeq: 1,
      text: '',
      request: {
        executor: { kind: 'bot', id: botA.id },
        target: { sessionId: 'desktop-sess-a' },
        trigger: 'schedule',
        origin: { scheduleId: 'sched-explicit-none' },
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution: {
            run: noneRun,
            signal: new AbortController().signal,
            log: () => {},
            progress: () => {},
            attention: async () => ({ decision: 'allow' }),
          } as unknown as Parameters<typeof executeChannelOutboundTool>[0]['execution'],
          name: 'channel_send_message',
          input: { channelId: wx.id, chatId: 'wx-owner-1@im.wechat', text: 'Should be blocked by none' },
          intent: () => {},
          channelBridge: channels.outboundBridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CHANNEL_PUSH_NOT_PERMITTED',
    );

    // P0-2c + P1-4: Rebinding channel to a new ownerDmChatId must block both channel_send_message AND bound_channel fan-out with CHANNEL_REBOUND ledger record.
    store.put(STORE_TABLES.schedules, {
      id: 'sched-bound-old',
      version: 1,
      name: '微信内建提醒',
      mode: 'bot',
      targetId: botA.id,
      owner: { kind: 'bot', id: botA.id },
      sessionId: botAChannelSessions[0]!.id,
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      channelDelivery: { mode: 'bound_channel' },
    });
    const beforeRebind = store.get<ChannelRecord>(STORE_TABLES.channels, wx.id)!;
    store.put(STORE_TABLES.channels, {
      ...beforeRebind,
      ownerDmChatId: 'wx-owner-new@im.wechat',
      ownerUserId: 'wx-owner-new@im.wechat',
    });
    const reboundRun = {
      id: 'run-rebound',
      status: 'succeeded',
      lastSeq: 1,
      text: '不该发给新账号的提醒',
      request: {
        executor: { kind: 'bot', id: botA.id },
        target: { sessionId: botAChannelSessions[0]!.id },
        trigger: 'schedule',
        origin: { scheduleId: 'sched-bound-old', sourceLabel: '微信内建提醒' },
      },
      result: { text: '不该发给新账号的提醒' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Run;
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution: {
            run: reboundRun,
            signal: new AbortController().signal,
            log: () => {},
            progress: () => {},
            attention: async () => ({ decision: 'allow' }),
          } as unknown as Parameters<typeof executeChannelOutboundTool>[0]['execution'],
          name: 'channel_send_message',
          input: { channelId: wx.id, chatId: 'wx-owner-new@im.wechat', text: 'Should not reach new owner' },
          intent: () => {},
          channelBridge: channels.outboundBridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CHANNEL_PUSH_NOT_PERMITTED',
    );
    channels.onRunSettled(reboundRun);
    assert.equal(sent.length, 1, 'Rebound bound_channel must not send to new account');
    const reboundRecord = store.get<ChannelOutboundDeliveryRecord>(
      STORE_TABLES.channel_outbound_deliveries,
      `reply:run-rebound:${wx.id}`,
    );
    assert.equal(reboundRecord?.status, 'failed');
    assert.equal(reboundRecord?.errorCode, 'CHANNEL_REBOUND');
    assert.equal(settledEvents.at(-1)?.errorCode, 'CHANNEL_REBOUND');

    // P1-6: Non-owner editing an existing schedule without passing channelDelivery preserves existing channelDelivery without throwing FORBIDDEN.
    const scheduler = createScheduler(store, runtime, {
      handlers: {},
      ensureSession: bots.ensureSession,
      createChatSession: bots.createChatSession,
      prepare: bots.prepare,
      settle: bots.settle,
      callTool: async () => ({}),
    });
    const edited = scheduler.handlers['schedules.save']!({
      id: 'sched-cross',
      expectedVersion: 1,
      name: '每日复盘（成员改名）',
      mode: 'bot',
      owner: { kind: 'bot', id: botB.id },
      targetId: botB.id,
      instruction: '保留原配置',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'Asia/Shanghai',
      origin: { principalId: 'member-1' },
    }) as { channelDelivery?: { mode: string; channelIds?: string[] } };
    assert.deepEqual(edited.channelDelivery, { mode: 'selected', channelIds: [wx.id] });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
