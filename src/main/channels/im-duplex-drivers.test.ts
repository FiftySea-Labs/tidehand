import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { DWClientDownStream } from 'dingtalk-stream';
import { DingTalkChannelDriver, type DingTalkStreamClientLike, isAllowedDingTalkWebhookUrl } from './dingtalk';
import { DiscordChannelDriver, type DiscordSocketLike } from './discord';
import { SlackChannelDriver, type SlackSocketLike } from './slack';
import type { ChannelDriverCallbacks, InboundChannelAction, InboundChannelMessage, InboundStopAction } from './types';
import {
  decryptWeComMedia,
  isAllowedWeComMediaUrl,
  verifyWeComSignature,
  WECOM_MEDIA_MAX_BYTES,
  WeComChannelDriver,
  type WeComWsClientLike,
} from './wecom';

function encryptWeComTestPayload(plaintext: Buffer, aesKeyBase64: string): Buffer {
  const key = Buffer.from(aesKeyBase64, 'base64');
  const iv = key.subarray(0, 16);
  const padLen = 32 - (plaintext.byteLength % 32);
  const padded = Buffer.concat([plaintext, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

class MockWebSocket extends EventEmitter implements SlackSocketLike, DiscordSocketLike {
  readonly sent: string[] = [];
  closed = false;
  terminated = false;
  closeCode?: number;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, _reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.emit('close', code ?? 1000, Buffer.alloc(0));
  }

  terminate(): void {
    this.terminated = true;
    this.closed = true;
    this.emit('close', 1006, Buffer.alloc(0));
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
  const baseOnMessage = callbacks.onMessage;
  callbacks.onMessage = async (msg) => {
    streamDriver.onAuthorizedInbound(msg.chatId, undefined, msg.messageId);
    await baseOnMessage(msg);
  };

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
  const testAesKey = randomBytes(32).toString('base64');
  const testCiphertext = encryptWeComTestPayload(Buffer.from([1, 2, 3]), testAesKey);
  const wsDriver = new WeComChannelDriver('ch-wc-ws', {
    fetchImpl: async () =>
      new Response(new Uint8Array(testCiphertext), {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="doc.pdf"' },
      }),
    wsClientFactory: () => fakeWsClient,
    streamSafeTimeoutMs: 165_000,
    now: () => fakeNow,
  });
  const baseWeComOnMessage = callbacks.onMessage;
  callbacks.onMessage = async (msg) => {
    wsDriver.onAuthorizedInbound(msg.chatId, undefined, msg.messageId);
    await baseWeComOnMessage(msg);
  };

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
    { kind: 'file', downloadUrl: 'https://qyapi.weixin.qq.com/dl/1', aesKeyBase64: testAesKey },
  ]);
  assert.equal(dl[0]?.ok, true);
  if (dl[0]?.ok) {
    assert.deepEqual(dl[0].bytes, Buffer.from([1, 2, 3]));
    assert.equal(dl[0].fileName, 'doc.pdf');
  }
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

test('WeComChannelDriver CR regressions (T3-P0-3, T3-P1-3, T3-P1-4, T3-P2-3): SSRF/redirect/cap/AES-CBC, no 165s duplicate, post-auth frames, group Stop broadcast, reconnect', async () => {
  // 1. SSRF URL allowlist
  assert.equal(isAllowedWeComMediaUrl('https://qyapi.weixin.qq.com/cgi-bin/media/get?id=1'), true);
  assert.equal(isAllowedWeComMediaUrl('https://wework.qpic.cn/wwpic3az/img.png'), true);
  assert.equal(
    isAllowedWeComMediaUrl('https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com/a/b?sign=1'),
    true,
  );
  assert.equal(isAllowedWeComMediaUrl('http://qyapi.weixin.qq.com/plain'), false);
  assert.equal(isAllowedWeComMediaUrl('https://127.0.0.1/secret'), false);
  assert.equal(isAllowedWeComMediaUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedWeComMediaUrl('https://evil.example.com/file.bin'), false);
  assert.equal(isAllowedWeComMediaUrl('https://attacker-123.cos.ap-guangzhou.myqcloud.com/file.bin'), false);
  assert.equal(isAllowedWeComMediaUrl('https://qyapi.weixin.qq.com:8443/badport'), false);

  const aesKey = randomBytes(32).toString('base64');
  const plain = Buffer.from('hello-wecom-secret-file');
  const encrypted = encryptWeComTestPayload(plain, aesKey);
  assert.deepEqual(decryptWeComMedia(encrypted, aesKey), plain);

  let streamCancelCalled = false;
  const fetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
  const emitter = new EventEmitter();
  let wsInstances = 0;
  let disconnectCount = 0;
  const streamCalls: Array<{ reqId?: string; content: string; finish?: boolean }> = [];
  const activeMessages: Array<{ chatid: string; body: unknown }> = [];
  const cardUpdates: Array<{ userids?: string[] }> = [];
  let failReplyStream = false;

  const makeWsClient = (): WeComWsClientLike => {
    wsInstances += 1;
    const client: WeComWsClientLike = {
      connect: () => {
        emitter.emit('authenticated');
        return client;
      },
      disconnect: () => {
        disconnectCount += 1;
      },
      on: (ev, listener) => emitter.on(ev, listener),
      replyStream: async (frame, _sid, content, finish) => {
        if (failReplyStream) throw new Error('stream expired');
        streamCalls.push({ reqId: frame.headers.req_id, content, finish });
      },
      replyStreamWithCard: async (frame, _sid, content, finish) => {
        streamCalls.push({ reqId: frame.headers.req_id, content, finish });
      },
      updateTemplateCard: async (_frame, _card, userids) => {
        cardUpdates.push({ userids });
      },
      sendMessage: async (chatid, body) => {
        activeMessages.push({ chatid, body });
      },
      uploadMedia: async () => ({ media_id: 'M1' }),
      sendMediaMessage: async () => {},
      downloadFile: async () => {
        throw new Error('wsClient.downloadFile must NOT be used');
      },
    };
    return client;
  };

  let fakeNow = 2_000_000;
  const { callbacks } = makeCallbacks();
  callbacks.onStopAction = async (action) => {
    await action.respondEphemeral?.('Stopping task…');
  };
  const driver = new WeComChannelDriver('ch-wc-cr', {
    wsClientFactory: makeWsClient,
    now: () => fakeNow,
    streamSafeTimeoutMs: 165_000,
    fetchImpl: async (input, init) => {
      const url = String(input);
      fetchCalls.push({ url, redirect: init?.redirect });
      if (url.includes('redirect-test')) {
        throw new TypeError('redirect error');
      }
      if (url.includes('oversized-stream')) {
        let pulled = 0;
        const chunk = new Uint8Array(4 * 1024 * 1024);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled <= 8) controller.enqueue(chunk);
            else controller.close();
          },
          cancel() {
            streamCancelCalled = true;
          },
        });
        return new Response(body, { status: 200 });
      }
      return new Response(new Uint8Array(encrypted), {
        status: 200,
        headers: { 'content-disposition': "attachment; filename*=UTF-8''report%20final.txt" },
      });
    },
  });

  await driver.start({ botId: 'bot-cr', secret: 'sec-cr' }, {}, callbacks);

  // 2. SSRF host rejected without invoking fetchImpl
  const ssrfRes = await driver.downloadInboundMedia([
    { kind: 'file', downloadUrl: 'http://127.0.0.1:8080/internal', fileName: 'x.txt' },
    { kind: 'file', downloadUrl: 'https://qyapi.weixin.qq.com/redirect-test', fileName: 'r.txt' },
    { kind: 'file', downloadUrl: 'https://qyapi.weixin.qq.com/oversized-stream', fileName: 'big.bin' },
    {
      kind: 'file',
      downloadUrl: 'https://ww-aibot-file-1258476243.cos.ap-guangzhou.myqcloud.com/ok',
      aesKeyBase64: aesKey,
    },
  ]);
  assert.equal(ssrfRes[0]?.ok, false);
  if (!ssrfRes[0]?.ok) assert.equal(ssrfRes[0].errorCode, 'WECOM_MEDIA_INVALID_URL');
  assert.equal(
    fetchCalls.some((c) => c.url.includes('127.0.0.1')),
    false,
  );
  assert.equal(
    fetchCalls.every((c) => c.redirect === 'error'),
    true,
  );
  assert.equal(ssrfRes[1]?.ok, false);
  assert.equal(ssrfRes[2]?.ok, false);
  if (!ssrfRes[2]?.ok) assert.equal(ssrfRes[2].errorCode, 'WECOM_MEDIA_TOO_LARGE');
  assert.equal(streamCancelCalled, true, 'oversized stream must be cancelled during streaming');
  assert.equal(ssrfRes[3]?.ok, true);
  if (ssrfRes[3]?.ok) {
    assert.deepEqual(ssrfRes[3].bytes, plain);
    assert.equal(ssrfRes[3].fileName, 'report final.txt');
  }
  assert.equal(WECOM_MEDIA_MAX_BYTES, 20 * 1024 * 1024);

  // 3. Unauthorized DM frame must NOT populate frame cache; authorized concurrent DMs bind to exact inboundMessageId
  emitter.emit('message', {
    headers: { req_id: 'req-unauth' },
    body: {
      msgid: 'm-unauth',
      chattype: 'single',
      from: { userid: 'stranger' },
      msgtype: 'text',
      text: { content: 'hi' },
    },
  });
  await new Promise((r) => setTimeout(r, 5));
  const noHandle = await driver.createProgressPost('stranger', 'Working…', { inboundMessageId: 'm-unauth' });
  assert.equal(noHandle.streamId, undefined);

  const authCallback = callbacks.onMessage;
  callbacks.onMessage = async (msg) => {
    driver.onAuthorizedInbound(msg.chatId, undefined, msg.messageId);
    await authCallback(msg);
  };
  emitter.emit('message', {
    headers: { req_id: 'req-dm-1' },
    body: {
      msgid: 'm-dm-1',
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'first' },
    },
  });
  emitter.emit('message', {
    headers: { req_id: 'req-dm-2' },
    body: {
      msgid: 'm-dm-2',
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'second' },
    },
  });
  await new Promise((r) => setTimeout(r, 10));

  const h1 = await driver.createProgressPost('alice', 'Working 1', { inboundMessageId: 'm-dm-1' });
  assert.ok(h1.streamId);
  assert.equal(
    streamCalls.at(-1)?.reqId,
    'req-dm-1',
    'must bind to exact inboundMessageId frame, not overwritten latest',
  );

  // 4. 165s–180s final update: when passive replyStream(..., true) succeeds, do NOT duplicate via sendMessage!
  fakeNow += 170_000;
  await driver.updateProgressPost('alice', h1, 'Single final answer', { final: true });
  assert.equal(streamCalls.at(-1)?.finish, true);
  assert.equal(
    activeMessages.length,
    0,
    'must NOT duplicate final reply via active sendMessage when passive close succeeded',
  );

  // When passive close fails at 170s, fall back to active sendMessage
  fakeNow = 2_000_000;
  const h2 = await driver.createProgressPost('alice', 'Working 2', { inboundMessageId: 'm-dm-2' });
  fakeNow += 170_000;
  failReplyStream = true;
  await driver.updateProgressPost('alice', h2, 'Fallback active answer', { final: true });
  assert.equal(activeMessages.length, 1);
  failReplyStream = false;

  // 5. Authorized group Stop updates template_card without restricting userids
  emitter.emit('event.template_card_event', {
    headers: { req_id: 'req-grp-stop' },
    body: {
      msgid: 'ev-grp-1',
      chattype: 'group',
      chatid: 'grp-1',
      from: { userid: 'alice' },
      msgtype: 'event',
      event: { eventtype: 'template_card_event', event_key: 'tidehand:stop:tok_1234567890' },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cardUpdates.length, 1);
  assert.equal(
    cardUpdates[0]?.userids,
    undefined,
    'group Stop card update must omit userids so all group members see it',
  );

  // 6. triggerReconnect disconnects stale client and reconnects
  driver.triggerReconnect();
  assert.equal(disconnectCount, 1);
  assert.equal(wsInstances, 2);

  await driver.stop();
});

