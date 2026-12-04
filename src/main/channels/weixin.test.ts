import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import type { Data, Item, Run, Runs, Store } from '../../shared/host';
import type { DomainSecrets } from '../domains/mcp';
import { createChannels } from './index';
import { isSensitiveAttentionForIm, NumericInteractionRouter } from './numeric-interactions';
import { SameOriginOutboundGuard } from './same-origin-guard';
import type { ChannelRecord } from './types';
import {
  chunkWechatText,
  decodeInboundWeixinMessage,
  filterWechatMarkdown,
  type IlinkFetchLike,
  MessageItemType,
  MessageType,
  validateTencentIlinkBaseUrl,
  validateTencentMediaUrl,
  validateTencentQrUrl,
  validateTencentRedirectHost,
  WeixinRuntimeStore,
} from './weixin';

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

test('WeChat SSRF guards enforce official Tencent HTTPS default-port origins only', () => {
  equal(validateTencentIlinkBaseUrl('https://ilinkai.weixin.qq.com').origin, 'https://ilinkai.weixin.qq.com');
  equal(validateTencentIlinkBaseUrl('https://sh.ilinkai.weixin.qq.com/').origin, 'https://sh.ilinkai.weixin.qq.com');
  equal(validateTencentQrUrl('https://weixin.qq.com/x/abc123'), 'https://weixin.qq.com/x/abc123');
  equal(validateTencentRedirectHost('sz.ilinkai.weixin.qq.com'), 'https://sz.ilinkai.weixin.qq.com');
  equal(
    validateTencentMediaUrl('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=x').hostname,
    'novac2c.cdn.weixin.qq.com',
  );

  for (const bad of [
    'http://ilinkai.weixin.qq.com',
    'https://ilinkai.weixin.qq.com:8443',
    'https://user:pass@ilinkai.weixin.qq.com',
    'https://127.0.0.1/',
    'https://169.254.169.254/latest/meta-data/',
    'https://evil-weixin.qq.com.attacker.test/',
    'blob:https://ilinkai.weixin.qq.com/123',
    'https://ilinkai.weixin.qq.com/path?foo=bar',
  ]) {
    throws(() => validateTencentIlinkBaseUrl(bad));
  }
  throws(() => validateTencentRedirectHost('evil.example.com'));
  throws(() => validateTencentRedirectHost('ilinkai.weixin.qq.com:8080'));
  throws(() => validateTencentQrUrl('http://weixin.qq.com/x/abc'));
  throws(() => validateTencentMediaUrl('http://novac2c.cdn.weixin.qq.com/c2c/download'));
});

