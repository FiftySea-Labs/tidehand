import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COALESCABLE_READ_ACTIONS,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_DENIED_DESKTOP_ACTIONS,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createAttachments } from '../domains/attachments';
import { createBots } from '../domains/bots';
import type { DomainSecrets } from '../domains/mcp';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { projectRemoteResult } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import type { WorkspaceStore } from '../storage/sqlite';
import { createChannels } from './index';
import {
  extractInputPromptSpec,
  formatNumericInputPrompt,
  isSensitiveAttentionForIm,
  NumericInteractionRouter,
} from './numeric-interactions';
import { SameOriginOutboundGuard } from './same-origin-guard';
import type { ChannelDriver, ChannelRecord } from './types';
import {
  aes128EcbPaddedSize,
  chunkWechatText,
  decodeInboundWeixinMessage,
  decryptWeixinAes128Ecb,
  downloadWeixinMedia,
  encryptWeixinAes128Ecb,
  filterWechatMarkdown,
  type IlinkFetchLike,
  MessageItemType,
  MessageType,
  parseWeixinAesKey,
  prepareWeixinUpload,
  sanitizeWeixinFileName,
  sniffWeixinMediaType,
  uploadWeixinCiphertext,
  validateTencentIlinkBaseUrl,
  validateTencentMediaUrl,
  validateTencentQrUrl,
  validateTencentRedirectHost,
  WEIXIN_MEDIA_MAX_BYTES,
  WeixinChannelDriver,
  WeixinMediaCache,
  WeixinQrRegistrationManager,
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

test('WeChat rejects unauthorized strangers before persisting contextToken, clearing errors, or replying to media', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const pendingInbound: Array<Record<string, unknown>> = [];
  const sentTexts: Array<{ to: string; text: string }> = [];

  const fetchImpl: IlinkFetchLike = async (url, init) => {
    const parsed = new URL(url);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (parsed.pathname.endsWith('/ilink/bot/getupdates')) {
      const batch = pendingInbound.splice(0, pendingInbound.length);
      return jsonResponse({ ret: 0, msgs: batch, get_updates_buf: `c_${batch.length}` });
    }
    if (parsed.pathname.endsWith('/ilink/bot/sendmessage')) {
      const msg = body.msg as { to_user_id: string; item_list: Array<{ text_item?: { text?: string } }> };
      sentTexts.push({ to: msg.to_user_id, text: msg.item_list[0]?.text_item?.text ?? '' });
      return jsonResponse({ ret: 0 });
    }
    return jsonResponse({ ret: 0 });
  };

  const runsStub: Runs = {
    get: () => undefined,
    events: () => [],
    start: () => {
      throw new Error('unused');
    },
    wait: async () => {
      throw new Error('unused');
    },
    cancel: () => {
      throw new Error('unused');
    },
  };

  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: () => {
        throw new Error('stranger must never submit a BOT turn');
      },
      respondAttention: () => ({}),
      getAttention: () => undefined,
    },
    undefined,
    {
      weixinFetchImpl: fetchImpl,
      weixinPollTimeoutMs: 5_000,
      weixinIdlePollDelayMs: 20,
      weixinChunkPaceMs: 0,
    },
  );

  try {
    const saved = (await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'Personal WeChat',
      enabled: true,
      defaultBotId: 'bot_1',
      ownerUserId: 'owner_wx@im.wechat',
      ownerDmChatId: 'owner_wx@im.wechat',
      bindingEpoch: 'epoch_auth_test',
      credentials: { botToken: 'tok_auth_secret', ilinkBotId: 'bot_wx' },
    })) as ChannelRecord;

    // Seed an active delivery warning on the owner channel.
    const existing = store.get<ChannelRecord>('channels', saved.id)!;
    store.put('channels', { ...existing, lastDeliveryError: 'WEIXIN_REPLY_WINDOW_EXPIRED' });

    // Unauthorized stranger sends an unsupported video AND a text message.
    pendingInbound.push(
      {
        message_id: 'stranger_vid_1',
        from_user_id: 'stranger_wx@im.wechat',
        message_type: MessageType.USER,
        context_token: 'stranger_ctx_1',
        item_list: [{ type: MessageItemType.VIDEO }],
      },
      {
        message_id: 'stranger_txt_1',
        from_user_id: 'stranger_wx@im.wechat',
        message_type: MessageType.USER,
        context_token: 'stranger_ctx_2',
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: 'hello' } }],
      },
    );
    await new Promise((r) => setTimeout(r, 120));

    equal(sentTexts.length, 0, 'stranger must receive zero replies');
    const runtimeStore = new WeixinRuntimeStore(store);
    equal(
      runtimeStore.getContextToken(saved.id, 'epoch_auth_test', 'stranger_wx@im.wechat'),
      undefined,
      'stranger contextToken must never be persisted',
    );
    equal(
      store.get<ChannelRecord>('channels', saved.id)?.lastDeliveryError,
      'WEIXIN_REPLY_WINDOW_EXPIRED',
      'stranger message must never clear owner delivery error',
    );

    // Authorized owner sending an unsupported video DOES refresh contextToken, clear warning, and get guidance.
    pendingInbound.push({
      message_id: 'owner_vid_1',
      from_user_id: 'owner_wx@im.wechat',
      message_type: MessageType.USER,
      context_token: 'owner_ctx_fresh',
      item_list: [{ type: MessageItemType.VIDEO }],
    });
    await waitFor(() => sentTexts.length === 1);
    equal(sentTexts[0]!.to, 'owner_wx@im.wechat');
    ok(sentTexts[0]!.text.includes('not supported yet'));
    equal(runtimeStore.getContextToken(saved.id, 'epoch_auth_test', 'owner_wx@im.wechat'), 'owner_ctx_fresh');
    equal(store.get<ChannelRecord>('channels', saved.id)?.lastDeliveryError, undefined);

    // clearOwner removes WeChat runtime state cleanly.
    const latest = store.get<ChannelRecord>('channels', saved.id)!;
    channels.handlers['channels.clearOwner']({ id: latest.id, expectedVersion: latest.version });
    equal(runtimeStore.getRuntime(saved.id), undefined);
  } finally {
    await channels.close();
  }
});

test('WeixinChannelDriver.triggerReconnect wakes an active retry backoff immediately without deadlock', async () => {
  const { store } = createMemoryStoreAndSecrets();
  const runtimeStore = new WeixinRuntimeStore(store);
  let pollCalls = 0;

  const fetchImpl: IlinkFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/ilink/bot/getupdates')) {
      pollCalls += 1;
      if (pollCalls === 1) {
        throw new Error('simulated transient disconnect');
      }
      return jsonResponse({ ret: 0, msgs: [], get_updates_buf: 'recovered' });
    }
    return jsonResponse({ ret: 0 });
  };

  const driver = new WeixinChannelDriver('ch_wake', {
    runtimeStore,
    fetchImpl,
    pollTimeoutMs: 5_000,
    idlePollDelayMs: 25,
    chunkPaceMs: 0,
  });

  try {
    await driver.start(
      { botToken: 'tok_wake', ilinkBotId: 'bot_wake' },
      { bindingEpoch: 'ep_wake' },
      {
        onStatus: () => {},
        onMessage: () => {},
        onAction: () => {},
      },
    );
    await waitFor(() => pollCalls === 1);
    // Allow loop to enter retry backoff (normally 1,000ms+).
    await new Promise((r) => setTimeout(r, 30));
    const before = Date.now();
    driver.triggerReconnect();
    await waitFor(() => pollCalls >= 2, 500);
    ok(Date.now() - before < 500, 'triggerReconnect must wake retry backoff immediately');
  } finally {
    await driver.stop();
  }
});

