import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Run, Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { DingTalkChannelDriver } from './dingtalk';
import { DiscordChannelDriver } from './discord';
import { FeishuChannelDriver } from './feishu';
import {
  breakTripleBackticks,
  IM_APPROVAL_SUMMARY_BUDGETS,
  IM_APPROVAL_TRUNCATION_NOTICE,
  normalizeImApprovalCardSpec,
} from './im-approval-guard';
import { createChannels } from './index';
import { SlackChannelDriver } from './slack';
import { TelegramChannelDriver } from './telegram';
import type { ApprovalCardSpec, ChannelDriver, ChannelDriverCallbacks, ChannelRecord } from './types';
import { WeComChannelDriver, type WeComWsClientLike } from './wecom';
import { WeixinChannelDriver } from './weixin/driver';
import { WeixinRuntimeStore } from './weixin/runtime-store';

test('breakTripleBackticks neutralizes 3-backtick and 4+-backtick fences without leaving any raw triple backticks', () => {
  assert.equal(breakTripleBackticks('echo ``` && rm -rf /'), 'echo `\u200B`` && rm -rf /');
  const fourTicks = breakTripleBackticks('````sh\nwhoami\n````');
  assert.equal(fourTicks.includes('```'), false);
  const sixTicks = breakTripleBackticks('``````');
  assert.equal(sixTicks.includes('```'), false);
});