test('filterWechatMarkdown and chunkWechatText preserve code blocks and split cleanly', () => {
  const md = [
    '##### Subheading',
    '这是*中文斜体*与~~删除线~~以及![img](https://example.com/a.png)正文，**加粗保留**。',
    '行内代码 `*保持原样* ~~不删~~` 结束。',
    '```ts',
    'const x = "~~keep~~ *keep*";',
    '```',
  ].join('\n');
  const cleaned = filterWechatMarkdown(md);
  ok(cleaned.includes('Subheading'));
  ok(!cleaned.includes('##### '));
  ok(cleaned.includes('这是中文斜体与删除线以及正文，**加粗保留**。'));
  ok(cleaned.includes('`*保持原样* ~~不删~~`'));
  ok(cleaned.includes('const x = "~~keep~~ *keep*";'));

  const longCode = `Intro\n\n\`\`\`ts\n${Array.from({ length: 60 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n\`\`\`\n\nOutro`;
  const chunks = chunkWechatText(longCode, 300);
  ok(chunks.length >= 3);
  for (const chunk of chunks) {
    ok(Array.from(chunk).length <= 300);
    const fenceCount = (chunk.match(/```/g) ?? []).length;
    equal(fenceCount % 2, 0, 'Every chunk must have balanced code fences');
  }
});

test('decodeInboundWeixinMessage extracts text, built-in voice transcript, quote, and unsupported media kinds', () => {
  const decoded = decodeInboundWeixinMessage({
    message_id: 42,
    from_user_id: 'wx_owner_1@im.wechat',
    message_type: MessageType.USER,
    context_token: 'ctx_tok_1',
    referenced_msg_id: 'bot_msg_9',
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: '请帮我总结一下' },
        ref_msg: { title: '上一条', message_item: { type: MessageItemType.TEXT, text_item: { text: '历史报告正文' } } },
      },
      {
        type: MessageItemType.VOICE,
        voice_item: { text: '语音补充需求' },
      },
      {
        type: MessageItemType.VIDEO,
        video_item: { video_size: 1024 },
      },
    ],
  });
  ok(decoded);
  equal(decoded.messageId, 'wx:42');
  equal(decoded.text, '请帮我总结一下\n语音补充需求');
  equal(decoded.quote?.text, '历史报告正文');
  equal(decoded.quote?.referencedMessageId, 'bot_msg_9');
  deepEqual(decoded.unsupportedMediaKinds, ['video']);

  // Bot echo messages must be ignored.
  equal(
    decodeInboundWeixinMessage({
      from_user_id: 'bot',
      message_type: MessageType.BOT,
      context_token: 'ctx',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: 'echo' } }],
    }),
    null,
  );
});

test('SameOriginOutboundGuard revokes active IM runs when non-IM activity enters the same session', () => {
  const guard = new SameOriginOutboundGuard();
  guard.trackRun('sess_1', 'run_im_1');
  guard.trackRun('sess_2', 'run_im_2');
  equal(guard.canDeliver('run_im_1'), true);

  const revoked = guard.revokeSession('sess_1');
  deepEqual(revoked, ['run_im_1']);
  equal(guard.canDeliver('run_im_1'), false);
  equal(guard.canDeliver('run_im_2'), true);

  guard.releaseRun('run_im_1');
  equal(guard.canDeliver('run_im_1'), true);
});

test('NumericInteractionRouter handles approvals, options, freeform inputs, and sensitive attention guard', () => {
  equal(isSensitiveAttentionForIm({ secretHandoff: true }), true);
  equal(isSensitiveAttentionForIm({ ephemeralPrivacy: true }), true);
  equal(isSensitiveAttentionForIm({ toolName: 'shell' }), false);

  const router = new NumericInteractionRouter();
  router.register({
    kind: 'approval',
    attentionId: 'att_1',
    channelId: 'ch_wx',
    chatId: 'u1',
    title: 'Run tests',
    sessionApprovalEligible: true,
    groupOrigin: false,
  });

  deepEqual(router.tryParseReply('ch_wx', 'u1', 'hello'), { matched: false });
  deepEqual(router.tryParseReply('ch_wx', 'u1', '3'), {
    matched: true,
    kind: 'approval',
    attentionId: 'att_1',
    decision: 'allow',
    rememberForSession: true,
    groupOrigin: false,
  });

  router.register({
    kind: 'input',
    attentionId: 'att_2',
    channelId: 'ch_wx',
    chatId: 'u1',
    title: 'Choose env',
    options: [
      { label: 'Staging', value: 'staging' },
      { label: 'Production', value: 'prod' },
    ],
    allowFreeform: false,
  });

  deepEqual(router.tryParseReply('ch_wx', 'u1', '2'), {
    matched: true,
    kind: 'input',
    attentionId: 'att_2',
    decision: 'allow',
    answer: 'prod',
  });
  deepEqual(router.tryParseReply('ch_wx', 'u1', '取消'), {
    matched: true,
    kind: 'input',
    attentionId: 'att_2',
    decision: 'deny',
  });
});

test('Personal WeChat end-to-end: 8-state QR (redirect + verify_code), quote cache, typing, numeric approval, secret block, /stop, same-origin revoke, -14 expiry, and delete cleanup', async () => {
  const { store, secrets, secretBox } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper BOT', archived: false });

  const qrPollHosts: string[] = [];
  const qrVerifyCodes: string[] = [];
  const sentTexts: Array<{ to: string; text: string; contextToken: string; clientId: string }> = [];
  const typingEvents: Array<{ to: string; status: number }> = [];
  const pendingInbound: Array<Record<string, unknown>> = [];
  let triggerSessionExpired = false;
  let qrPollStep = 0;

  const mockFetch: IlinkFetchLike = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const path = url.pathname;
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Data) : {};

    if (path === '/ilink/bot/get_bot_qrcode') {
      return jsonResponse({
        qrcode: 'qr_token_1',
        qrcode_img_content: 'https://weixin.qq.com/x/qr-test-1',
      });
    }
    if (path === '/ilink/bot/get_qrcode_status') {
      qrPollHosts.push(url.hostname);
      const vc = url.searchParams.get('verify_code');
      if (vc) qrVerifyCodes.push(vc);
      qrPollStep += 1;
      if (qrPollStep === 1) {
        return jsonResponse({ status: 'scaned_but_redirect', redirect_host: 'sz.ilinkai.weixin.qq.com' });
      }
      if (qrPollStep === 2) {
        return jsonResponse({ status: 'need_verifycode' });
      }
      return jsonResponse({
        status: 'confirmed',
        bot_token: 'wx_secret_token_super_private_999',
        ilink_bot_id: 'bot_wx_1@im.bot',
        ilink_user_id: 'owner_wx_1@im.wechat',
        baseurl: 'https://sz.ilinkai.weixin.qq.com',
      });
    }
    if (path === '/ilink/bot/msg/notifystart' || path === '/ilink/bot/msg/notifystop') {
      return jsonResponse({ ret: 0 });
    }
    if (path === '/ilink/bot/getconfig') {
      return jsonResponse({ ret: 0, typing_ticket: 'ticket_1' });
    }
    if (path === '/ilink/bot/sendtyping') {
      typingEvents.push({
        to: String(parsedBody.ilink_user_id ?? ''),
        status: Number(parsedBody.status ?? 0),
      });
      return jsonResponse({ ret: 0 });
    }
    if (path === '/ilink/bot/sendmessage') {
      const msg = (parsedBody.msg ?? {}) as Data;
      const items = Array.isArray(msg.item_list) ? (msg.item_list as Array<{ text_item?: { text?: string } }>) : [];
      sentTexts.push({
        to: String(msg.to_user_id ?? ''),
        text: String(items[0]?.text_item?.text ?? ''),
        contextToken: String(msg.context_token ?? ''),
        clientId: String(msg.client_id ?? ''),
      });
      return jsonResponse({ ret: 0 });
    }
    if (path === '/ilink/bot/getupdates') {
      if (triggerSessionExpired) {
        triggerSessionExpired = false;
        return jsonResponse({ ret: -1, errcode: -14 });
      }
      const nextBatch = pendingInbound.splice(0, pendingInbound.length);
      if (nextBatch.length > 0) {
        return jsonResponse({
          ret: 0,
          msgs: nextBatch,
          get_updates_buf: `cursor_${Date.now()}`,
        });
      }
      await new Promise((r) => setTimeout(r, 30));
      return jsonResponse({ ret: 0, msgs: [], get_updates_buf: String(parsedBody.get_updates_buf ?? '') });
    }
    return jsonResponse({ ret: 0 });
  };

  // Controlled Runs mock so we can inspect submitted prompts, approvals, /stop, and mixed-origin revocation.
  const runMap = new Map<string, Run>();
  const runResolvers = new Map<string, (run: Run) => void>();
  const cancelledRuns: string[] = [];
  const submittedPrompts: Array<{ runId: string; sessionId: string; text: string; origin: Data }> = [];
  const attentionRecords = new Map<
    string,
    Item & { version: number; runId: string; kind: string; status: string; details: Data; expiresAt?: number }
  >();
  const attentionResponses: Data[] = [];
  let runSeq = 0;

  const mockRuns = {
    get: (runId: string) => runMap.get(runId),
    cancel: (runId: string) => {
      cancelledRuns.push(runId);
      const run = runMap.get(runId);
      if (run) {
        const cancelled = { ...run, status: 'cancelled' as const };
        runMap.set(runId, cancelled);
        runResolvers.get(runId)?.(cancelled);
      }
      return runMap.get(runId)!;
    },
    wait: (runId: string) =>
      new Promise<Run>((resolve) => {
        runResolvers.set(runId, resolve);
      }),
  } as unknown as Runs;

  const channels = createChannels(
    store,
    mockRuns,
    secrets,
    {
      submitBotMessage: (params) => {
        const runId = `run_${++runSeq}`;
        const sessionId = `sess_${params.sessionKey}`;
        const run = {
          id: runId,
          status: 'running',
          text: '',
          request: {
            trigger: 'bot_message',
            executor: { kind: 'bot', id: params.botId },
            target: { sessionId },
            input: { text: params.text },
            origin: params.origin,
          },
        } as unknown as Run;
        runMap.set(runId, run);
        submittedPrompts.push({ runId, sessionId, text: params.text, origin: params.origin });
        return { runId, sessionId, messageId: `msg_${runSeq}` };
      },
      respondAttention: (input) => {
        attentionResponses.push(input);
        const rec = attentionRecords.get(String(input.attentionId));
        if (rec) {
          rec.status = input.decision === 'allow' ? 'approved' : 'denied';
          channels.onAttentionSettled({ id: rec.id, status: rec.status });
        }
        return { id: input.attentionId, version: 2 };
      },
      getAttention: (attentionId) => attentionRecords.get(attentionId),
    },
    undefined,
    {
      weixinFetchImpl: mockFetch,
      weixinQrPollTimeoutMs: 500,
      weixinPollTimeoutMs: 500,
      weixinChunkPaceMs: 0,
      weixinIdlePollDelayMs: 10,
      weixinRenderQrDataUrl: async (url) => `data:image/png;base64,MOCK:${url}`,
    },
  );

  try {
    // 1. Start QR login -> redirect -> verify_code -> confirmed.
    const started = (await channels.handlers['channels.weixin.qrBegin']({
      name: 'My Personal WeChat',
      defaultBotId: 'bot_1',
    })) as { runId: number; status: string; qrDataUrl?: string };
    equal(started.status, 'pending');
    ok(started.qrDataUrl?.startsWith('data:image/png;base64,'));

    await waitFor(() => {
      const snap = channels.handlers['channels.weixin.qrStatus']({ runId: started.runId }) as { status: string } | null;
      return snap?.status === 'verify_required';
    });
    ok(qrPollHosts.includes('sz.ilinkai.weixin.qq.com'), 'Must follow validated redirect_host');

    await channels.handlers['channels.weixin.qrSubmitCode']({ runId: started.runId, code: '654321' });
    await waitFor(() => {
      const snap = channels.handlers['channels.weixin.qrStatus']({ runId: started.runId }) as { status: string } | null;
      return snap?.status === 'connected';
    });
    deepEqual(qrVerifyCodes, ['654321']);

    const listed = channels.handlers['channels.list']({}) as ChannelRecord[];
    equal(listed.length, 1);
    const wxChannel = listed[0]!;
    equal(wxChannel.platform, 'weixin');
    equal(wxChannel.groupPolicy, 'disabled');
    equal(wxChannel.ownerUserId, 'owner_wx_1@im.wechat');
    equal(wxChannel.status, 'connected');
    ok(!JSON.stringify(listed).includes('wx_secret_token_super_private_999'), 'bot_token must never leak via IPC');

    // 2. Inbound DM triggers typing + BOT run -> reply sent & stored in quote cache + typing cancelled.
    pendingInbound.push({
      message_id: 'm_in_1',
      from_user_id: 'owner_wx_1@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_100',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '你好助手' } }],
    });
    await waitFor(() => submittedPrompts.length === 1);
    equal(submittedPrompts[0]!.text, '你好助手');
    await waitFor(() => typingEvents.some((e) => e.status === 1));

    // Settle run 1 with an answer (and ensure secret redaction works).
    const firstRunId = submittedPrompts[0]!.runId;
    const run1 = {
      ...runMap.get(firstRunId)!,
      status: 'succeeded' as const,
      text: '这是来自 BOT 的第一份回复 wx_secret_token_super_private_999',
    };
    runMap.set(firstRunId, run1);
    runResolvers.get(firstRunId)?.(run1);

    await waitFor(() => sentTexts.length === 1);
    equal(sentTexts[0]!.contextToken, 'ctx_100');
    ok(sentTexts[0]!.text.includes('这是来自 BOT 的第一份回复'));
    ok(!sentTexts[0]!.text.includes('wx_secret_token_super_private_999'), 'Outbound text must redact channel secrets');
    await waitFor(() => typingEvents.some((e) => e.status === 2));

    // 3. Quoted reply referencing BOT's sent message clientId restores original BOT text from bounded sent cache.
    const botSentClientId = sentTexts[0]!.clientId;
    pendingInbound.push({
      message_id: 'm_in_2',
      from_user_id: 'owner_wx_1@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_101',
      referenced_msg_id: botSentClientId,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '展开讲讲第二点' } }],
    });
    await waitFor(() => submittedPrompts.length === 2);
    ok(submittedPrompts[1]!.text.includes('这是来自 BOT 的第一份回复'));
    ok(submittedPrompts[1]!.text.includes('展开讲讲第二点'));

    // 4. Sensitive secretHandoff attention must NEVER open a capture slot; only sends static notice.
    const run2Id = submittedPrompts[1]!.runId;
    channels.onAttentionCreated({
      id: 'att_secret_1',
      runId: run2Id,
      kind: 'input',
      details: { secretHandoff: true, question: 'Enter API key' },
    });
    await waitFor(() => sentTexts.some((m) => m.text.includes('[Security Notice]')));

    // 5. Normal approval attention sends numbered text; replying "1" approves atomically.
    attentionRecords.set('att_appr_1', {
      id: 'att_appr_1',
      version: 1,
      runId: run2Id,
      kind: 'approval',
      status: 'pending',
      details: { toolLabel: 'Write file', argumentSummary: 'Write report.md', sessionApprovalEligible: true },
    });
    channels.onAttentionCreated(attentionRecords.get('att_appr_1')!);
    await waitFor(() =>
      sentTexts.some((m) => m.text.includes('1 - Allow once') && m.text.includes('3 - Allow for session')),
    );

    pendingInbound.push({
      message_id: 'm_in_3',
      from_user_id: 'owner_wx_1@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_102',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '1' } }],
    });
    await waitFor(() => attentionResponses.length === 1);
    equal(attentionResponses[0]!.attentionId, 'att_appr_1');
    equal(attentionResponses[0]!.decision, 'allow');
    await waitFor(() => sentTexts.some((m) => m.text.includes('[Approval Approved]')));

    // 6. Same-Origin Outbound Isolation: non-IM activity in run2's session revokes IM outbound delivery!
    const sentBeforeRevoke = sentTexts.length;
    const revoked = channels.notifyNonImSessionActivity(submittedPrompts[1]!.sessionId);
    deepEqual(revoked, [run2Id]);
    const run2Settled = { ...runMap.get(run2Id)!, status: 'succeeded' as const, text: 'Private desktop-only answer' };
    runMap.set(run2Id, run2Settled);
    runResolvers.get(run2Id)?.(run2Settled);
    await new Promise((r) => setTimeout(r, 80));
    equal(sentTexts.length, sentBeforeRevoke, 'Mixed-origin turn must NOT deliver reply back to WeChat');

    // 7. /stop command cancels active run in this WeChat chat.
    pendingInbound.push({
      message_id: 'm_in_4',
      from_user_id: 'owner_wx_1@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_103',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '开始一个耗时任务' } }],
    });
    await waitFor(() => submittedPrompts.length === 3);
    const run3Id = submittedPrompts[2]!.runId;

    pendingInbound.push({
      message_id: 'm_in_5',
      from_user_id: 'owner_wx_1@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_104',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '/stop' } }],
    });
    await waitFor(() => cancelledRuns.includes(run3Id));
    await waitFor(() => sentTexts.some((m) => m.text.includes('Stopped active task.')));

    // 8. errcode = -14 stops polling cleanly and marks channel WEIXIN_SESSION_EXPIRED.
    triggerSessionExpired = true;
    await waitFor(() => {
      const current = (channels.handlers['channels.list']({}) as ChannelRecord[])[0];
      return current?.status === 'error' && current?.errorCode === 'WEIXIN_SESSION_EXPIRED';
    });

    // 9. Deleting channel purges secrets, runtime cursor/contextTokens, and sent cache completely.
    const latestRow = (channels.handlers['channels.list']({}) as ChannelRecord[])[0]!;
    await channels.handlers['channels.delete']({ id: latestRow.id, expectedVersion: latestRow.version });
    equal(secretBox.size, 0);
    const runtimeStore = new WeixinRuntimeStore(store);
    equal(runtimeStore.getRuntime(latestRow.id), undefined);
    equal(
      runtimeStore.lookupSentMessage(
        latestRow.id,
        latestRow.bindingEpoch ?? '',
        'owner_wx_1@im.wechat',
        botSentClientId,
      ),
      undefined,
    );
  } finally {
    await channels.close();
  }
});