test('SameOriginOutboundGuard revokes IM delivery immediately when a real non-IM run is queued on the same session', async () => {
  const { store } = createMemoryStoreAndSecrets();
  const events: Array<{ runId: string; seq: number; type: string; payload: Data }> = [];
  const runtimeStore: WorkspaceStore = {
    ...store,
    append(event) {
      events.push(event);
    },
    events(runId, afterSeq = 0, limit = 200) {
      return events.filter((e) => e.runId === runId && e.seq > afterSeq).slice(0, limit);
    },
    close() {},
  };

  const guard = new SameOriginOutboundGuard();
  const runtime = createRuntime(runtimeStore);
  runtime.pause();

  runtime.onEvent((event, run) => {
    if (
      run.request.executor.kind === 'bot' &&
      typeof run.request.target.sessionId === 'string' &&
      (((event.type === 'queued' || event.type === 'started') && run.request.origin?.kind !== 'channel') ||
        event.type === 'steer_injected')
    ) {
      guard.revokeSession(run.request.target.sessionId);
    }
  });

  try {
    const imRun = runtime.runs.start({
      requestId: 'req_im_1',
      executor: { kind: 'bot', id: 'bot_1' },
      trigger: 'bot_message',
      target: { sessionId: 'sess_shared' },
      origin: { kind: 'channel', channelId: 'ch_1' },
      input: { text: 'from wechat' },
    });
    guard.trackRun('sess_shared', imRun.id);
    equal(guard.canDeliver(imRun.id), true);

    // Desktop sends a message to the same session while the IM run is active/queued.
    // Because sessions are serialized, this run enters `queued` and must immediately revoke IM delivery.
    const desktopRun = runtime.runs.start({
      requestId: 'req_desktop_1',
      executor: { kind: 'bot', id: 'bot_1' },
      trigger: 'bot_message',
      target: { sessionId: 'sess_shared' },
      origin: { kind: 'desktop' },
      input: { text: 'from desktop' },
    });
    equal(desktopRun.status, 'queued');
    equal(guard.canDeliver(imRun.id), false, 'queued non-IM run must immediately revoke IM outbound permission');
  } finally {
    await runtime.shutdown();
  }
});

test('Structured ask_user single_select, multi_select, and multi-question attentions route cleanly on IM', () => {
  const singleSpec = extractInputPromptSpec({
    type: 'ask_user',
    toolName: 'ask_user',
    question: 'Choose target environment',
    questions: [
      {
        id: 'env',
        header: 'Deploy',
        question: 'Choose target environment',
        type: 'single_select',
        options: [
          { label: 'Staging', value: 'staging', description: 'Pre-release' },
          { label: 'Production', value: 'prod' },
        ],
        required: true,
        allowOther: false,
      },
    ],
  });
  equal(singleSpec.supportedInIm, true);
  if (!singleSpec.supportedInIm) return;
  equal(singleSpec.questionId, 'env');
  equal(singleSpec.allowFreeform, false);
  equal(singleSpec.options.length, 2);
  const rendered = formatNumericInputPrompt({
    executorName: 'Deployer',
    question: singleSpec.question,
    options: singleSpec.options,
    allowFreeform: singleSpec.allowFreeform,
  });
  ok(rendered.includes('1 - Staging (Pre-release)'));
  ok(rendered.includes('2 - Production'));

  const router = new NumericInteractionRouter();
  router.register({
    kind: 'input',
    attentionId: 'att_single',
    channelId: 'ch_1',
    chatId: 'u1',
    title: singleSpec.question,
    questionId: singleSpec.questionId,
    options: singleSpec.options,
    multiSelect: singleSpec.multiSelect,
    allowFreeform: singleSpec.allowFreeform,
  });
  equal(router.tryParseReply('ch_1', 'u1', 'random freeform').matched, false);
  const picked = router.tryParseReply('ch_1', 'u1', '2');
  equal(picked.matched, true);
  if (picked.matched && picked.kind === 'input') {
    equal(picked.answer, 'prod');
  }

  // multi_select resolves multiple indices to JSON keyed by questionId.
  const multiSelectSpec = extractInputPromptSpec({
    type: 'ask_user',
    questions: [
      {
        id: 'regions',
        question: 'Select regions',
        type: 'multi_select',
        options: [
          { label: 'US', value: 'us' },
          { label: 'EU', value: 'eu' },
          { label: 'AP', value: 'ap' },
        ],
      },
    ],
  });
  equal(multiSelectSpec.supportedInIm, true);
  if (!multiSelectSpec.supportedInIm) return;
  router.register({
    kind: 'input',
    attentionId: 'att_multi_sel',
    channelId: 'ch_1',
    chatId: 'u1',
    title: multiSelectSpec.question,
    questionId: multiSelectSpec.questionId,
    options: multiSelectSpec.options,
    multiSelect: multiSelectSpec.multiSelect,
    allowFreeform: multiSelectSpec.allowFreeform,
  });
  const pickedMulti = router.tryParseReply('ch_1', 'u1', '1 3');
  equal(pickedMulti.matched, true);
  if (pickedMulti.matched && pickedMulti.kind === 'input') {
    deepEqual(JSON.parse(pickedMulti.answer!), { regions: ['us', 'ap'] });
  }

  // Multi-question ask_user must NOT register a broken single-turn capture slot.
  const multiQuestionSpec = extractInputPromptSpec({
    type: 'ask_user',
    questions: [
      { id: 'q1', question: 'First?', type: 'text' },
      { id: 'q2', question: 'Second?', type: 'text' },
    ],
  });
  equal(multiQuestionSpec.supportedInIm, false);
  if (!multiQuestionSpec.supportedInIm) {
    equal(multiQuestionSpec.questionCount, 2);
  }
});