test('Discord & Slack CR regressions (T3-P0-4, T3-P1-5): thread edits/approvals, fatal codes 4010-4013, zombie terminate(), HTTP 429 Retry-After & 502 HTML handling', async () => {
  // 1. Discord thread progress update, approval update, HTTP 429 retry, and 502 HTML safe error
  const discordRequests: Array<{ method: string; url: string }> = [];
  let patch429Count = 0;
  const sockets: MockWebSocket[] = [];
  const sleepCalls: number[] = [];

  const discordFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    discordRequests.push({ method, url });
    if (url.endsWith('/users/@me')) {
      return new Response(JSON.stringify({ id: 'bot-d', username: 'TideBot' }));
    }
    if (url.endsWith('/gateway/bot')) {
      return new Response(JSON.stringify({ url: 'wss://gw.discord.test' }));
    }
    if (method === 'PATCH' && url.includes('/channels/thread-99/messages/m-prog')) {
      patch429Count += 1;
      if (patch429Count === 1) {
        return new Response(JSON.stringify({ retry_after: 0.25 }), {
          status: 429,
          headers: { 'retry-after': '0.25' },
        });
      }
      return new Response(JSON.stringify({ id: 'm-prog' }), { status: 200 });
    }
    if (url.includes('/channels/bad-502/messages')) {
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    }
    return new Response(JSON.stringify({ id: url.includes('thread-99') ? 'm-prog' : 'm-ok' }), { status: 200 });
  };

  const { callbacks, statuses } = makeCallbacks();
  const discord = new DiscordChannelDriver('ch-disc-cr', {
    apiBase: 'https://discord.test/api/v10',
    fetchImpl: discordFetch,
    wsFactory: () => {
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    heartbeatJitterFactor: 0.2,
    retryBaseMs: 5,
    retryMaxMs: 10,
    rateLimitSleepImpl: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  await discord.start({ botToken: 'disc-tok' }, {}, callbacks);

  // Thread progress post & edit hit /channels/thread-99/messages/... and retry HTTP 429
  const handle = await discord.createProgressPost('parent-1', 'Working…', {
    threadId: 'thread-99',
    stopToken: 'stop_tok_123456',
  });
  assert.equal(handle.threadId, 'thread-99');
  await discord.updateProgressPost('parent-1', handle, 'Updated in thread', { final: true });
  assert.equal(patch429Count, 2, 'must retry HTTP 429 once');
  assert.deepEqual(sleepCalls, [250]);
  assert.ok(
    discordRequests.some((r) => r.method === 'PATCH' && r.url.endsWith('/channels/thread-99/messages/m-prog')),
    'Discord thread progress edit must target thread channel ID',
  );

  // Thread approval card update hits /channels/thread-99/messages/...
  await discord.updateApprovalResult('parent-1', 'm-appr', 'approved', { threadId: 'thread-99' });
  assert.ok(
    discordRequests.some((r) => r.method === 'PATCH' && r.url.endsWith('/channels/thread-99/messages/m-appr')),
    'Discord thread approval update must target thread channel ID',
  );

  // Non-JSON 502 HTML produces clean Error, NOT SyntaxError
  await assert.rejects(
    () => discord.sendText('bad-502', 'hi'),
    (err: unknown) => err instanceof Error && !(err instanceof SyntaxError) && err.message.includes('502'),
  );

  // Heartbeat zombie calls ws.terminate()
  const ws0 = sockets[0]!;
  ws0.emitJson({ op: 10, d: { heartbeat_interval: 40 } });
  for (let i = 0; i < 20 && !ws0.terminated; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(ws0.terminated, true, 'missed heartbeat ACK must call ws.terminate()');

  // Fatal close codes 4010..4013 stop reconnecting
  for (const fatalCode of [4010, 4011, 4012, 4013]) {
    const subSockets: MockWebSocket[] = [];
    const subCb = makeCallbacks();
    const d2 = new DiscordChannelDriver(`ch-fatal-${fatalCode}`, {
      apiBase: 'https://discord.test/api/v10',
      fetchImpl: discordFetch,
      wsFactory: () => {
        const ws = new MockWebSocket();
        subSockets.push(ws);
        return ws;
      },
      retryBaseMs: 5,
      retryMaxMs: 10,
    });
    await d2.start({ botToken: 'disc-tok' }, {}, subCb.callbacks);
    subSockets[0]!.emitRemoteClose(fatalCode);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(subSockets.length, 1, `close code ${fatalCode} must not reconnect`);
    assert.equal(subCb.statuses.at(-1)?.status, 'error');
    await d2.stop();
  }
  await discord.stop();

  // 2. Slack HTTP 429 Retry-After + 502 HTML safe error
  let slackAttempts = 0;
  const slackSleeps: number[] = [];
  const slack = new SlackChannelDriver('ch-slack-cr', {
    apiBase: 'https://slack.test/api',
    rateLimitSleepImpl: async (ms) => {
      slackSleeps.push(ms);
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/auth.test')) {
        return new Response(JSON.stringify({ ok: true, user_id: 'U_BOT', bot_id: 'B1', user: 'TideBot' }));
      }
      if (url.endsWith('/chat.postMessage')) {
        slackAttempts += 1;
        if (slackAttempts === 1) {
          return new Response('', { status: 429, headers: { 'retry-after': '1' } });
        }
        return new Response(JSON.stringify({ ok: true, ts: '1700.1' }));
      }
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    },
  });
  await slack.start({ botToken: 'xoxb-ok' }, {}, makeCallbacks().callbacks);
  const posted = await slack.sendText('C1', 'hello');
  assert.equal(posted.messageId, '1700.1');
  assert.equal(slackAttempts, 2);
  assert.deepEqual(slackSleeps, [1000]);
  await assert.rejects(
    () => slack.updateProgressPost('C1', { messageId: '1700.1' }, 'x', { final: true }),
    (err: unknown) => err instanceof Error && !(err instanceof SyntaxError) && err.message.includes('502'),
  );
  await slack.stop();
  assert.ok(statuses.length > 0);
});

test('DingTalkChannelDriver CR regressions (T3-P1-4): startup OAuth validation, post-auth state commit, 502 HTML sessionWebhook fallback, triggerReconnect', async () => {
  // 1. Invalid credentials fail start() clearly even if DWClient.connect() resolves
  let connectCalled = false;
  const badCallbacks = makeCallbacks();
  const badDriver = new DingTalkChannelDriver('ch-dt-bad', {
    fetchImpl: async () => new Response(JSON.stringify({ message: 'invalid appSecret' }), { status: 401 }),
    dwClientFactory: () => ({
      registerCallbackListener: () => {},
      connect: async () => {
        connectCalled = true;
      },
      disconnect: () => {},
      socketCallBackResponse: () => {},
    }),
  });
  await assert.rejects(() => badDriver.start({ clientId: 'bad', clientSecret: 'bad' }, {}, badCallbacks.callbacks));
  assert.equal(connectCalled, false, 'invalid credentials must fail before connecting stream client');
  assert.equal(badCallbacks.statuses.at(-1)?.status, 'error');

  // 2. Unauthorized message does not overwrite robotCode/sessionWebhooks; 502 HTML sessionWebhook falls back to OpenAPI; triggerReconnect works
  const openApiBodies: string[] = [];
  let dwInstances = 0;
  let dwDisconnects = 0;
  let handler: ((msg: DWClientDownStream) => void) | undefined;
  const driver = new DingTalkChannelDriver('ch-dt-cr', {
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok-1', expireIn: 7200 }));
      }
      if (url.includes('sendBySession')) {
        return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        openApiBodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ processQueryKey: 'ok' }));
      }
      return new Response(JSON.stringify({ errcode: 0 }));
    },
    dwClientFactory: () => {
      dwInstances += 1;
      return {
        registerCallbackListener: (_t, cb) => {
          handler = cb;
        },
        connect: async () => {},
        disconnect: () => {
          dwDisconnects += 1;
        },
        socketCallBackResponse: () => {},
      };
    },
  });

  const cb = makeCallbacks();
  cb.callbacks.onMessage = async (msg) => {
    // Only authorize 'owner-staff', reject 'attacker-staff'
    if (msg.senderId === 'owner-staff') {
      driver.onAuthorizedInbound(msg.chatId, undefined, msg.messageId);
    }
  };
  await driver.start({ clientId: 'real-robot-code', clientSecret: 'sec' }, {}, cb.callbacks);

  // Unauthorized sender tries to poison robotCode & sessionWebhook
  handler?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'a',
      connectionId: 'c',
      contentType: 'application/json',
      messageId: 'm-atk',
      time: '1',
      topic: 't',
    },
    data: JSON.stringify({
      msgId: 'm-atk',
      conversationType: '1',
      senderStaffId: 'attacker-staff',
      robotCode: 'POISONED_CODE',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=atk',
      sessionWebhookExpiredTime: Date.now() + 600_000,
      msgtype: 'text',
      text: { content: 'hack' },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));

  // Authorized owner with valid sessionWebhook that returns 502 HTML -> falls back to OpenAPI with original robotCode
  handler?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'a',
      connectionId: 'c',
      contentType: 'application/json',
      messageId: 'm-own',
      time: '2',
      topic: 't',
    },
    data: JSON.stringify({
      msgId: 'm-own',
      conversationType: '1',
      senderStaffId: 'owner-staff',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=502test',
      sessionWebhookExpiredTime: Date.now() + 600_000,
      msgtype: 'text',
      text: { content: 'hello' },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));

  await driver.sendText('owner-staff', 'Fallback reply');
  assert.equal(openApiBodies.length, 1, '502 HTML sessionWebhook must fall back cleanly to OpenAPI');
  assert.ok(
    openApiBodies[0]!.includes('"robotCode":"real-robot-code"'),
    'unauthorized sender must not overwrite robotCode',
  );

  driver.triggerReconnect();
  assert.equal(dwDisconnects, 1);
  assert.equal(dwInstances, 2);
  await driver.stop();
});