test('all 7 IM channel drivers escape triple backticks, place tool/executor identity at top, and strip Allow buttons when truncated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-im-approval-drivers-'));
  const store = openWorkspace(dir);
  try {
    // 1. Feishu
    const feishuPayloads: string[] = [];
    const feishu = new FeishuChannelDriver('ch-feishu', {
      clientFactory: () =>
        ({
          request: async () => ({ bot: { open_id: 'ou_bot', app_name: 'FeishuBot' } }),
          im: {
            v1: {
              message: {
                create: async (req: { data: { content: string } }) => {
                  feishuPayloads.push(req.data.content);
                  return { data: { message_id: `om_${feishuPayloads.length}` } };
                },
              },
            },
          },
        }) as never,
      wsClientFactory: () => ({ start: async () => {}, close: () => {} }) as never,
    });
    await feishu.start(
      { appId: 'cli_1', appSecret: 'sec_1' },
      {},
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    await feishu.sendApprovalCard('oc_chat', {
      attentionId: 'att-fs-norm',
      title: 'run_shell ```',
      executorName: 'Deploy BOT',
      summary: 'echo ```hello```',
      sessionApprovalEligible: true,
    });
    const feishuNormal = JSON.parse(feishuPayloads[0]!) as {
      header: { title: { content: string } };
      elements: Array<{ tag: string; content?: string; actions?: Array<{ text: { content: string } }> }>;
    };
    assert.equal(feishuNormal.header.title.content.includes('```'), false);
    assert.ok(feishuNormal.elements[0]?.content?.startsWith('**BOT**: Deploy BOT'));
    assert.equal(feishuNormal.elements[0]?.content?.includes('```'), false);
    assert.equal(feishuNormal.elements[1]?.actions?.length, 3);

    await feishu.sendApprovalCard('oc_chat', {
      attentionId: 'att-fs-trunc',
      title: 'run_shell',
      executorName: 'Deploy BOT',
      summary: 'x'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.feishu + 200),
      sessionApprovalEligible: true,
    });
    const feishuTrunc = JSON.parse(feishuPayloads[1]!) as typeof feishuNormal;
    assert.ok(feishuTrunc.elements[0]?.content?.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    assert.deepEqual(
      feishuTrunc.elements[1]?.actions?.map((a) => a.text.content),
      ['Decline'],
    );
    await feishu.stop();

    // 2. Telegram
    const telegramBodies: Array<Record<string, unknown>> = [];
    const telegram = new TelegramChannelDriver('ch-tg', {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/getMe')) {
          return new Response(JSON.stringify({ ok: true, result: { id: 101, username: 'tg_bot' } }), { status: 200 });
        }
        if (u.endsWith('/getUpdates')) {
          return await new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            });
          });
        }
        telegramBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: telegramBodies.length } }), {
          status: 200,
        });
      }) as typeof fetch,
    });
    await telegram.start({ botToken: '123:abc' }, {}, { onStatus: () => {}, onMessage: () => {}, onAction: () => {} });
    await telegram.sendApprovalCard('999', {
      attentionId: 'att-tg-trunc',
      title: 'run_shell',
      executorName: 'Ops BOT',
      summary: `${'echo safe; '.repeat(350)}\n\`\`\`\nrm -rf /`,
      sessionApprovalEligible: true,
    });
    const tgSent = telegramBodies[0]!;
    const tgText = String(tgSent.text);
    assert.ok(tgText.startsWith('[Approval Required] run_shell\nBOT: Ops BOT\n'));
    assert.equal(tgText.includes('```'), false);
    assert.ok(tgText.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    const tgMarkup = tgSent.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> };
    assert.deepEqual(
      tgMarkup.inline_keyboard.flat().map((b) => b.text),
      ['Decline'],
    );
    await telegram.stop();

    // 3. Slack
    const slackBodies: Array<Record<string, unknown>> = [];
    const slack = new SlackChannelDriver('ch-slack', {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/auth.test')) {
          return new Response(JSON.stringify({ ok: true, user_id: 'U_BOT', user: 'slackbot' }), { status: 200 });
        }
        slackBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, ts: '1700000000.001' }), { status: 200 });
      }) as typeof fetch,
    });
    await slack.start({ botToken: 'xoxb-1' }, {}, { onStatus: () => {}, onMessage: () => {}, onAction: () => {} });
    await slack.sendApprovalCard('C123', {
      attentionId: 'att-sl-trunc',
      title: 'run_shell',
      executorName: 'Slack Executor',
      summary: `\`\`\`\n${'a'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.slack + 100)}`,
      sessionApprovalEligible: true,
    });
    const slackBlocks = slackBodies[0]!.blocks as Array<{
      type: string;
      text?: { text: string };
      elements?: Array<{ text: { text: string }; action_id: string }>;
    }>;
    assert.ok(slackBlocks[0]?.text?.text.startsWith('*run_shell*\n_BOT: Slack Executor_\n'));
    assert.equal(slackBlocks[0]?.text?.text.includes('```'), false);
    assert.ok(slackBlocks[0]?.text?.text.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    assert.deepEqual(
      slackBlocks[1]?.elements?.map((e) => e.action_id),
      ['tidehand_deny'],
    );
    await slack.stop();

    // 4. Discord
    const discordBodies: Array<Record<string, unknown>> = [];
    const discord = new DiscordChannelDriver('ch-discord', {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/users/@me')) {
          return new Response(JSON.stringify({ id: 'D_BOT', username: 'discbot' }), { status: 200 });
        }
        if (u.endsWith('/gateway/bot')) {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        discordBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'm_disc_1' }), { status: 200 });
      }) as typeof fetch,
    });
    await discord.start({ botToken: 'disc-tok' }, {}, { onStatus: () => {}, onMessage: () => {}, onAction: () => {} });
    await discord.sendApprovalCard('chan_1', {
      attentionId: 'att-dc-trunc',
      title: 'run_shell',
      executorName: 'Discord Executor',
      summary: 'z'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.discord + 100),
      sessionApprovalEligible: true,
    });
    const dcContent = String(discordBodies[0]!.content);
    assert.ok(dcContent.startsWith('**run_shell** (Discord Executor)\n'));
    assert.ok(dcContent.length <= 2_000, `Discord message content must stay <= 2000 chars, got ${dcContent.length}`);
    assert.ok(dcContent.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    const dcComponents = (discordBodies[0]!.components as Array<{ components: Array<{ label: string }> }>)[0]!
      .components;
    assert.deepEqual(
      dcComponents.map((c) => c.label),
      ['Decline'],
    );
    await discord.stop();

    // 5. WeCom WS template_card
    const wecomSent: unknown[] = [];
    const wecom = new WeComChannelDriver('ch-wecom', {
      wsClientFactory: () =>
        ({
          connect: () => {},
          disconnect: () => {},
          on: () => {},
          sendMessage: async (_chatId: string, body: unknown) => {
            wecomSent.push(body);
          },
        }) as unknown as WeComWsClientLike,
    });
    await wecom.start(
      { botId: 'wc_bot', secret: 'wc_sec' },
      {},
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    await wecom.sendApprovalCard('wc_user', {
      attentionId: 'att-wc-trunc',
      title: 'run_shell',
      executorName: 'WeCom Executor',
      summary: 'w'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.wecom + 80),
      sessionApprovalEligible: true,
    });
    const wcCard = (
      wecomSent[0] as { template_card: { button_list: Array<{ text: string }>; quote_area?: { quote_text?: string } } }
    ).template_card;
    assert.deepEqual(
      wcCard.button_list.map((b) => b.text),
      ['Decline'],
    );
    assert.ok(wcCard.quote_area?.quote_text?.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    await wecom.stop();

    // 6. DingTalk Stream
    const dingBodies: string[] = [];
    const dingtalk = new DingTalkChannelDriver('ch-ding', {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes('/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'dt_tok', expireIn: 7200 }), { status: 200 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { msgParam?: string };
        const msgParam = JSON.parse(parsed.msgParam ?? '{}') as { text?: string };
        dingBodies.push(msgParam.text ?? '');
        return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
      }) as typeof fetch,
      dwClientFactory: () => ({
        registerCallbackListener: () => {},
        connect: async () => {},
        disconnect: () => {},
        socketCallBackResponse: () => {},
      }),
    });
    await dingtalk.start(
      { clientId: 'dt_id', clientSecret: 'dt_sec' },
      {},
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    await dingtalk.sendApprovalCard('staff_1', {
      attentionId: 'att-dt-trunc',
      title: 'run_shell',
      executorName: 'Ding BOT',
      summary: 'echo ```sneaky```',
      truncated: true,
      sessionApprovalEligible: true,
    });
    assert.ok(dingBodies[0]?.startsWith('### [Approval Required] run_shell\n- BOT: Ding BOT'));
    assert.equal(dingBodies[0]?.includes('```'), false);
    assert.equal(dingBodies[0]?.includes('1 - Allow once'), false);
    assert.equal(dingBodies[0]?.includes('3 - Allow for session'), false);
    assert.ok(dingBodies[0]?.includes('2 - Decline'));
    await dingtalk.stop();

    // 7. Weixin iLink
    const wxSentTexts: string[] = [];
    const wxRuntime = new WeixinRuntimeStore(store);
    const weixin = new WeixinChannelDriver('ch-wx', {
      runtimeStore: wxRuntime,
      chunkPaceMs: 0,
      idlePollDelayMs: 0,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('getupdates')) {
          return await new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            });
          });
        }
        if (u.includes('sendmessage')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            msg?: { item_list?: Array<{ text_item?: { text?: string } }> };
          };
          wxSentTexts.push(body.msg?.item_list?.[0]?.text_item?.text ?? '');
        }
        return new Response(JSON.stringify({ ret: 0, errcode: 0 }), { status: 200 });
      }) as never,
    });
    await weixin.start(
      { botToken: 'wx_tok' },
      { bindingEpoch: 'ep1' },
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    weixin.onAuthorizedInbound('wx_owner', 'ctx_tok_1');
    await weixin.sendApprovalCard('wx_owner', {
      attentionId: 'att-wx-trunc',
      title: 'run_shell',
      executorName: 'WeChat BOT',
      summary: 'q'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.weixin + 200),
      sessionApprovalEligible: true,
    });
    assert.equal(wxSentTexts.length, 1, 'truncated WeChat approval card must fit in a single message');
    assert.ok(wxSentTexts[0]?.startsWith('[Approval Required] run_shell\nBOT: WeChat BOT'));
    assert.equal(wxSentTexts[0]?.includes('1 - Allow once'), false);
    assert.ok(wxSentTexts[0]?.includes('2 - Decline'));
    assert.ok(wxSentTexts[0]?.includes(IM_APPROVAL_TRUNCATION_NOTICE));
    await weixin.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createChannels rejects inbound IM allow button callbacks and numeric allow text replies fail-closed when approval was truncated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-im-failclosed-'));
  const store = openWorkspace(dir);
  try {
    const callbacksByChannel = new Map<string, ChannelDriverCallbacks>();
    const sentSpecs: Array<{ channelId: string; spec: ApprovalCardSpec }> = [];
    const decisions: Array<{ attentionId: string; decision: string }> = [];
    const attentions = new Map<
      string,
      { id: string; version: number; runId: string; kind: string; status: string; details: Data }
    >();
    const runsMap = new Map<string, Run>();

    const runsStub: Runs = {
      get: (id) => runsMap.get(id),
      events: () => [],
      start: () => {
        throw new Error('unused');
      },
      wait: () => new Promise<Run>(() => {}),
      cancel: (id) => runsMap.get(id)!,
    };

    const secrets = new Map<string, string>([
      ['sec-tg', JSON.stringify({ botToken: 'tg_tok' })],
      ['sec-dt', JSON.stringify({ clientId: 'dt_id', clientSecret: 'dt_sec' })],
    ]);

    const channels = createChannels(
      store,
      runsStub,
      {
        get: async (ref: string) => secrets.get(ref),
        set: async (ref: string, val: string) => {
          secrets.set(ref, val);
        },
        remove: async (ref: string) => {
          secrets.delete(ref);
        },
      },
      {
        submitBotMessage: () => ({ runId: 'r-unused', sessionId: 's-1', messageId: 'm-1' }),
        getAttention: (id) => attentions.get(id),
        respondAttention: (input) => {
          const id = String(input.attentionId);
          const decision = String(input.decision);
          decisions.push({ attentionId: id, decision });
          const cur = attentions.get(id);
          if (cur) {
            cur.status = decision === 'allow' ? 'approved' : 'denied';
          }
          return { ok: true };
        },
      },
      (channel): ChannelDriver => ({
        supportsInteractiveCards: channel.platform !== 'dingtalk',
        async start(_creds, _cfg, cb) {
          callbacksByChannel.set(channel.id, cb);
          cb.onStatus('connected');
          return { botIdentity: { id: `bot_${channel.id}` } };
        },
        async stop() {},
        async sendText() {
          return { messageId: 'msg-1' };
        },
        async sendApprovalCard(_chatId, spec) {
          sentSpecs.push({ channelId: channel.id, spec });
          return { messageId: `card_${spec.attentionId}` };
        },
      }),
    );

    const now = Date.now();
    store.put<ChannelRecord>(STORE_TABLES.channels, {
      id: 'ch-tg-1',
      version: 1,
      platform: 'telegram',
      name: 'Telegram',
      enabled: true,
      status: 'connected',
      defaultBotId: 'bot-1',
      ownerUserId: 'owner_tg',
      ownerDmChatId: 'chat_tg',
      allowedUsers: [],
      groupPolicy: 'mention_only',
      pushSchedules: false,
      pushFollowUps: false,
      secretRef: 'sec-tg',
      secretNames: ['botToken'],
      createdAt: now,
      updatedAt: now,
    });
    store.put<ChannelRecord>(STORE_TABLES.channels, {
      id: 'ch-dt-1',
      version: 1,
      platform: 'dingtalk',
      name: 'DingTalk',
      enabled: true,
      status: 'connected',
      defaultBotId: 'bot-1',
      ownerUserId: 'owner_dt',
      ownerDmChatId: 'chat_dt',
      allowedUsers: [],
      groupPolicy: 'mention_only',
      pushSchedules: false,
      pushFollowUps: false,
      secretRef: 'sec-dt',
      secretNames: ['clientId', 'clientSecret'],
      createdAt: now,
      updatedAt: now,
    });

    await channels.startAll();

    // Case A: Interactive Telegram card exceeding budget -> forged allow callback rejected, deny callback accepted.
    runsMap.set('run-tg', {
      id: 'run-tg',
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: now,
      text: '',
      request: {
        requestId: 'req-tg',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-tg' },
        input: { text: 'deploy' },
        origin: { kind: 'channel', channelId: 'ch-tg-1', chatType: 'dm', chatId: 'chat_tg', isOwner: true },
      },
    });
    const tgOversizedDetails: Data = {
      toolName: 'run_shell',
      argumentSummary: 'echo '.repeat(900),
      sessionApprovalEligible: true,
    };
    attentions.set('att-tg-1', {
      id: 'att-tg-1',
      version: 1,
      runId: 'run-tg',
      kind: 'approval',
      status: 'pending',
      details: tgOversizedDetails,
    });
    channels.onAttentionCreated({
      id: 'att-tg-1',
      runId: 'run-tg',
      kind: 'approval',
      details: tgOversizedDetails,
    });
    await new Promise((r) => setTimeout(r, 15));

    const tgCard = sentSpecs.find((s) => s.channelId === 'ch-tg-1');
    assert.equal(tgCard?.spec.allowDisabled, true);

    const tgCb = callbacksByChannel.get('ch-tg-1')!;
    await tgCb.onAction({
      channelId: 'ch-tg-1',
      platform: 'telegram',
      attentionId: 'att-tg-1',
      decision: 'allow',
      operatorUserId: 'owner_tg',
      chatId: 'chat_tg',
      messageId: 'card_att-tg-1',
    });
    assert.equal(decisions.length, 0, 'forged IM allow callback on truncated card must be rejected fail-closed');
    assert.equal(attentions.get('att-tg-1')?.status, 'pending');

    await tgCb.onAction({
      channelId: 'ch-tg-1',
      platform: 'telegram',
      attentionId: 'att-tg-1',
      decision: 'deny',
      operatorUserId: 'owner_tg',
      chatId: 'chat_tg',
      messageId: 'card_att-tg-1',
    });
    assert.deepEqual(decisions, [{ attentionId: 'att-tg-1', decision: 'deny' }]);
    assert.equal(attentions.get('att-tg-1')?.status, 'denied');

    // Case B: Buttonless DingTalk card with upstream payloadTruncated=true -> numeric "1" / "allow" rejected, "2" accepted.
    runsMap.set('run-dt', {
      id: 'run-dt',
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: now,
      text: '',
      request: {
        requestId: 'req-dt',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-dt' },
        input: { text: 'run' },
        origin: { kind: 'channel', channelId: 'ch-dt-1', chatType: 'dm', chatId: 'chat_dt', isOwner: true },
      },
    });
    const dtTruncDetails: Data = {
      toolName: 'run_shell',
      argumentSummary: 'short preview of 64 KiB script',
      payloadTruncated: true,
      sessionApprovalEligible: true,
    };
    attentions.set('att-dt-1', {
      id: 'att-dt-1',
      version: 1,
      runId: 'run-dt',
      kind: 'approval',
      status: 'pending',
      details: dtTruncDetails,
    });
    channels.onAttentionCreated({
      id: 'att-dt-1',
      runId: 'run-dt',
      kind: 'approval',
      details: dtTruncDetails,
    });
    await new Promise((r) => setTimeout(r, 15));

    const dtCb = callbacksByChannel.get('ch-dt-1')!;
    await dtCb.onMessage({
      channelId: 'ch-dt-1',
      platform: 'dingtalk',
      messageId: 'm-allow-1',
      chatId: 'chat_dt',
      chatType: 'dm',
      senderId: 'owner_dt',
      text: '1',
      mentionedBot: true,
    });
    await dtCb.onMessage({
      channelId: 'ch-dt-1',
      platform: 'dingtalk',
      messageId: 'm-allow-word',
      chatId: 'chat_dt',
      chatType: 'dm',
      senderId: 'owner_dt',
      text: 'allow',
      mentionedBot: true,
    });
    assert.equal(
      decisions.filter((d) => d.attentionId === 'att-dt-1').length,
      0,
      'numeric/text allow reply on truncated buttonless approval must be rejected fail-closed',
    );
    assert.equal(attentions.get('att-dt-1')?.status, 'pending');

    await dtCb.onMessage({
      channelId: 'ch-dt-1',
      platform: 'dingtalk',
      messageId: 'm-deny-2',
      chatId: 'chat_dt',
      chatType: 'dm',
      senderId: 'owner_dt',
      text: '2',
      mentionedBot: true,
    });
    assert.deepEqual(
      decisions.filter((d) => d.attentionId === 'att-dt-1'),
      [{ attentionId: 'att-dt-1', decision: 'deny' }],
    );
    assert.equal(attentions.get('att-dt-1')?.status, 'denied');

    await channels.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeImApprovalCardSpec is idempotent across outbound pre-normalization and driver normalization', () => {
  const once = normalizeImApprovalCardSpec('discord', {
    attentionId: 'att-idem',
    title: 'run_shell',
    executorName: 'Ops BOT',
    summary: 'k'.repeat(IM_APPROVAL_SUMMARY_BUDGETS.discord + 300),
  });
  const twice = normalizeImApprovalCardSpec('discord', once);
  assert.equal(twice.summary, once.summary);
  assert.equal(twice.allowDisabled, true);
});