test('Async approval card settlement race never leaves a zombie numeric slot swallowing subsequent chat', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const submittedTexts: string[] = [];
  const approvalUpdates: string[] = [];
  let releaseApprovalSend!: () => void;
  const approvalSendGate = new Promise<void>((resolve) => {
    releaseApprovalSend = resolve;
  });
  let driverCallbacks!: Parameters<ChannelDriver['start']>[2];

  const fakeDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      return { botIdentity: { id: 'wx_1', name: 'WeChat' } };
    },
    async stop() {},
    async sendText() {
      return { messageId: 'm_txt' };
    },
    async sendApprovalCard() {
      await approvalSendGate;
      return { messageId: 'm_appr' };
    },
    async updateApprovalResult(_chatId, _msgId, resolved) {
      approvalUpdates.push(resolved);
    },
  };

  let attentionStatus = 'pending';
  const run: Run = {
    id: 'run_race_1',
    request: {
      requestId: 'r1',
      executor: { kind: 'bot', id: 'bot_1' },
      trigger: 'bot_message',
      target: { sessionId: 's1' },
      origin: { kind: 'channel', channelId: '', chatType: 'dm', chatId: 'owner_1', isOwner: true },
      input: { text: 'hi' },
    },
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
  };

  const runsStub: Runs = {
    get: (runId) => (runId === run.id ? run : undefined),
    events: () => [],
    start: () => run,
    wait: async () => ({ ...run, status: 'succeeded', text: 'ok' }),
    cancel: () => ({ ...run, status: 'cancelled' }),
  };

  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: ({ text }) => {
        submittedTexts.push(text);
        return { runId: `sub_${submittedTexts.length}`, sessionId: 's1', messageId: `m_${submittedTexts.length}` };
      },
      respondAttention: () => ({}),
      getAttention: (attId) =>
        attId === 'att_race'
          ? {
              id: 'att_race',
              version: 1,
              runId: run.id,
              kind: 'approval',
              status: attentionStatus,
              details: {},
            }
          : undefined,
    },
    () => fakeDriver,
  );

  try {
    const saved = (await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'WeChat',
      enabled: true,
      defaultBotId: 'bot_1',
      ownerUserId: 'owner_1',
      ownerDmChatId: 'owner_1',
      credentials: { botToken: 'tok_race', ilinkBotId: 'wx_1' },
    })) as ChannelRecord;
    (run.request.origin as Data).channelId = saved.id;

    // 1. Trigger approval creation (sendApprovalCard is still in-flight).
    channels.onAttentionCreated({
      id: 'att_race',
      runId: run.id,
      kind: 'approval',
      details: { toolLabel: 'Shell', argumentSummary: 'ls' },
    });

    // 2. Desktop approves BEFORE sendApprovalCard finishes!
    attentionStatus = 'approved';
    channels.onAttentionSettled({ id: 'att_race', status: 'approved' });

    // 3. Now sendApprovalCard finishes.
    releaseApprovalSend();
    await new Promise((r) => setTimeout(r, 40));
    deepEqual(approvalUpdates, ['approved']);

    // 4. Owner sends "1" next — MUST pass straight to BOT instead of being swallowed by a zombie slot!
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'weixin',
      messageId: 'msg_after_race',
      chatId: 'owner_1',
      chatType: 'dm',
      senderId: 'owner_1',
      text: '1',
      mentionedBot: true,
    });
    deepEqual(submittedTexts, ['1']);
  } finally {
    await channels.close();
  }
});

test('WeixinQrRegistrationManager cancels in-flight beginQr and syncs live form updates via updateOptions', async () => {
  let aborted = false;
  let pollCalls = 0;
  let releaseBegin!: () => void;
  const beginGate = new Promise<void>((resolve) => {
    releaseBegin = resolve;
  });

  const cancelFetch: IlinkFetchLike = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/ilink/bot/get_bot_qrcode')) {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
        void beginGate.then(() =>
          resolve(jsonResponse({ qrcode: 'qr_late', qrcode_img_content: 'https://weixin.qq.com/x/late' })),
        );
      });
    }
    pollCalls += 1;
    return jsonResponse({ status: 'wait' });
  };

  const mgrCancel = new WeixinQrRegistrationManager({
    fetchImpl: cancelFetch,
    commitCredentials: async () => ({ id: 'unused' }),
    renderQrDataUrl: async () => 'data:image/png;base64,ok',
  });
  const pendingBegin = mgrCancel.begin({ name: 'WeChat' });
  await new Promise((r) => setTimeout(r, 20));
  deepEqual(mgrCancel.cancel(), { cancelled: true });
  releaseBegin();
  const cancelledView = await pendingBegin;
  equal(aborted, true);
  equal(cancelledView.status, 'cancelled');
  await new Promise((r) => setTimeout(r, 40));
  equal(pollCalls, 0, 'cancelled begin must never start a background poll loop');

  // Now verify live updateOptions applies updated name & defaultBotId before confirmation commits.
  let committed: { name: string; defaultBotId?: string; pushSchedules: boolean } | undefined;
  let readyToConfirm = false;
  const updateFetch: IlinkFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/ilink/bot/get_bot_qrcode')) {
      return jsonResponse({ qrcode: 'qr_upd', qrcode_img_content: 'https://weixin.qq.com/x/upd' });
    }
    if (parsed.pathname.endsWith('/ilink/bot/get_qrcode_status')) {
      if (!readyToConfirm) return jsonResponse({ status: 'wait' });
      return jsonResponse({
        status: 'confirmed',
        bot_token: 'tok_upd',
        ilink_bot_id: 'bot_upd',
        ilink_user_id: 'user_upd',
        baseurl: 'https://ilinkai.weixin.qq.com',
      });
    }
    return jsonResponse({ ret: 0 });
  };
  const mgrUpdate = new WeixinQrRegistrationManager({
    fetchImpl: updateFetch,
    commitCredentials: async (input) => {
      committed = { name: input.name, defaultBotId: input.defaultBotId, pushSchedules: input.pushSchedules };
      return { id: 'ch_upd' };
    },
    renderQrDataUrl: async () => 'data:image/png;base64,ok',
  });
  try {
    const started = await mgrUpdate.begin({ name: 'Initial', defaultBotId: 'bot_a', pushSchedules: true });
    deepEqual(
      mgrUpdate.updateOptions(started.runId, { name: 'Renamed', defaultBotId: 'bot_b', pushSchedules: false }),
      {
        updated: true,
      },
    );
    readyToConfirm = true;
    await waitFor(() => mgrUpdate.getStatus(started.runId)?.status === 'connected');
    deepEqual(committed, { name: 'Renamed', defaultBotId: 'bot_b', pushSchedules: false });
  } finally {
    mgrUpdate.close();
  }
});