test('Track 3 CR2 (P1-2, P1-4, P2-2, P2-5): WeCom multibyte signature guard, DingTalk stale client & URL/redirect/safe-JSON hardening, Discord/Slack/WeCom safe JSON & closing-socket ws.send guard', async () => {
  // 1. P1-2: verifyWeComSignature rejects multibyte 40-char string without throwing RangeError
  assert.equal(
    verifyWeComSignature({
      token: 'wecom-tok',
      timestamp: '1700000000',
      nonce: '123456',
      signature: `${'a'.repeat(39)}中`,
    }),
    false,
  );
  assert.equal(
    verifyWeComSignature({
      token: 'wecom-tok',
      timestamp: '1700000000',
      nonce: '123456',
      signature: 'z'.repeat(40),
    }),
    false,
  );

  // 2. P1-4: DingTalk TOPIC_ROBOT callback ignores frames from stale client after reconnect/stop
  const handlers: Array<(msg: DWClientDownStream) => void> = [];
  const ackCounts = [0, 0];
  let clientIndex = 0;
  const inboundIds: string[] = [];
  const dtDriver = new DingTalkChannelDriver('ch-dt-stale', {
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok-stale', expireIn: 7200 }));
      }
      return new Response(JSON.stringify({ errcode: 0 }));
    },
    dwClientFactory: () => {
      const idx = clientIndex++;
      return {
        registerCallbackListener: (_t, cb) => {
          handlers[idx] = cb;
        },
        connect: async () => {},
        disconnect: () => {},
        socketCallBackResponse: () => {
          ackCounts[idx] = (ackCounts[idx] ?? 0) + 1;
        },
      };
    },
  });
  const dtCb = makeCallbacks();
  dtCb.callbacks.onMessage = (msg) => {
    inboundIds.push(msg.messageId);
  };
  await dtDriver.start({ clientId: 'cid', clientSecret: 'csec' }, {}, dtCb.callbacks);
  dtDriver.triggerReconnect();

  // Frame arriving on the OLD client (handlers[0]) must be dropped completely
  handlers[0]?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'a',
      connectionId: 'c1',
      contentType: 'application/json',
      messageId: 'm-stale',
      time: '1',
      topic: 't',
    },
    data: JSON.stringify({
      msgId: 'm-stale',
      conversationType: '1',
      senderStaffId: 'u1',
      msgtype: 'text',
      text: { content: 'stale frame' },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ackCounts[0], 0, 'stale DingTalk client must not ACK buffered frames');
  assert.deepEqual(inboundIds, [], 'stale DingTalk client must not dispatch inbound messages');
  await dtDriver.stop();

  // 3. P2-2: URL allowlist hardening (userinfo & non-443 ports), DingTalk sessionWebhook redirect:'error', and readJsonBodySafe on remaining 4 calls
  assert.equal(isAllowedDingTalkWebhookUrl('https://user:pass@oapi.dingtalk.com/robot/sendBySession?session=1'), false);
  assert.equal(isAllowedDingTalkWebhookUrl('https://oapi.dingtalk.com:8443/robot/sendBySession?session=1'), false);
  assert.equal(isAllowedDingTalkWebhookUrl('https://oapi.dingtalk.com:443/robot/sendBySession?session=1'), true);

  let capturedWebhookInit: RequestInit | undefined;
  let dtHandler: ((msg: DWClientDownStream) => void) | undefined;
  const dtHardened = new DingTalkChannelDriver('ch-dt-p2', {
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok-p2', expireIn: 7200 }));
      }
      if (url.includes('sendBySession')) {
        capturedWebhookInit = init;
        return new Response(JSON.stringify({ errcode: 0 }));
      }
      if (url.includes('/media/upload')) {
        return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      }
      if (url.endsWith('/v1.0/robot/messageFiles/download')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { downloadCode?: string };
        if (body.downloadCode === 'bad-port') {
          return new Response(JSON.stringify({ downloadUrl: 'https://oapi.dingtalk.com:8443/file.bin' }));
        }
        if (body.downloadCode === 'bad-userinfo') {
          return new Response(JSON.stringify({ downloadUrl: 'https://u:p@oapi.dingtalk.com/file.bin' }));
        }
        return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      }
      return new Response(JSON.stringify({ errcode: 0 }));
    },
    dwClientFactory: () => ({
      registerCallbackListener: (_t, cb) => {
        dtHandler = cb;
      },
      connect: async () => {},
      disconnect: () => {},
      socketCallBackResponse: () => {},
    }),
  });
  const dtP2Cb = makeCallbacks();
  dtP2Cb.callbacks.onMessage = (msg) => {
    dtHardened.onAuthorizedInbound(msg.chatId, undefined, msg.messageId);
  };
  await dtHardened.start({ clientId: 'cid', clientSecret: 'csec' }, {}, dtP2Cb.callbacks);
  dtHandler?.({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      appId: 'a',
      connectionId: 'c1',
      contentType: 'application/json',
      messageId: 'm-redir',
      time: '1',
      topic: 't',
    },
    data: JSON.stringify({
      msgId: 'm-redir',
      conversationType: '1',
      senderStaffId: 'owner-1',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=ok',
      sessionWebhookExpiredTime: Date.now() + 600_000,
      msgtype: 'text',
      text: { content: 'ping' },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  await dtHardened.sendText('owner-1', 'pong');
  assert.equal(capturedWebhookInit?.redirect, 'error', 'DingTalk sessionWebhook POST must set redirect: error');

  await assert.rejects(
    () => dtHardened.sendMedia('owner-1', { kind: 'file', fileName: 'a.txt', bytes: Buffer.from('hi') }),
    (err: unknown) => err instanceof Error && !(err instanceof SyntaxError) && err.message.includes('502'),
  );
  const dtDlRes = await dtHardened.downloadInboundMedia([
    { kind: 'file', fileKey: 'bad-port', fileName: 'a.bin' },
    { kind: 'file', fileKey: 'bad-userinfo', fileName: 'b.bin' },
    { kind: 'file', fileKey: 'html-502', fileName: 'c.bin' },
  ]);
  assert.equal(dtDlRes[0]?.ok, false);
  assert.equal(dtDlRes[0]?.errorCode, 'DINGTALK_MEDIA_INVALID_URL');
  assert.equal(dtDlRes[1]?.ok, false);
  assert.equal(dtDlRes[1]?.errorCode, 'DINGTALK_MEDIA_INVALID_URL');
  assert.equal(dtDlRes[2]?.ok, false);
  assert.equal(dtDlRes[2]?.errorCode, 'DINGTALK_MEDIA_INVALID_URL');
  await dtHardened.stop();

  // Slack media URL allowlist (userinfo/port) + sendMedia 502 HTML safe JSON
  const slackHardened = new SlackChannelDriver('ch-slack-p2', {
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/auth.test')) {
        return new Response(JSON.stringify({ ok: true, user_id: 'U_BOT', bot_id: 'B1', user: 'TideBot' }));
      }
      if (url.endsWith('/files.getUploadURLExternal')) {
        return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  await slackHardened.start({ botToken: 'xoxb-ok' }, {}, makeCallbacks().callbacks);
  const slackDl = await slackHardened.downloadInboundMedia([
    { kind: 'file', fileName: 'a.png', downloadUrl: 'https://user:pass@files.slack.com/files/a.png' },
    { kind: 'file', fileName: 'b.png', downloadUrl: 'https://files.slack.com:8443/files/b.png' },
  ]);
  assert.equal(slackDl[0]?.ok, false);
  assert.equal(slackDl[0]?.errorCode, 'SLACK_MEDIA_INVALID_URL');
  assert.equal(slackDl[1]?.ok, false);
  assert.equal(slackDl[1]?.errorCode, 'SLACK_MEDIA_INVALID_URL');
  await assert.rejects(
    () => slackHardened.sendMedia('C1', { kind: 'file', fileName: 'a.txt', bytes: Buffer.from('hi') }),
    (err: unknown) => err instanceof Error && !(err instanceof SyntaxError) && err.message.includes('502'),
  );
  await slackHardened.stop();

  // WeCom webhook 502 HTML safe JSON
  const wecomWebhook = new WeComChannelDriver('ch-wecom-p2', {
    fetchImpl: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
  });
  await wecomWebhook.start(
    { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' },
    {},
    makeCallbacks().callbacks,
  );
  await assert.rejects(
    () => wecomWebhook.sendText('chat', 'hi'),
    (err: unknown) => err instanceof Error && !(err instanceof SyntaxError) && err.message.includes('502'),
  );
  await wecomWebhook.stop();

  // 4. P2-2 & P2-5: Discord media URL allowlist (userinfo/port) + closing-socket synchronous ws.send() throw guard in op:10 & op:1
  class ThrowingSendSocket extends MockWebSocket {
    override send(_data: string): void {
      throw new Error('WebSocket is not open: readyState 3 (CLOSED)');
    }
  }
  const throwingSockets: ThrowingSendSocket[] = [];
  const discordHardened = new DiscordChannelDriver('ch-disc-p2', {
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/users/@me')) {
        return new Response(JSON.stringify({ id: 'bot-1', username: 'TideBot' }));
      }
      if (url.endsWith('/gateway/bot')) {
        return new Response(JSON.stringify({ url: 'wss://gateway.discord.gg' }));
      }
      return new Response(JSON.stringify({ id: 'm1' }));
    },
    wsFactory: () => {
      const ws = new ThrowingSendSocket();
      throwingSockets.push(ws);
      return ws;
    },
  });
  await discordHardened.start({ botToken: 'disc-tok' }, {}, makeCallbacks().callbacks);
  const discDl = await discordHardened.downloadInboundMedia([
    { kind: 'image', fileName: 'a.png', downloadUrl: 'https://user:pass@cdn.discordapp.com/a.png' },
    { kind: 'image', fileName: 'b.png', downloadUrl: 'https://cdn.discordapp.com:8443/b.png' },
  ]);
  assert.equal(discDl[0]?.ok, false);
  assert.equal(discDl[0]?.errorCode, 'DISCORD_MEDIA_INVALID_URL');
  assert.equal(discDl[1]?.ok, false);
  assert.equal(discDl[1]?.errorCode, 'DISCORD_MEDIA_INVALID_URL');

  assert.doesNotThrow(() => {
    throwingSockets[0]!.emitJson({ op: 10, d: { heartbeat_interval: 60_000 } });
    throwingSockets[0]!.emitJson({ op: 1, d: null });
  }, 'Discord op:10 and op:1 handlers must swallow synchronous ws.send errors on closing sockets');
  await discordHardened.stop();
});
