import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { DWClientDownStream } from 'dingtalk-stream';
import { DingTalkChannelDriver, type DingTalkStreamClientLike, isAllowedDingTalkWebhookUrl } from './dingtalk';
import { DiscordChannelDriver, type DiscordSocketLike } from './discord';
import { SlackChannelDriver, type SlackSocketLike } from './slack';
import type { ChannelDriverCallbacks, InboundChannelAction, InboundChannelMessage, InboundStopAction } from './types';
import { WeComChannelDriver, type WeComWsClientLike } from './wecom';

class MockWebSocket extends EventEmitter implements SlackSocketLike, DiscordSocketLike {
  readonly sent: string[] = [];
  closed = false;
  closeCode?: number;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, _reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.emit('close', code ?? 1000, Buffer.alloc(0));
  }

  emitOpen(): void {
    this.emit('open');
  }

  emitJson(payload: unknown): void {
    this.emit('message', JSON.stringify(payload));
  }

  emitRemoteClose(code: number): void {
    this.closed = true;
    this.closeCode = code;
    this.emit('close', code, Buffer.alloc(0));
  }
}

function makeCallbacks() {
  const statuses: Array<{ status: string; errorCode?: string }> = [];
  const messages: InboundChannelMessage[] = [];
  const actions: InboundChannelAction[] = [];
  const stops: InboundStopAction[] = [];
  const callbacks: ChannelDriverCallbacks = {
    onStatus: (status, errorCode) => statuses.push({ status, errorCode }),
    onMessage: (msg) => {
      messages.push(msg);
    },
    onAction: (action) => {
      actions.push(action);
    },
    onStopAction: (stop) => {
      stops.push(stop);
    },
  };
  return { callbacks, statuses, messages, actions, stops };
}