test('/stop avoids duplicate confirmation and idle bare "stop" passes through to BOT', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const sentTexts: string[] = [];
  const submittedTexts: string[] = [];
  const resolvers = new Map<string, (run: Run) => void>();
  let driverCallbacks!: Parameters<ChannelDriver['start']>[2];

  const fakeDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      return { botIdentity: { id: 'wx_1', name: 'WeChat' } };
    },
    async stop() {},
    async sendText(_chatId, text) {
      sentTexts.push(text);
      return { messageId: `m_${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return {};
    },
  };

  let runSeq = 0;
  const runsStub: Runs = {
    get: () => undefined,
    events: () => [],
    start: () => {
      throw new Error('unused');
    },
    wait: (runId) =>
      new Promise<Run>((resolve) => {
        resolvers.set(runId, resolve);
      }),
    cancel: (runId) => {
      const cancelled: Run = {
        id: runId,
        request: {
          requestId: runId,
          executor: { kind: 'bot', id: 'bot_1' },
          trigger: 'bot_message',
          target: { sessionId: 's1' },
          input: {},
        },
        status: 'cancelled',
        lastSeq: 2,
        createdAt: Date.now(),
        text: '',
      };
      resolvers.get(runId)?.(cancelled);
      return cancelled;
    },
  };

  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: ({ text }) => {
        submittedTexts.push(text);
        const runId = `run_stop_${++runSeq}`;
        return { runId, sessionId: 's1', messageId: `msg_${runSeq}` };
      },
      respondAttention: () => ({}),
      getAttention: () => undefined,
    },
    () => fakeDriver,
  );

  try {
    const saved = (await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'WeChat',
      enabled: true,
      defaultBotId: 'bot_1',
      ownerUserId: 'owner_1',
      ownerDmChatId: 'owner_1',
      credentials: { botToken: 'tok_stop', ilinkBotId: 'wx_1' },
    })) as ChannelRecord;

    // 1. When idle, bare "stop" passes through to the BOT as normal chat.
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'weixin',
      messageId: 'm_idle_bare',
      chatId: 'owner_1',
      chatType: 'dm',
      senderId: 'owner_1',
      text: 'stop',
      mentionedBot: true,
    });
    deepEqual(submittedTexts, ['stop']);

    // 2. While run_stop_1 is active, sending "/stop" cancels it with a SINGLE reply (no duplicate "Stopped.").
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'weixin',
      messageId: 'm_active_stop',
      chatId: 'owner_1',
      chatType: 'dm',
      senderId: 'owner_1',
      text: '/stop',
      mentionedBot: true,
    });
    await new Promise((r) => setTimeout(r, 60));
    deepEqual(sentTexts, ['Stopped active task.']);

    // 3. When idle again, explicit "/stop" still replies "No active task to stop.".
    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'weixin',
      messageId: 'm_idle_slash',
      chatId: 'owner_1',
      chatType: 'dm',
      senderId: 'owner_1',
      text: '/stop',
      mentionedBot: true,
    });
    deepEqual(sentTexts, ['Stopped active task.', 'No active task to stop.']);
  } finally {
    await channels.close();
  }
});

test('WeChat error mapping, errcode=401 expiry, sendText -14 abort, HostError IPC boundary, and overlong fence chunking', async () => {
  // 1. Overlong code-fence header must never cause chunkWechatText to exceed limit.
  const longFenceInput = `${'```'}${'a'.repeat(500)}\n${'line of code\n'.repeat(80)}${'```'}`;
  const chunks = chunkWechatText(longFenceInput, 400);
  ok(chunks.length >= 2);
  for (const chunk of chunks) {
    ok(Array.from(chunk).length <= 400, `chunk exceeded 400 codepoints (${Array.from(chunk).length})`);
  }

  // 2. channels.save rejects non-official weixinBaseUrl with HostError (not raw WeixinIlinkError).
  const { store, secrets } = createMemoryStoreAndSecrets();
  const runsStub: Runs = {
    get: () => undefined,
    events: () => [],
    start: () => {
      throw new Error('unused');
    },
    wait: async () => {
      throw new Error('unused');
    },
    cancel: () => {
      throw new Error('unused');
    },
  };
  const channels = createChannels(store, runsStub, secrets, {
    submitBotMessage: () => {
      throw new Error('unused');
    },
    respondAttention: () => ({}),
    getAttention: () => undefined,
  });
  await rejects(
    async () =>
      await channels.handlers['channels.save']({
        platform: 'weixin',
        name: 'Bad URL',
        enabled: false,
        weixinBaseUrl: 'https://evil.example.com',
        credentials: { botToken: 'tok_bad' },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'WEIXIN_PROTOCOL_ERROR',
  );

  // 3. getupdates errcode=401 (with ret omitted) triggers WEIXIN_SESSION_EXPIRED immediately.
  const runtimeStore = new WeixinRuntimeStore(store);
  const statuses: Array<{ status: string; errorCode?: string }> = [];
  const driver401 = new WeixinChannelDriver('ch_401', {
    runtimeStore,
    fetchImpl: async (url) => {
      if (new URL(url).pathname.endsWith('/ilink/bot/getupdates')) {
        return jsonResponse({ errcode: 401 });
      }
      return jsonResponse({ ret: 0 });
    },
    pollTimeoutMs: 5_000,
    idlePollDelayMs: 20,
    chunkPaceMs: 0,
  });
  try {
    await driver401.start(
      { botToken: 'tok_401' },
      { bindingEpoch: 'ep_401' },
      {
        onStatus: (status, errorCode) => statuses.push({ status, errorCode }),
        onMessage: () => {},
        onAction: () => {},
      },
    );
    await waitFor(() => statuses.some((s) => s.status === 'error' && s.errorCode === 'WEIXIN_SESSION_EXPIRED'));
  } finally {
    await driver401.stop();
  }

  // 4. sendText receiving non-(-14) rejection reports WEIXIN_SEND_REJECTED (not WEIXIN_REPLY_WINDOW_EXPIRED),
  //    and sendText receiving -14 immediately aborts an in-flight long-poll socket.
  const deliveryErrors: Array<string | undefined> = [];
  let pollAbortedBySend = false;
  let sendRet = 500;
  const driverSend = new WeixinChannelDriver('ch_send_err', {
    runtimeStore,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/ilink/bot/getupdates')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            pollAbortedBySend = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (path.endsWith('/ilink/bot/sendmessage')) {
        return jsonResponse({ ret: sendRet });
      }
      return jsonResponse({ ret: 0 });
    },
    pollTimeoutMs: 5_000,
    idlePollDelayMs: 20,
    chunkPaceMs: 0,
    onDeliveryError: (code) => deliveryErrors.push(code),
  });
  try {
    runtimeStore.ensureEpoch('ch_send_err', 'ep_send');
    runtimeStore.rememberContextToken('ch_send_err', 'ep_send', 'u_1', 'ctx_1');
    await driverSend.start(
      { botToken: 'tok_send' },
      { bindingEpoch: 'ep_send' },
      {
        onStatus: () => {},
        onMessage: () => {},
        onAction: () => {},
      },
    );
    await new Promise((r) => setTimeout(r, 30));

    await rejects(
      () => driverSend.sendText('u_1', 'hello'),
      (err: unknown) => err instanceof HostError && err.code === 'WEIXIN_SEND_REJECTED',
    );
    equal(deliveryErrors.at(-1), 'WEIXIN_SEND_REJECTED');

    sendRet = -14;
    await rejects(
      () => driverSend.sendText('u_1', 'hello again'),
      (err: unknown) => err instanceof HostError && err.code === 'WEIXIN_SESSION_EXPIRED',
    );
    await waitFor(() => pollAbortedBySend);
    equal(pollAbortedBySend, true);
  } finally {
    await driverSend.stop();
  }
});

test('Phase 2: WeChat AES-128-ECB media crypto, key parsing, MIME sniffing, size/MD5/SSRF fail-closed checks', async () => {
  const key = randomBytes(16);
  const keyHex = key.toString('hex');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const encrypted = encryptWeixinAes128Ecb(pngBytes, key);
  equal(encrypted.byteLength, aes128EcbPaddedSize(pngBytes.byteLength));
  deepEqual(decryptWeixinAes128Ecb(encrypted, key), pngBytes);

  // Supports raw hex, raw 16-byte Base64, and Base64-of-32-char-ASCII-hex encodings.
  deepEqual(parseWeixinAesKey({ aesKeyHex: keyHex }), key);
  deepEqual(parseWeixinAesKey({ aesKeyBase64: key.toString('base64') }), key);
  deepEqual(parseWeixinAesKey({ aesKeyBase64: Buffer.from(keyHex, 'ascii').toString('base64') }), key);
  throws(() => parseWeixinAesKey({ aesKeyBase64: Buffer.from('short').toString('base64') }));

  // Magic-byte sniffing & path traversal sanitization.
  equal(sniffWeixinMediaType(pngBytes).mimeType, 'image/png');
  equal(sniffWeixinMediaType(Buffer.from('%PDF-1.7 test')).mimeType, 'application/pdf');
  equal(
    sniffWeixinMediaType(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]), 'report.xlsx').mimeType,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  equal(sanitizeWeixinFileName('../../etc/passwd', '.txt'), 'passwd.txt');

  // Non-Tencent CDN URL & HTTP 302 redirects are hard-blocked.
  await rejects(() =>
    downloadWeixinMedia(
      { kind: 'image', downloadUrl: 'https://evil.example.com/c2c/download', aesKeyHex: keyHex },
      async () => new Response(new Uint8Array(encrypted)),
    ),
  );
  await rejects(() =>
    downloadWeixinMedia(
      { kind: 'image', encryptedQuery: 'q1', aesKeyHex: keyHex },
      async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }),
    ),
  );

  // MD5 mismatch and oversized (> 5 MiB) downloads fail closed.
  const md5Bad = '00000000000000000000000000000000';
  await rejects(() =>
    downloadWeixinMedia(
      { kind: 'file', encryptedQuery: 'q2', aesKeyHex: keyHex, fileName: 'doc.pdf', md5Hex: md5Bad },
      async () => new Response(new Uint8Array(encrypted), { status: 200 }),
    ),
  );
  await rejects(() =>
    downloadWeixinMedia(
      { kind: 'file', encryptedQuery: 'q3', aesKeyHex: keyHex, fileName: 'huge.bin' },
      async () =>
        new Response(new Uint8Array(10), {
          status: 200,
          headers: { 'content-length': String(WEIXIN_MEDIA_MAX_BYTES + 1024) },
        }),
    ),
  );
  throws(() => prepareWeixinUpload(new Uint8Array(WEIXIN_MEDIA_MAX_BYTES + 1)));

  // Upload rejects non-Tencent URL and redirects cleanly.
  const prepared = prepareWeixinUpload(pngBytes);
  await rejects(() =>
    uploadWeixinCiphertext(
      { uploadFullUrl: 'https://evil.example.com/upload', fileKey: prepared.fileKey, ciphertext: prepared.ciphertext },
      async () => new Response('', { status: 200, headers: { 'x-encrypted-param': 'ok' } }),
    ),
  );
  await rejects(() =>
    uploadWeixinCiphertext(
      { uploadParam: 'up_1', fileKey: prepared.fileKey, ciphertext: prepared.ciphertext },
      async () => new Response('', { status: 302 }),
    ),
  );
});

test('Phase 2: Bidirectional WeChat image/file transfer with real BOT attachment binding, 24h TTL sweep, and physical purge on delete', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  const tempRoot = mkdtempSync(join(tmpdir(), 'tidehand-wx-p2-'));
  const mediaCacheRoot = join(tempRoot, 'channel-media');
  const attachmentRoot = join(tempRoot, 'attachments');

  const inboundKey = randomBytes(16);
  const inboundKeyHex = inboundKey.toString('hex');
  const inboundPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
    0x02, 0x00, 0x00, 0x00, 0x02,
  ]);
  const inboundPdf = Buffer.from('%PDF-1.7\nQuarterly report body\n%%EOF', 'utf8');
  const inboundPdfMd5 = createHash('md5').update(inboundPdf).digest('hex');
  const inboundPngEnc = encryptWeixinAes128Ecb(inboundPng, inboundKey);
  const inboundPdfEnc = encryptWeixinAes128Ecb(inboundPdf, inboundKey);

  const outboundChart = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x10, 0x20, 0x30, 0x40,
  ]);
  const outboundSheet = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x64, 0x61, 0x74, 0x61]);

  let cdnDownloadCalls = 0;
  const uploadedPayloads = new Map<string, { ciphertext: Buffer; uploadReq: Record<string, unknown> }>();
  const sentMessages: Array<Record<string, unknown>> = [];
  const pendingInbound: Array<Record<string, unknown>> = [];
  let lastUploadReq: Record<string, unknown> = {};

  const fetchImpl: IlinkFetchLike = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());
    if (parsed.pathname === '/c2c/download') {
      cdnDownloadCalls += 1;
      const q = parsed.searchParams.get('encrypted_query_param');
      if (q === 'enc_png_1') return new Response(new Uint8Array(inboundPngEnc), { status: 200 });
      if (q === 'enc_pdf_1') return new Response(new Uint8Array(inboundPdfEnc), { status: 200 });
      return new Response('missing', { status: 404 });
    }
    if (parsed.pathname === '/c2c/upload') {
      const fileKey = parsed.searchParams.get('filekey') ?? 'fk';
      const rawBody = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
      const handle = `dl_param_${fileKey}`;
      uploadedPayloads.set(handle, { ciphertext: rawBody, uploadReq: lastUploadReq });
      return new Response('', { status: 200, headers: { 'x-encrypted-param': handle } });
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (parsed.pathname.endsWith('/ilink/bot/getupdates')) {
      const batch = pendingInbound.splice(0, pendingInbound.length);
      return jsonResponse({ ret: 0, msgs: batch, get_updates_buf: `cur_${batch.length}` });
    }
    if (parsed.pathname.endsWith('/ilink/bot/getuploadurl')) {
      lastUploadReq = body;
      return jsonResponse({ ret: 0, upload_param: `up_${String(body.filekey ?? '')}` });
    }
    if (parsed.pathname.endsWith('/ilink/bot/sendmessage')) {
      sentMessages.push((body.msg ?? {}) as Record<string, unknown>);
      return jsonResponse({ ret: 0 });
    }
    return jsonResponse({ ret: 0 });
  };

  const attachments = createAttachments(store, attachmentRoot);
  const runMap = new Map<string, Run>();
  const runResolvers = new Map<string, (run: Run) => void>();
  let runSeq = 0;

  const mockRuns: Runs = {
    get: (runId) => runMap.get(runId),
    events: () => [],
    start: (request) => {
      const run: Run = {
        id: `run_p2_${++runSeq}`,
        request,
        status: 'running',
        lastSeq: 1,
        createdAt: Date.now(),
        text: '',
      };
      runMap.set(run.id, run);
      return run;
    },
    wait: (runId) =>
      new Promise<Run>((resolve) => {
        runResolvers.set(runId, resolve);
      }),
    cancel: (runId) => runMap.get(runId)!,
  };

  const bots = createBots(
    store,
    mockRuns,
    () => ({ epoch: 0, items: [] }),
    () => {},
    attachments,
  );
  const createdBot = bots.handlers['bots.save']({
    name: 'Analyst BOT',
    instructions: 'Inspect attachments and return charts.',
  }) as { id: string };

  const channels = createChannels(
    store,
    mockRuns,
    secrets,
    {
      submitBotMessage: (params) => bots.submitChannelMessage(params),
      respondAttention: () => ({}),
      getAttention: () => undefined,
      stageAttachmentBuffer: ({ botId, name, bytes, mimeType }) =>
        attachments.stageBytes({ kind: 'bot', id: botId }, name, bytes, mimeType),
      listRunAttachments: (runId) =>
        store
          .list<import('../../shared/host').AttachmentMeta>('attachments')
          .filter((att) => att.runId === runId && att.origin !== 'upload')
          .map((att) => ({
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            kind: att.kind === 'image' ? ('image' as const) : ('file' as const),
            bytes: att.bytes,
          })),
      readAttachmentBytes: (attachmentId, botId) => {
        const meta = store.get<import('../../shared/host').AttachmentMeta>('attachments', attachmentId)!;
        equal(meta.botId, botId);
        return { name: meta.name, mimeType: meta.mimeType, bytes: attachments.readBlob(meta) };
      },
    },
    undefined,
    {
      mediaCacheRoot,
      weixinFetchImpl: fetchImpl,
      weixinPollTimeoutMs: 5_000,
      weixinIdlePollDelayMs: 20,
      weixinChunkPaceMs: 0,
    },
  );

  try {
    const saved = (await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'Personal WeChat',
      enabled: true,
      defaultBotId: createdBot.id,
      ownerUserId: 'owner_wx@im.wechat',
      ownerDmChatId: 'owner_wx@im.wechat',
      bindingEpoch: 'epoch_p2',
      credentials: { botToken: 'tok_p2_secret', ilinkBotId: 'bot_wx_p2' },
    })) as ChannelRecord;

    // 1. Unauthorized stranger sending an image MUST NOT download from CDN or touch disk cache.
    pendingInbound.push({
      message_id: 'stranger_img_1',
      from_user_id: 'stranger@im.wechat',
      message_type: MessageType.USER,
      context_token: 'stranger_ctx',
      item_list: [
        {
          type: MessageItemType.IMAGE,
          image_item: { media: { encrypt_query_param: 'enc_png_1' }, aeskey: inboundKeyHex },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 80));
    equal(cdnDownloadCalls, 0, 'stranger media must never trigger CDN download');

    // 2. Authorized owner sends an encrypted PNG + encrypted PDF file.
    pendingInbound.push({
      message_id: 'owner_media_1',
      from_user_id: 'owner_wx@im.wechat',
      message_type: MessageType.USER,
      context_token: 'owner_ctx_1',
      item_list: [
        { type: MessageItemType.TEXT, text_item: { text: 'Please analyze these two files' } },
        {
          type: MessageItemType.IMAGE,
          image_item: { media: { encrypt_query_param: 'enc_png_1' }, aeskey: inboundKeyHex },
        },
        {
          type: MessageItemType.FILE,
          file_item: {
            media: {
              encrypt_query_param: 'enc_pdf_1',
              aes_key: Buffer.from(inboundKeyHex, 'ascii').toString('base64'),
            },
            file_name: 'q4-report.pdf',
            len: String(inboundPdf.byteLength),
            md5: inboundPdfMd5,
          },
        },
      ],
    });
    await waitFor(() => runMap.size === 1);
    equal(cdnDownloadCalls, 2);

    // Verify real BOT run received both bound attachments and readable decrypted bytes!
    const run1 = [...runMap.values()][0]!;
    equal(run1.request.inputRefs?.length, 2);
    const stagedMetas = run1.request.inputRefs!.map(
      (attId) => store.get<import('../../shared/host').AttachmentMeta>('attachments', attId)!,
    );
    equal(stagedMetas[0]!.kind, 'image');
    equal(stagedMetas[0]!.mimeType, 'image/png');
    deepEqual(attachments.readBlob(stagedMetas[0]!), inboundPng);
    equal(stagedMetas[1]!.name, 'q4-report.pdf');
    equal(stagedMetas[1]!.mimeType, 'application/pdf');
    deepEqual(attachments.readBlob(stagedMetas[1]!), inboundPdf);

    // Verify media cache directory exists under <mediaCacheRoot>/<channelId> and sweep respects 24h TTL.
    // Redundant inbound temp files were deleted immediately after staging into attachments/.
    const cacheDir = join(mediaCacheRoot, saved.id);
    ok(existsSync(cacheDir));
    const cacheHelper = new WeixinMediaCache(mediaCacheRoot);
    const oldFile = cacheHelper.writeTempFile(saved.id, 'stale.txt', Buffer.from('stale'))!;
    const oldDate = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(oldFile, oldDate, oldDate);
    const swept = channels.sweepMediaCache();
    equal(swept, 1);
    equal(existsSync(oldFile), false);

    // 3. BOT settles with an image deliverable + Excel file deliverable -> encrypted upload to CDN & native WeChat send!
    attachments.stageBytes({ kind: 'bot', id: createdBot.id }, 'summary-chart.png', outboundChart, 'image/png', {
      runId: run1.id,
      origin: 'deliverable',
    });
    attachments.stageBytes(
      { kind: 'bot', id: createdBot.id },
      'results.xlsx',
      outboundSheet,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      { runId: run1.id, origin: 'deliverable' },
    );
    const settledRun1: Run = { ...run1, status: 'succeeded', text: 'Here are the chart and workbook.' };
    runMap.set(run1.id, settledRun1);
    runResolvers.get(run1.id)?.(settledRun1);

    await waitFor(() => sentMessages.length >= 3);
    const sentItems = sentMessages.flatMap((m) => (Array.isArray(m.item_list) ? (m.item_list as Data[]) : []));
    const textItem = sentItems.find((i) => i.type === MessageItemType.TEXT);
    const imgItem = sentItems.find((i) => i.type === MessageItemType.IMAGE);
    const fileItem = sentItems.find((i) => i.type === MessageItemType.FILE);
    ok(textItem && String((textItem.text_item as Data).text).includes('Here are the chart and workbook.'));
    ok(imgItem, 'outbound image item must be sent natively');
    ok(fileItem, 'outbound file item must be sent natively');

    // Decrypt the uploaded ciphertexts using the exact aes_key sent in sendmessage and confirm byte-for-byte parity!
    const imgMedia = (imgItem.image_item as Data).media as Data;
    const imgUploaded = uploadedPayloads.get(String(imgMedia.encrypt_query_param))!;
    equal(imgUploaded.uploadReq.media_type, 1);
    deepEqual(
      decryptWeixinAes128Ecb(imgUploaded.ciphertext, parseWeixinAesKey({ aesKeyBase64: String(imgMedia.aes_key) })),
      outboundChart,
    );

    const fileMedia = (fileItem.file_item as Data).media as Data;
    const fileUploaded = uploadedPayloads.get(String(fileMedia.encrypt_query_param))!;
    equal(fileUploaded.uploadReq.media_type, 3);
    equal((fileItem.file_item as Data).file_name, 'results.xlsx');
    equal((fileItem.file_item as Data).len, String(outboundSheet.byteLength));
    deepEqual(
      decryptWeixinAes128Ecb(fileUploaded.ciphertext, parseWeixinAesKey({ aesKeyBase64: String(fileMedia.aes_key) })),
      outboundSheet,
    );

    // 4. Deleting the channel physically deletes 100% of cached media files on disk.
    const latestRow = store.get<ChannelRecord>('channels', saved.id)!;
    await channels.handlers['channels.delete']({ id: latestRow.id, expectedVersion: latestRow.version });
    equal(existsSync(cacheDir), false, 'deleting WeChat channel must physically purge channel-media/<channelId>');
  } finally {
    await channels.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Phase 2: Remote channels.list is read-only under capabilities-manage-v1 and strips sensitive fields', () => {
  deepEqual(REMOTE_CAPABILITY_ACTIONS['channels.list'], { capability: 'capabilities-manage-v1', kind: 'read' });
  equal(COALESCABLE_READ_ACTIONS.has('channels.list'), true);
  equal((REMOTE_DENIED_DESKTOP_ACTIONS as readonly string[]).includes('channels.save'), true);
  equal((REMOTE_DENIED_DESKTOP_ACTIONS as readonly string[]).includes('channels.delete'), true);

  const projected = projectRemoteResult('channels.list', [
    {
      id: 'ch_wx_1',
      name: 'Personal WeChat',
      platform: 'weixin',
      enabled: true,
      status: 'error',
      errorCode: 'WEIXIN_SESSION_EXPIRED',
      lastDeliveryError: 'WEIXIN_REPLY_WINDOW_EXPIRED',
      ownerUserId: 'wx_private_uid@im.wechat',
      ownerDmChatId: 'wx_private_uid@im.wechat',
      allowedUsers: ['u2'],
      groupBotOverrides: { g1: 'b1' },
      weixinBaseUrl: 'https://sh.ilinkai.weixin.qq.com',
      bindingEpoch: 'epoch_secret',
      secretRef: 'channel-secret:123',
      secretNames: ['botToken'],
      defaultBotId: 'bot_1',
      updatedAt: 1700000000000,
    },
  ]) as Array<Record<string, unknown>>;

  equal(projected.length, 1);
  deepEqual(projected[0], {
    id: 'ch_wx_1',
    name: 'Personal WeChat',
    platform: 'weixin',
    enabled: true,
    status: 'error',
    errorCode: 'WEIXIN_SESSION_EXPIRED',
    lastDeliveryError: 'WEIXIN_REPLY_WINDOW_EXPIRED',
    ownerBound: true,
    hasOwnerDm: true,
    defaultBotId: 'bot_1',
    updatedAt: 1700000000000,
  });
  equal('ownerUserId' in projected[0]!, false);
  equal('secretRef' in projected[0]!, false);
  equal('weixinBaseUrl' in projected[0]!, false);
  equal('bindingEpoch' in projected[0]!, false);

  // Real M18 ACL enforcer: Owner allowed, Member denied with ACL_FORBIDDEN.
  const { store } = createMemoryStoreAndSecrets();
  const aclStore = createRemoteAclStore(store);
  const enforcer = createRemoteAclEnforcer({ store, aclStore });
  const ownerPolicy = aclStore.ensureOwnerPrincipal();
  const memberPolicy = aclStore.savePrincipal({
    displayName: 'Family Member',
    preset: 'family',
  });
  deepEqual(enforcer.authorizeRpc(ownerPolicy, 'channels.list', {}), { allowed: true });
  deepEqual(enforcer.authorizeRpc(memberPolicy, 'channels.list', {}), { allowed: false, code: 'ACL_FORBIDDEN' });
});

test('Phase 2 CR hardening: hung CDN download/upload time out cleanly without deadlocking pollLoop or sendChains', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const keyHex = randomBytes(16).toString('hex');

  // 1. Metadata > 5 MiB fails fast with zero network requests; empty plaintext throws WEIXIN_BAD_RESPONSE.
  let fetchCalls = 0;
  await rejects(
    () =>
      downloadWeixinMedia(
        { kind: 'file', encryptedQuery: 'huge', aesKeyHex: keyHex, byteLength: WEIXIN_MEDIA_MAX_BYTES + 1 },
        async () => {
          fetchCalls += 1;
          return new Response('');
        },
      ),
    (err: unknown) =>
      err instanceof Error && 'code' in err && (err as { code: string }).code === 'WEIXIN_MEDIA_TOO_LARGE',
  );
  equal(fetchCalls, 0, 'oversized metadata must reject before issuing CDN fetch');

  const emptyEnc = encryptWeixinAes128Ecb(Buffer.alloc(0), Buffer.from(keyHex, 'hex'));
  await rejects(
    () =>
      downloadWeixinMedia(
        { kind: 'file', encryptedQuery: 'empty', aesKeyHex: keyHex },
        async () => new Response(new Uint8Array(emptyEnc), { status: 200 }),
      ),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'WEIXIN_BAD_RESPONSE',
  );

  // 2. PoC A1: Hung CDN download times out cleanly so subsequent text messages still flow through pollLoop!
  const pendingInbound: Array<Record<string, unknown>> = [];
  const submittedTexts: string[] = [];
  const sentTexts: string[] = [];
  let downloadAborted = false;

  const fetchHangDownload: IlinkFetchLike = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());
    if (parsed.pathname === '/c2c/download') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          downloadAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (parsed.pathname.endsWith('/ilink/bot/getupdates')) {
      const batch = pendingInbound.splice(0, pendingInbound.length);
      return jsonResponse({ ret: 0, msgs: batch, get_updates_buf: `cur_${batch.length}` });
    }
    if (parsed.pathname.endsWith('/ilink/bot/sendmessage')) {
      const msg = (body.msg ?? {}) as { item_list?: Array<{ text_item?: { text?: string } }> };
      sentTexts.push(msg.item_list?.[0]?.text_item?.text ?? '');
      return jsonResponse({ ret: 0 });
    }
    return jsonResponse({ ret: 0 });
  };

  const runsStub: Runs = {
    get: () => undefined,
    events: () => [],
    start: () => {
      throw new Error('unused');
    },
    wait: async () => ({
      id: 'r_after_hang',
      request: {
        requestId: 'req',
        executor: { kind: 'bot', id: 'bot_1' },
        trigger: 'bot_message',
        target: { sessionId: 's1' },
        input: {},
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: Date.now(),
      text: 'Still alive!',
    }),
    cancel: () => {
      throw new Error('unused');
    },
  };

  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: ({ text }) => {
        submittedTexts.push(text);
        return { runId: 'r_after_hang', sessionId: 's1', messageId: 'm_1' };
      },
      respondAttention: () => ({}),
      getAttention: () => undefined,
      stageAttachmentBuffer: ({ name }) => ({ id: 'att_unused', name, mimeType: 'image/png', kind: 'image', bytes: 1 }),
    },
    undefined,
    {
      weixinFetchImpl: fetchHangDownload,
      weixinPollTimeoutMs: 5_000,
      weixinMediaTimeoutMs: 80,
      weixinIdlePollDelayMs: 20,
      weixinChunkPaceMs: 0,
    },
  );

  try {
    await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'Timeout Guard',
      enabled: true,
      defaultBotId: 'bot_1',
      ownerUserId: 'owner@im.wechat',
      ownerDmChatId: 'owner@im.wechat',
      bindingEpoch: 'ep_timeout',
      credentials: { botToken: 'tok_timeout', ilinkBotId: 'bot_timeout' },
    });

    pendingInbound.push({
      message_id: 'hang_img',
      from_user_id: 'owner@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_1',
      item_list: [
        { type: MessageItemType.IMAGE, image_item: { media: { encrypt_query_param: 'stuck' }, aeskey: keyHex } },
      ],
    });
    await waitFor(() => downloadAborted && sentTexts.some((t) => t.includes('Could not receive')));

    // pollLoop MUST still be alive and process the next text message!
    pendingInbound.push({
      message_id: 'text_after_hang',
      from_user_id: 'owner@im.wechat',
      message_type: MessageType.USER,
      context_token: 'ctx_2',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: 'ping after timeout' } }],
    });
    await waitFor(() => submittedTexts.includes('ping after timeout'));
    await waitFor(() => sentTexts.includes('Still alive!'));
  } finally {
    await channels.close();
  }

  // 3. PoC A2: Hung CDN upload times out cleanly and does NOT deadlock subsequent sendText in sendChains!
  const runtimeStore = new WeixinRuntimeStore(store);
  runtimeStore.ensureEpoch('ch_up_hang', 'ep_up');
  runtimeStore.rememberContextToken('ch_up_hang', 'ep_up', 'u_1', 'ctx_up');
  let textDeliveredAfterHungUpload = false;
  const driverUp = new WeixinChannelDriver('ch_up_hang', {
    runtimeStore,
    mediaTransferTimeoutMs: 80,
    chunkPaceMs: 0,
    idlePollDelayMs: 20,
    fetchImpl: async (input, init) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/c2c/upload') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (parsed.pathname.endsWith('/ilink/bot/getuploadurl')) {
        return jsonResponse({ ret: 0, upload_param: 'up_hang' });
      }
      if (parsed.pathname.endsWith('/ilink/bot/sendmessage')) {
        textDeliveredAfterHungUpload = true;
        return jsonResponse({ ret: 0 });
      }
      return jsonResponse({ ret: 0, msgs: [] });
    },
  });
  try {
    await driverUp.start(
      { botToken: 'tok_up' },
      { bindingEpoch: 'ep_up' },
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    await rejects(
      () => driverUp.sendMedia('u_1', { bytes: Buffer.from('hello'), fileName: 'note.txt', kind: 'file' }),
      (err: unknown) => err instanceof HostError && err.code === 'WEIXIN_TIMEOUT',
    );
    // Subsequent text on the same chatId must succeed immediately without deadlock!
    await driverUp.sendText('u_1', 'follow-up text');
    equal(textDeliveredAfterHungUpload, true);
  } finally {
    await driverUp.stop();
  }
});

test('Phase 2 CR hardening: sensitive outbound filenames (.env, server.key) and >5MB attachments are blocked before disk read or upload', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot_1', name: 'Helper' });
  const sentTexts: string[] = [];
  const sentMediaNames: string[] = [];
  let readCalls = 0;
  let driverCallbacks!: Parameters<ChannelDriver['start']>[2];

  const fakeDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      driverCallbacks = callbacks;
      return { botIdentity: { id: 'wx_sec', name: 'WeChat' } };
    },
    async stop() {},
    async sendText(_chatId, text) {
      sentTexts.push(text);
      return { messageId: `txt_${sentTexts.length}` };
    },
    async sendMedia(_chatId, media) {
      sentMediaNames.push(media.fileName);
      return { messageId: `med_${sentMediaNames.length}` };
    },
    async sendApprovalCard() {
      return {};
    },
  };

  let runResolver!: (run: Run) => void;
  const runObj: Run = {
    id: 'run_sec_1',
    request: {
      requestId: 'req_sec',
      executor: { kind: 'bot', id: 'bot_1' },
      trigger: 'bot_message',
      target: { sessionId: 's_sec' },
      input: { text: 'export' },
    },
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
  };
  const runsStub: Runs = {
    get: () => runObj,
    events: () => [],
    start: () => runObj,
    wait: () =>
      new Promise<Run>((resolve) => {
        runResolver = resolve;
      }),
    cancel: () => runObj,
  };

  const channels = createChannels(
    store,
    runsStub,
    secrets,
    {
      submitBotMessage: () => ({ runId: runObj.id, sessionId: 's_sec', messageId: 'm_sec' }),
      respondAttention: () => ({}),
      getAttention: () => undefined,
      listRunAttachments: () => [
        { id: 'att_env', name: '.env', mimeType: 'text/plain', kind: 'file', bytes: 32 },
        { id: 'att_key', name: 'server.key', mimeType: 'text/plain', kind: 'file', bytes: 64 },
        {
          id: 'att_big',
          name: 'archive.zip',
          mimeType: 'application/zip',
          kind: 'file',
          bytes: WEIXIN_MEDIA_MAX_BYTES + 10,
        },
        { id: 'att_ok', name: 'summary.txt', mimeType: 'text/plain', kind: 'file', bytes: 12 },
      ],
      readAttachmentBytes: (attId) => {
        readCalls += 1;
        return { name: `${attId}.txt`, mimeType: 'text/plain', bytes: Buffer.from('safe summary') };
      },
    },
    () => fakeDriver,
  );

  try {
    const saved = (await channels.handlers['channels.save']({
      platform: 'weixin',
      name: 'WeChat Sec',
      enabled: true,
      defaultBotId: 'bot_1',
      ownerUserId: 'owner_1',
      ownerDmChatId: 'owner_1',
      credentials: { botToken: 'tok_sec', ilinkBotId: 'wx_sec' },
    })) as ChannelRecord;

    await driverCallbacks.onMessage({
      channelId: saved.id,
      platform: 'weixin',
      messageId: 'msg_sec_1',
      chatId: 'owner_1',
      chatType: 'dm',
      senderId: 'owner_1',
      text: 'send files',
      mentionedBot: true,
    });

    runResolver({ ...runObj, status: 'succeeded', text: 'Done generating.' });
    await waitFor(
      () => sentTexts.some((t) => t.includes('[Security Notice]')) && sentTexts.some((t) => t.includes('5 MB')),
    );

    // Only the single safe <=5MB file should ever be read from disk or uploaded!
    equal(readCalls, 1, 'sensitive and oversized attachments must be blocked BEFORE readAttachmentBytes');
    deepEqual(sentMediaNames, ['att_ok.txt']);
    ok(sentTexts.some((t) => t.includes('".env"') && t.includes('"server.key"')));
    ok(sentTexts.some((t) => t.includes('"archive.zip"')));

    // Second layer of defense: calling WeixinChannelDriver.sendMedia directly with `.env` also throws SENSITIVE_PATH_BLOCKED.
    const runtimeStore = new WeixinRuntimeStore(store);
    runtimeStore.ensureEpoch('ch_drv_sec', 'ep_sec');
    runtimeStore.rememberContextToken('ch_drv_sec', 'ep_sec', 'u_1', 'ctx_sec');
    const directDriver = new WeixinChannelDriver('ch_drv_sec', {
      runtimeStore,
      fetchImpl: async () => jsonResponse({ ret: 0, msgs: [] }),
      idlePollDelayMs: 50,
    });
    try {
      await directDriver.start(
        { botToken: 'tok_drv_sec' },
        { bindingEpoch: 'ep_sec' },
        { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
      );
      await rejects(
        () => directDriver.sendMedia('u_1', { bytes: Buffer.from('SECRET=1'), fileName: '.env', kind: 'file' }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
    } finally {
      await directDriver.stop();
    }
  } finally {
    await channels.close();
  }
});