test('SlackChannelDriver Socket Mode handles ACK, events_api, interactive stop/approval, streaming, and media', async () => {
  const sockets: MockWebSocket[] = [];
  const apiCalls: Array<{ url: string; method: string; auth?: string; body?: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    apiCalls.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization') ?? undefined,
      body: bodyText,
    });
    if (url.endsWith('/auth.test')) {
      return new Response(JSON.stringify({ ok: true, bot_id: 'B1', user_id: 'U_BOT', user: 'tidehand' }));
    }
    if (url.endsWith('/apps.connections.open')) {
      return new Response(JSON.stringify({ ok: true, url: `wss://wss-primary.slack.com/link/${sockets.length + 1}` }));
    }
    if (url.endsWith('/chat.postMessage')) {
      return new Response(JSON.stringify({ ok: true, ts: '1700.100' }));
    }
    if (url.endsWith('/chat.update') || url.endsWith('/chat.postEphemeral') || url.includes('/reactions.')) {
      return new Response(JSON.stringify({ ok: true }));
    }
    if (url.endsWith('/files.getUploadURLExternal')) {
      return new Response(
        JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F_OUT_1' }),
      );
    }
    if (url === 'https://files.slack.com/upload/v1/abc') {
      return new Response('ok', { status: 200 });
    }
    if (url.endsWith('/files.completeUploadExternal')) {
      return new Response(JSON.stringify({ ok: true }));
    }
    if (url === 'https://files.slack.com/files-pri/T1/report.png') {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    return new Response(JSON.stringify({ ok: true }));
  };

  const { callbacks, messages, actions, stops } = makeCallbacks();
  const driver = new SlackChannelDriver('ch-slack-1', {
    fetchImpl: mockFetch,
    wsFactory: () => {
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    retryBaseMs: 5,
    retryMaxMs: 10,
  });

  const started = await driver.start({ botToken: 'xoxb-secret', appToken: 'xapp-secret' }, {}, callbacks);
  assert.equal(started.botIdentity?.id, 'B1');
  assert.equal(sockets.length, 1);

  const ws1 = sockets[0]!;
  ws1.emitOpen();
  ws1.emitJson({ type: 'hello' });

  // Inbound DM with file + thread_ts, plus immediate envelope_id ACK
  ws1.emitJson({
    envelope_id: 'env-dm-1',
    type: 'events_api',
    payload: {
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D100',
        user: 'U_ALICE',
        text: 'Check this chart',
        ts: '1700.001',
        thread_ts: '1700.000',
        files: [
          {
            id: 'F1',
            name: 'report.png',
            mimetype: 'image/png',
            size: 4,
            url_private_download: 'https://files.slack.com/files-pri/T1/report.png',
          },
        ],
      },
    },
  });
  assert.ok(ws1.sent.includes(JSON.stringify({ envelope_id: 'env-dm-1' })));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.chatType, 'dm');
  assert.equal(messages[0]?.threadId, '1700.000');
  assert.equal(messages[0]?.mediaRefs?.length, 1);

  // Bot echoes must be ignored
  ws1.emitJson({
    envelope_id: 'env-bot-echo',
    type: 'events_api',
    payload: {
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D100',
        bot_id: 'B1',
        user: 'U_BOT',
        text: 'echo',
        ts: '1700.002',
      },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);

  // Group app_mention strips <@U_BOT>
  ws1.emitJson({
    envelope_id: 'env-grp-1',
    type: 'events_api',
    payload: {
      event: {
        type: 'app_mention',
        channel: 'C200',
        user: 'U_BOB',
        text: '<@U_BOT> summarize logs',
        ts: '1700.003',
      },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 2);
  assert.equal(messages[1]?.chatType, 'group');
  assert.equal(messages[1]?.text, 'summarize logs');
  assert.equal(messages[1]?.mentionedBot, true);

  // Interactive approval + Stop button
  ws1.emitJson({
    envelope_id: 'env-act-1',
    type: 'interactive',
    payload: {
      type: 'block_actions',
      user: { id: 'U_ALICE' },
      channel: { id: 'D100' },
      message: { ts: '1700.100', thread_ts: '1700.000' },
      actions: [
        { action_id: 'tidehand_allow', value: 'allow:att_42' },
        { action_id: 'tidehand_stop', value: 'stop_tok_12345678' },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.attentionId, 'att_42');
  assert.equal(stops.length, 1);
  assert.equal(stops[0]?.stopToken, 'stop_tok_12345678');
  await stops[0]?.respondEphemeral?.('Denied');
  assert.ok(apiCalls.some((c) => c.url.endsWith('/chat.postEphemeral') && c.body?.includes('Denied')));

  // Streaming progress post & reactions
  const handle = await driver.createProgressPost('D100', 'Working…', {
    threadId: '1700.000',
    stopToken: 'tok12345678',
  });
  assert.equal(handle.messageId, '1700.100');
  await driver.updateProgressPost('D100', handle, 'Final answer', { final: true });
  await driver.addReaction('D100', '1700.001', 'seen');
  await driver.removeReaction('D100', '1700.001', 'seen');
  assert.ok(apiCalls.some((c) => c.url.endsWith('/chat.update') && c.body?.includes('"blocks":[]')));

  // Outbound sendMedia must NOT send Authorization to external upload_url
  const mediaSent = await driver.sendMedia(
    'D100',
    { bytes: Buffer.from('hello'), fileName: 'note.txt', mimeType: 'text/plain', kind: 'file' },
    { threadId: '1700.000' },
  );
  assert.equal(mediaSent.messageId, 'F_OUT_1');
  const uploadCall = apiCalls.find((c) => c.url === 'https://files.slack.com/upload/v1/abc');
  assert.equal(uploadCall?.auth, undefined);

  // Inbound download enforces Slack host allowlist
  const downloaded = await driver.downloadInboundMedia([
    { kind: 'image', downloadUrl: 'https://files.slack.com/files-pri/T1/report.png', fileName: 'report.png' },
    { kind: 'file', downloadUrl: 'https://evil.example.com/steal', fileName: 'evil.txt' },
  ]);
  assert.equal(downloaded[0]?.ok, true);
  assert.equal(downloaded[1]?.ok, false);
  if (!downloaded[1]?.ok) assert.equal(downloaded[1]?.errorCode, 'SLACK_MEDIA_INVALID_URL');

  // Disconnect refresh_requested triggers automatic reconnect
  ws1.emitJson({ type: 'disconnect', reason: 'refresh_requested' });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(sockets.length >= 2, 'Slack Socket Mode should auto-reconnect on disconnect envelope');

  await driver.stop();
});

test('SlackChannelDriver degrades cleanly to outbound-only mode when appToken is omitted', async () => {
  let wsCreated = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/auth.test')) {
      return new Response(JSON.stringify({ ok: true, bot_id: 'B2', user: 'outbound-only' }));
    }
    return new Response(JSON.stringify({ ok: true, ts: '1700.200' }));
  };
  const { callbacks, statuses } = makeCallbacks();
  const driver = new SlackChannelDriver('ch-slack-out', {
    fetchImpl: mockFetch,
    wsFactory: () => {
      wsCreated += 1;
      return new MockWebSocket();
    },
  });
  await driver.start({ botToken: 'xoxb-only' }, {}, callbacks);
  assert.equal(wsCreated, 0);
  assert.equal(statuses.at(-1)?.status, 'connected');
  await driver.stop();
});

test('DiscordChannelDriver Gateway v10 handles Hello, Heartbeat, Identify, Resume, 4014 downgrade, 4004 fatal, and interactions', async () => {
  const sockets: MockWebSocket[] = [];
  const restCalls: Array<{ url: string; method: string; body?: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    restCalls.push({ url, method: init?.method ?? 'GET', body: bodyText });
    if (url.endsWith('/users/@me')) {
      return new Response(JSON.stringify({ id: 'BOT_99', username: 'TideBot' }));
    }
    if (url.endsWith('/gateway/bot')) {
      return new Response(JSON.stringify({ url: 'wss://gateway.discord.gg' }));
    }
    if (url.includes('/interactions/') && url.endsWith('/callback')) {
      return new Response('', { status: 204 });
    }
    if (url.includes('/reactions/')) {
      return new Response('', { status: 204 });
    }
    if (url === 'https://cdn.discordapp.com/attachments/1/2/pic.png') {
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    return new Response(JSON.stringify({ id: 'D_MSG_1' }));
  };

  const { callbacks, statuses, messages, actions, stops } = makeCallbacks();
  const driver = new DiscordChannelDriver('ch-discord-gw', {
    fetchImpl: mockFetch,
    wsFactory: () => {
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    retryBaseMs: 5,
    retryMaxMs: 10,
    heartbeatJitterFactor: 0.1,
  });

  await driver.start({ botToken: 'disc-bot-token' }, {}, callbacks);
  assert.equal(sockets.length, 1);
  const ws1 = sockets[0]!;

  // Hello -> Identify (with full intents including MessageContent)
  ws1.emitJson({ op: 10, d: { heartbeat_interval: 100 } });
  const identify = JSON.parse(ws1.sent[0] ?? '{}') as { op?: number; d?: { intents?: number } };
  assert.equal(identify.op, 2);
  assert.equal(identify.d?.intents, (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15));

  // READY + MESSAGE_CREATE
  ws1.emitJson({
    op: 0,
    s: 1,
    t: 'READY',
    d: {
      session_id: 'sess-1',
      resume_gateway_url: 'wss://resume.discord.gg',
      user: { id: 'BOT_99', username: 'TideBot' },
    },
  });
  ws1.emitJson({
    op: 0,
    s: 2,
    t: 'MESSAGE_CREATE',
    d: {
      id: 'm1',
      channel_id: 'chan-dm',
      content: 'hello from discord',
      author: { id: 'U1', username: 'Alice', bot: false },
      attachments: [
        {
          id: 'att1',
          filename: 'pic.png',
          content_type: 'image/png',
          size: 3,
          url: 'https://cdn.discordapp.com/attachments/1/2/pic.png',
        },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.chatType, 'dm');
  assert.equal(messages[0]?.mediaRefs?.length, 1);

  // INTERACTION_CREATE for approval (type: 6 ACK) and unauthorized Stop (flags: 64 ephemeral)
  ws1.emitJson({
    op: 0,
    s: 3,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'int-1',
      type: 3,
      token: 'tok-1',
      channel_id: 'chan-dm',
      message: { id: 'm-card' },
      user: { id: 'U1' },
      data: { custom_id: 'tidehand:allow:att_9' },
    },
  });
  ws1.emitJson({
    op: 0,
    s: 4,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'int-2',
      type: 3,
      token: 'tok-2',
      channel_id: 'chan-dm',
      message: { id: 'm-prog' },
      user: { id: 'U_INTRUDER' },
      data: { custom_id: 'tidehand:stop:stop_tok_abcdef12' },
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(actions.length, 1);
  assert.ok(
    restCalls.some((c) => c.url.includes('/interactions/int-1/tok-1/callback') && c.body?.includes('"type":6')),
  );
  assert.equal(stops.length, 1);
  await stops[0]?.respondEphemeral?.('Only owner can stop.');

  // Op 7 Reconnect triggers Op 6 Resume on next socket
  ws1.emitJson({ op: 7, d: null });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sockets.length, 2);
  const ws2 = sockets[1]!;
  ws2.emitJson({ op: 10, d: { heartbeat_interval: 5000 } });
  const resume = JSON.parse(ws2.sent[0] ?? '{}') as { op?: number; d?: { session_id?: string; seq?: number } };
  assert.equal(resume.op, 6);
  assert.equal(resume.d?.session_id, 'sess-1');
  assert.equal(resume.d?.seq, 4);

  // 4014 Disallowed Intents downgrades MessageContent bit and reconnects
  ws2.emitRemoteClose(4014);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sockets.length, 3);
  const ws3 = sockets[2]!;
  ws3.emitJson({ op: 10, d: { heartbeat_interval: 5000 } });
  const downgraded = JSON.parse(ws3.sent[0] ?? '{}') as { op?: number; d?: { intents?: number } };
  assert.equal(downgraded.op, 2);
  assert.equal(downgraded.d?.intents, (1 << 0) | (1 << 9) | (1 << 12));

  // Streaming progress, media upload, and inbound media download
  const prog = await driver.createProgressPost('chan-dm', 'Working…', { stopToken: 'tok_12345678' });
  assert.equal(prog.messageId, 'D_MSG_1');
  await driver.updateProgressPost('chan-dm', prog, 'Done!', { final: true });
  await driver.sendMedia('chan-dm', { bytes: Buffer.from('abc'), fileName: 'out.txt', kind: 'file' });
  const dl = await driver.downloadInboundMedia([
    { kind: 'image', downloadUrl: 'https://cdn.discordapp.com/attachments/1/2/pic.png', fileName: 'pic.png' },
    { kind: 'file', downloadUrl: 'https://evil.example.com/x.png', fileName: 'x.png' },
  ]);
  assert.equal(dl[0]?.ok, true);
  assert.equal(dl[1]?.ok, false);

  // Fatal 4004 marks CHANNEL_INVALID_TOKEN and does NOT reconnect
  ws3.emitRemoteClose(4004);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sockets.length, 3);
  assert.equal(statuses.at(-1)?.errorCode, 'CHANNEL_INVALID_TOKEN');

  await driver.stop();
});

test('DingTalkChannelDriver supports Stream mode (ACK, sessionWebhook guard, OpenAPI fallback) and Legacy Webhook', async () => {
  assert.equal(isAllowedDingTalkWebhookUrl('https://oapi.dingtalk.com/robot/sendBySession?session=1'), true);
  assert.equal(isAllowedDingTalkWebhookUrl('https://api.dingtalk.com/v1.0/robot/session'), true);
  assert.equal(isAllowedDingTalkWebhookUrl('https://evil.example.com/hook'), false);

  const fetchCalls: Array<{ url: string; body?: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    fetchCalls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.endsWith('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'dt-access-tok', expireIn: 7200 }));
    }
    if (url.endsWith('/v1.0/robot/messageFiles/download')) {
      return new Response(JSON.stringify({ downloadUrl: 'https://api.dingtalk.com/files/img.png' }));
    }
    if (url === 'https://api.dingtalk.com/files/img.png') {
      return new Response(new Uint8Array([5, 6, 7]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.includes('/media/upload')) {
      return new Response(JSON.stringify({ errcode: 0, media_id: 'MEDIA_DT_1' }));
    }
    return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
  };

  let registeredHandler: ((msg: DWClientDownStream) => void) | undefined;
  const ackedIds: string[] = [];
  const fakeDwClient: DingTalkStreamClientLike = {
    registerCallbackListener: (_topic, cb) => {
      registeredHandler = cb;
    },
    connect: async () => {},
    disconnect: () => {},
    socketCallBackResponse: (msgId) => {
      ackedIds.push(msgId);
    },
  };

  const { callbacks, messages } = makeCallbacks();
  const streamDriver = new DingTalkChannelDriver('ch-dt-stream', {
    fetchImpl: mockFetch,
    dwClientFactory: () => fakeDwClient,
  });

  await streamDriver.start({ clientId: 'ding-app-key', clientSecret: 'ding-secret' }, {}, callbacks);
  assert.equal(streamDriver.supportsMedia, true);
  assert.equal(streamDriver.supportsInteractiveCards, false);

  // Inbound DM with valid sessionWebhook + picture
  registeredHandler?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'app',
      connectionId: 'conn',
      contentType: 'application/json',
      messageId: 'stream-msg-1',
      time: String(Date.now()),
      topic: '/v1.0/im/bot/messages/get',
    },
    data: JSON.stringify({
      msgId: 'dt-1',
      conversationId: 'conv-dm-1',
      conversationType: '1',
      senderStaffId: 'staff-alice',
      senderNick: 'Alice',
      robotCode: 'ding-app-key',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=valid',
      sessionWebhookExpiredTime: Date.now() + 600_000,
      msgtype: 'richText',
      content: { richText: [{ text: 'Check image' }, { downloadCode: 'dl-code-1' }] },
    }),
  });
  assert.deepEqual(ackedIds, ['stream-msg-1']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.chatType, 'dm');
  assert.equal(messages[0]?.text, 'Check image');
  assert.equal(messages[0]?.mediaRefs?.[0]?.fileKey, 'dl-code-1');

  // Outbound uses validated sessionWebhook
  await streamDriver.sendText('staff-alice', 'Hello via sessionWebhook');
  assert.ok(fetchCalls.some((c) => c.url.includes('oapi.dingtalk.com/robot/sendBySession')));

  // Inbound group message with UNTRUSTED sessionWebhook must reject it and fall back to OpenAPI
  registeredHandler?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'app',
      connectionId: 'conn',
      contentType: 'application/json',
      messageId: 'stream-msg-2',
      time: String(Date.now()),
      topic: '/v1.0/im/bot/messages/get',
    },
    data: JSON.stringify({
      msgId: 'dt-2',
      conversationId: 'cidGroup123',
      conversationType: '2',
      senderStaffId: 'staff-bob',
      sessionWebhook: 'https://attacker.example.com/steal',
      sessionWebhookExpiredTime: Date.now() + 600_000,
      msgtype: 'audio',
      content: { recognition: 'deploy status' },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 2);
  assert.equal(messages[1]?.chatType, 'group');
  assert.equal(messages[1]?.text, 'deploy status');

  await streamDriver.sendText('cidGroup123', 'Group reply via OpenAPI');
  assert.ok(!fetchCalls.some((c) => c.url.includes('attacker.example.com')));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/v1.0/robot/groupMessages/send')));

  // Inbound & outbound media
  const dl = await streamDriver.downloadInboundMedia([{ kind: 'image', fileKey: 'dl-code-1', fileName: 'img.png' }]);
  assert.equal(dl[0]?.ok, true);
  const sentMedia = await streamDriver.sendMedia('staff-alice', {
    bytes: Buffer.from([1, 2, 3]),
    fileName: 'shot.png',
    mimeType: 'image/png',
    kind: 'image',
  });
  assert.equal(sentMedia.messageId, 'MEDIA_DT_1');
  await streamDriver.stop();

  // Legacy webhook mode remains 100% compatible
  const legacyDriver = new DingTalkChannelDriver('ch-dt-legacy', { fetchImpl: mockFetch });
  await legacyDriver.start(
    { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=legacy', secret: 'SEC123' },
    {},
    callbacks,
  );
  assert.equal(legacyDriver.supportsMedia, false);
  await legacyDriver.sendText('any', 'Legacy hello');
  assert.ok(fetchCalls.some((c) => c.url.includes('access_token=legacy') && c.url.includes('sign=')));
  await legacyDriver.stop();
});

test('WeComChannelDriver supports AI Bot WS (replyStream 165s safe cutoff, template_card, media) and Legacy Webhook', async () => {
  const streamCalls: Array<{ streamId: string; content: string; finish?: boolean; withCard?: boolean }> = [];
  const activeMessages: Array<{ chatid: string; body: unknown }> = [];
  const cardUpdates: Array<{ taskId?: string }> = [];
  const emitter = new EventEmitter();

  const fakeWsClient: WeComWsClientLike = {
    connect: () => {
      emitter.emit('authenticated');
      return fakeWsClient;
    },
    disconnect: () => {},
    on: (ev, listener) => emitter.on(ev, listener),
    replyStream: async (_frame, streamId, content, finish) => {
      streamCalls.push({ streamId, content, finish });
    },
    replyStreamWithCard: async (_frame, streamId, content, finish) => {
      streamCalls.push({ streamId, content, finish, withCard: true });
    },
    updateTemplateCard: async (_frame, card) => {
      cardUpdates.push({ taskId: card.task_id });
    },
    sendMessage: async (chatid, body) => {
      activeMessages.push({ chatid, body });
    },
    uploadMedia: async () => ({ media_id: 'WECOM_M_1' }),
    sendMediaMessage: async () => {},
    downloadFile: async () => ({ buffer: Buffer.from([1, 2, 3]), filename: 'doc.pdf' }),
  };

  let fakeNow = 1_000_000;
  const { callbacks, messages, actions, stops } = makeCallbacks();
  const wsDriver = new WeComChannelDriver('ch-wc-ws', {
    wsClientFactory: () => fakeWsClient,
    streamSafeTimeoutMs: 165_000,
    now: () => fakeNow,
  });

  await wsDriver.start({ botId: 'aibot-1', secret: 'wecom-secret' }, {}, callbacks);
  assert.equal(wsDriver.supportsStreamingEdit, true);
  assert.equal(wsDriver.supportsStopButton, true);
  assert.equal(wsDriver.supportsMedia, true);

  // Inbound DM message caches passive frame
  emitter.emit('message', {
    headers: { req_id: 'req-1' },
    body: {
      msgid: 'wc-msg-1',
      aibotid: 'aibot-1',
      chattype: 'single',
      from: { userid: 'user_alice' },
      msgtype: 'text',
      text: { content: 'Run long report' },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);

  // Create passive stream with Stop template card
  const handle = await wsDriver.createProgressPost('user_alice', 'Working…', {
    replyToMessageId: 'wc-msg-1',
    stopToken: 'wc_stop_12345678',
  });
  assert.ok(handle.streamId);
  assert.equal(streamCalls[0]?.withCard, true);

  // Update within 165s stays passive
  fakeNow += 10_000;
  await wsDriver.updateProgressPost('user_alice', handle, 'Halfway done…', { final: false });
  assert.equal(streamCalls.at(-1)?.finish, false);

  // Crossing 165s safe cutoff closes passive stream and switches final answer to active sendMessage
  fakeNow += 160_000;
  await wsDriver.updateProgressPost('user_alice', handle, 'Still working past 165s', { final: false });
  assert.equal(streamCalls.at(-1)?.finish, true);
  await wsDriver.updateProgressPost('user_alice', handle, 'Final long report', { final: true });
  assert.ok(
    activeMessages.some((m) => m.chatid === 'user_alice' && JSON.stringify(m.body).includes('Final long report')),
  );

  // Template card approval & update within 4.5s window
  await wsDriver.sendApprovalCard('user_alice', {
    attentionId: 'att-wc-1',
    title: 'Run shell',
    summary: 'ls -la',
    executorName: 'Ops BOT',
  });
  emitter.emit('event.template_card_event', {
    headers: { req_id: 'req-card-1' },
    body: {
      msgid: 'ev-1',
      create_time: 1,
      aibotid: 'aibot-1',
      chattype: 'single',
      from: { userid: 'user_alice' },
      msgtype: 'event',
      event: { eventtype: 'template_card_event', event_key: 'tidehand:allow:att-wc-1', task_id: 'att-wc-1' },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(actions.length, 1);
  await wsDriver.updateApprovalResult('user_alice', 'att-wc-1', 'approved');
  assert.equal(cardUpdates.length, 1);

  // Stop template_card_event
  emitter.emit('event.template_card_event', {
    headers: { req_id: 'req-stop-1' },
    body: {
      msgid: 'ev-2',
      create_time: 2,
      aibotid: 'aibot-1',
      chattype: 'single',
      from: { userid: 'user_alice' },
      msgtype: 'event',
      event: { eventtype: 'template_card_event', event_key: 'tidehand:stop:wc_stop_12345678' },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stops.length, 1);

  // Encrypted media download & upload
  const dl = await wsDriver.downloadInboundMedia([
    { kind: 'file', downloadUrl: 'https://qyapi.weixin.qq.com/dl/1', aesKeyBase64: 'aeskey123' },
  ]);
  assert.equal(dl[0]?.ok, true);
  const sentMedia = await wsDriver.sendMedia('user_alice', {
    bytes: Buffer.from('pdf'),
    fileName: 'out.pdf',
    kind: 'file',
  });
  assert.equal(sentMedia.messageId, 'WECOM_M_1');
  await wsDriver.stop();

  // Legacy webhook mode remains 100% compatible
  let legacyUrl = '';
  const legacyDriver = new WeComChannelDriver('ch-wc-legacy', {
    fetchImpl: async (u) => {
      legacyUrl = String(u);
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
    },
  });
  await legacyDriver.start(
    { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=legacy' },
    {},
    callbacks,
  );
  assert.equal(legacyDriver.supportsStreamingEdit, false);
  await legacyDriver.sendText('grp', 'Legacy WeCom');
  assert.ok(legacyUrl.includes('key=legacy'));
  await legacyDriver.stop();
});
