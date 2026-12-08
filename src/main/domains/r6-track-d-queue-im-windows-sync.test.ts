import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { Data, Item, Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { pickEvictableTabWithDraftProbe, UNSENT_DRAFT_PROBE_TIMEOUT_MS } from '../browser/electron-views';
import { createChannels } from '../channels';
import { FeishuChannelDriver, FEISHU_MEDIA_MAX_BYTES } from '../channels/feishu';
import { NumericInteractionRouter } from '../channels/numeric-interactions';
import { TelegramChannelDriver } from '../channels/telegram';
import type { ChannelDriver, ChannelDriverCallbacks, InboundChannelMessage } from '../channels/types';
import { createRemoteAclStore } from '../remote/acl';
import {
  DIRECT_TRANSFER_CONCURRENCY,
  downloadArtifactFromRemoteHost,
  RELAY_TRANSFER_CONCURRENCY,
  resolveTransferConcurrency,
  uploadBufferToRemoteHost,
} from '../remote-client/transfers';
import { createRuntime, STALE_RESTORE_QUEUE_MS } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { safeRealpath, safeRealpathSync } from './safe-realpath';
import { within } from './skills';

function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

function createBotHarness(options: { execute: Models['execute']; now?: () => number }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-track-d-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store, options.now);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
  });

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('R6-14: recover() pauses stale (>1h) and post-interruption user queued runs while pumping fresh unaffected queues, and resumePausedQueue resumes manually', async () => {
  const baseNow = 1_750_000_000_000;
  let clock = baseNow;
  const executedRunIds: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-14-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store, () => clock);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  runtime.configure(domains, {
    handlers: {},
    execute: async (execution) => {
      executedRunIds.push(execution.run.id);
      return { text: `done:${execution.run.id}` };
    },
  });

  try {
    const bot = (await domains.handlers['bots.save']!({ name: 'Queue Bot', role: 'Helper' })) as { id: string };
    const sessStale = (await domains.handlers['conversations.create']!({ botId: bot.id, title: 'Stale' })) as {
      id: string;
    };
    const sessInterrupted = (await domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Interrupted',
    })) as { id: string };
    const sessFresh = (await domains.handlers['conversations.create']!({ botId: bot.id, title: 'Fresh' })) as {
      id: string;
    };

    const makeBotRun = (overrides: Partial<Run> & { id: string; sessionId: string; text: string }): Run => ({
      id: overrides.id,
      request: {
        requestId: `req:${overrides.id}`,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: overrides.sessionId },
        input: { text: overrides.text },
      },
      status: overrides.status ?? 'queued',
      lastSeq: 1,
      createdAt: overrides.createdAt ?? baseNow,
      text: '',
      ...(overrides.editLockedAt !== undefined ? { editLockedAt: overrides.editLockedAt } : {}),
    });

    // 1. Stale queued run (> 1 hour old)
    store.put(
      STORE_TABLES.runs,
      makeBotRun({
        id: 'run-stale',
        sessionId: sessStale.id,
        text: 'stale queued prompt',
        createdAt: baseNow - STALE_RESTORE_QUEUE_MS - 5_000,
      }),
    );

    // 2. Running run + fresh queued run in the same session
    store.put(
      STORE_TABLES.runs,
      makeBotRun({
        id: 'run-running',
        sessionId: sessInterrupted.id,
        text: 'in-flight prompt',
        status: 'running',
        createdAt: baseNow - 60_000,
      }),
    );
    store.put(
      STORE_TABLES.runs,
      makeBotRun({
        id: 'run-after-interrupt',
        sessionId: sessInterrupted.id,
        text: 'queued behind interrupted run',
        createdAt: baseNow - 10_000,
      }),
    );

    // 3. Fresh queued run in a clean session with no interrupted predecessor
    store.put(
      STORE_TABLES.runs,
      makeBotRun({
        id: 'run-fresh',
        sessionId: sessFresh.id,
        text: 'fresh queued prompt',
        createdAt: baseNow - 30_000,
      }),
    );

    runtime.recover();
    runtime.resume();

    // Fresh unaffected run should auto-dispatch immediately.
    const settledFresh = await runtime.runs.wait('run-fresh');
    assert.equal(settledFresh.status, 'succeeded');

    // Allow microtasks to settle; paused runs MUST NOT have executed.
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(executedRunIds, ['run-fresh']);

    const staleAfterRecover = runtime.runs.get('run-stale')!;
    assert.equal(staleAfterRecover.status, 'queued');
    assert.equal(staleAfterRecover.restorePaused, true);
    assert.equal(staleAfterRecover.restorePauseReason, 'stale');

    const interruptedRun = runtime.runs.get('run-running')!;
    assert.equal(interruptedRun.status, 'interrupted');

    const behindInterrupt = runtime.runs.get('run-after-interrupt')!;
    assert.equal(behindInterrupt.status, 'queued');
    assert.equal(behindInterrupt.restorePaused, true);
    assert.equal(behindInterrupt.restorePauseReason, 'interrupted_predecessor');

    // Explicit resume via RPC handler unpauses and dispatches the queued turn.
    const resumed = (await runtime.handlers['runs.resumePausedQueue']!({ runId: 'run-stale' })) as Run;
    assert.equal(resumed.restorePaused, undefined);
    const settledResumed = await runtime.runs.wait('run-stale');
    assert.equal(settledResumed.status, 'succeeded');
    assert.ok(executedRunIds.includes('run-stale'));

    // Cancelling a restore-paused run works cleanly.
    const cancelled = runtime.runs.cancel('run-after-interrupt');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(executedRunIds.includes('run-after-interrupt'), false);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R6-16 & R6-25: Feishu driver parses inbound image/file/audio/media, downloads bounded media, sends threaded media, and reconnects cleanly', async () => {
  const imageUploads: Data[] = [];
  const fileUploads: Data[] = [];
  const replyCalls: Data[] = [];
  const createCalls: Data[] = [];
  const wsStarts: number[] = [];
  const wsCloses: number[] = [];
  const statuses: string[] = [];
  const received: InboundChannelMessage[] = [];

  const fakeClient = {
    request: async () => ({ code: 0, bot: { open_id: 'ou_bot_1', app_name: 'TideBot' } }),
    im: {
      v1: {
        messageResource: {
          get: async (payload: { path: { message_id: string; file_key: string }; params: { type: string } }) => {
            if (payload.path.file_key === 'img_big') {
              return {
                headers: { 'content-length': String(FEISHU_MEDIA_MAX_BYTES + 1024), 'content-type': 'image/png' },
                getReadableStream: () => Readable.from([Buffer.alloc(16)]),
              };
            }
            return {
              headers: { 'content-type': payload.params.type === 'image' ? 'image/png' : 'application/pdf' },
              getReadableStream: () => Readable.from([Buffer.from('hello-feishu-media')]),
            };
          },
        },
        image: {
          create: async (payload: Data) => {
            imageUploads.push(payload);
            return { image_key: 'img_uploaded_1' };
          },
        },
        file: {
          create: async (payload: Data) => {
            fileUploads.push(payload);
            return { file_key: 'file_uploaded_1' };
          },
        },
        message: {
          reply: async (payload: Data) => {
            replyCalls.push(payload);
            return { data: { message_id: 'om_reply_1' } };
          },
          create: async (payload: Data) => {
            createCalls.push(payload);
            return { data: { message_id: 'om_create_1' } };
          },
          patch: async () => ({}),
        },
      },
    },
  };

  const driver = new FeishuChannelDriver('ch_feishu_1', {
    clientFactory: () => fakeClient as never,
    wsClientFactory: () =>
      ({
        start: async () => {
          wsStarts.push(Date.now());
        },
        close: () => {
          wsCloses.push(Date.now());
        },
      }) as never,
  });

  await driver.start(
    { appId: 'cli_a', appSecret: 'sec_b' },
    { feishuDomain: 'feishu' },
    {
      onStatus: (s) => statuses.push(s),
      onMessage: (m) => {
        received.push(m);
      },
      onAction: () => {},
    },
  );

  // Inbound image, file, audio (unsupported voice), and media (unsupported video)
  const cb = {
    onMessage: (m: InboundChannelMessage) => {
      received.push(m);
    },
  };
  await driver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
      message: {
        message_id: 'om_img_1',
        chat_id: 'oc_chat_1',
        chat_type: 'group',
        thread_id: 'omt_topic_1',
        root_id: 'om_root_1',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_key_1' }),
      },
    },
    cb,
  );
  await driver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
      message: {
        message_id: 'om_file_1',
        chat_id: 'oc_chat_1',
        chat_type: 'p2p',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'file_key_1', file_name: 'report.pdf' }),
      },
    },
    cb,
  );
  await driver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
      message: {
        message_id: 'om_audio_1',
        chat_id: 'oc_chat_1',
        chat_type: 'p2p',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'aud_1' }),
      },
    },
    cb,
  );
  await driver.handleReceiveEvent(
    {
      sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
      message: {
        message_id: 'om_video_1',
        chat_id: 'oc_chat_1',
        chat_type: 'p2p',
        message_type: 'media',
        content: JSON.stringify({ file_key: 'vid_1' }),
      },
    },
    cb,
  );

  assert.equal(received.length, 4);
  assert.equal(received[0]!.mediaRefs?.[0]?.kind, 'image');
  assert.equal(received[0]!.mediaRefs?.[0]?.fileKey, 'img_key_1');
  assert.equal(received[0]!.threadId, 'omt_topic_1');
  assert.equal(received[1]!.mediaRefs?.[0]?.kind, 'file');
  assert.equal(received[1]!.mediaRefs?.[0]?.fileName, 'report.pdf');
  assert.deepEqual(received[2]!.unsupportedMediaKinds, ['voice']);
  assert.deepEqual(received[3]!.unsupportedMediaKinds, ['video']);

  // Download inbound media: valid + oversized
  const downloaded = await driver.downloadInboundMedia([
    received[0]!.mediaRefs![0]!,
    { kind: 'image', messageId: 'om_big', fileKey: 'img_big', resourceType: 'image', fileName: 'huge.png' },
  ]);
  assert.equal(downloaded[0]!.ok, true);
  if (downloaded[0]!.ok) {
    assert.equal(downloaded[0]!.bytes.toString('utf8'), 'hello-feishu-media');
    assert.equal(downloaded[0]!.mimeType, 'image/png');
  }
  assert.equal(downloaded[1]!.ok, false);
  if (!downloaded[1]!.ok) {
    assert.equal(downloaded[1]!.errorCode, 'FEISHU_MEDIA_TOO_LARGE');
  }

  // Outbound image + file media with threadId preservation
  await driver.sendMedia(
    'oc_chat_1',
    { bytes: Buffer.from([1, 2, 3]), fileName: 'chart.png', mimeType: 'image/png', kind: 'image' },
    { threadId: 'omt_topic_1' },
  );
  assert.equal(imageUploads.length, 1);
  assert.equal(replyCalls.length, 1);
  assert.equal((replyCalls[0]!.path as Data).message_id, 'om_root_1');
  assert.equal((replyCalls[0]!.data as Data).reply_in_thread, true);
  assert.equal((replyCalls[0]!.data as Data).msg_type, 'image');

  await driver.sendMedia('oc_chat_1', {
    bytes: Buffer.from('pdf-data'),
    fileName: 'summary.pdf',
    mimeType: 'application/pdf',
    kind: 'file',
  });
  assert.equal(fileUploads.length, 1);
  assert.equal(createCalls.length, 1);
  assert.equal((createCalls[0]!.data as Data).msg_type, 'file');

  // triggerReconnect restarts WS socket cleanly
  driver.triggerReconnect();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wsCloses.length, 1);
  assert.equal(wsStarts.length, 2);
  assert.equal(statuses.at(-1), 'connected');
  await driver.stop();
});

test('R6-25: TelegramChannelDriver.triggerReconnect aborts stale long-poll and immediately resumes polling', async () => {
  let pollCount = 0;
  let resolveFirstPollStarted: (() => void) | undefined;
  let resolveFirstPollAbort: (() => void) | undefined;
  let resolveSecondPollStarted: (() => void) | undefined;
  const firstPollStarted = new Promise<void>((r) => {
    resolveFirstPollStarted = r;
  });
  const firstPollAborted = new Promise<void>((r) => {
    resolveFirstPollAbort = r;
  });
  const secondPollStarted = new Promise<void>((r) => {
    resolveSecondPollStarted = r;
  });

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getMe')) {
      return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'tide_bot', first_name: 'Tide' } }));
    }
    pollCount += 1;
    if (pollCount === 1) {
      resolveFirstPollStarted?.();
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          resolveFirstPollAbort?.();
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    resolveSecondPollStarted?.();
    await new Promise<void>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
    return new Response(JSON.stringify({ ok: true, result: [] }));
  };

  const driver = new TelegramChannelDriver('ch_tg_1', { fetchImpl: fetchMock, pollTimeoutSec: 30 });
  const statuses: string[] = [];
  await driver.start(
    { botToken: '123:abc' },
    {},
    {
      onStatus: (s) => statuses.push(s),
      onMessage: () => {},
      onAction: () => {},
    },
  );
  await firstPollStarted;
  assert.equal(pollCount, 1);

  driver.triggerReconnect();
  await firstPollAborted;
  await secondPollStarted;
  assert.equal(pollCount, 2);
  await driver.stop();
});

test('R6-17 & R6-26: IM delivery does not mark delivered when main text fails, preserves threadId on notices, and scopes/cleans NumericInteractionRouter per thread', async () => {
  // 1. NumericInteractionRouter per-thread isolation + clearChannel
  const router = new NumericInteractionRouter();
  router.register({
    kind: 'input',
    attentionId: 'att-thread-a',
    channelId: 'ch-1',
    chatId: 'chat-1',
    threadId: 'thread-a',
    title: 'Pick A',
    options: [
      { label: 'Alpha', value: 'alpha' },
      { label: 'Beta', value: 'beta' },
    ],
    allowFreeform: false,
  });
  router.register({
    kind: 'input',
    attentionId: 'att-thread-b',
    channelId: 'ch-1',
    chatId: 'chat-1',
    threadId: 'thread-b',
    title: 'Pick B',
    options: [
      { label: 'One', value: 'one' },
      { label: 'Two', value: 'two' },
    ],
    allowFreeform: false,
  });

  const replyA = router.tryParseReply('ch-1', 'chat-1', '1', Date.now(), 'thread-a');
  const replyB = router.tryParseReply('ch-1', 'chat-1', '2', Date.now(), 'thread-b');
  const replyRoot = router.tryParseReply('ch-1', 'chat-1', '1', Date.now(), undefined);
  assert.equal(replyA.matched && replyA.kind === 'input' ? replyA.attentionId : '', 'att-thread-a');
  assert.equal(replyB.matched && replyB.kind === 'input' ? replyB.attentionId : '', 'att-thread-b');
  assert.equal(replyRoot.matched, false);

  const cleared = router.clearChannel('ch-1');
  assert.deepEqual(new Set(cleared), new Set(['att-thread-a', 'att-thread-b']));
  assert.equal(router.tryParseReply('ch-1', 'chat-1', '1', Date.now(), 'thread-a').matched, false);

  // 2. End-to-end createChannels delivery integrity & threadId notices
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-17-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  runtime.configure(domains, {
    handlers: {},
    execute: async () => ({ text: 'Main answer text' }),
  });
  runtime.resume();

  const sentTexts: Array<{ chatId: string; text: string; threadId?: string }> = [];
  const sentMediaCalls: Array<{ chatId: string; fileName: string; threadId?: string }> = [];
  let failMainText = true;
  let failSecondAttachment = false;
  let callbacksRef: ChannelDriverCallbacks | undefined;

  const fakeDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      callbacksRef = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'bot-im-1', name: 'TestIM' } };
    },
    async stop() {},
    async sendText(chatId, body, _replyTo, options) {
      if (failMainText && body === 'Main answer text') {
        throw new Error('transient_send_error');
      }
      sentTexts.push({ chatId, text: body, threadId: options?.threadId });
      return { messageId: `m-${sentTexts.length}` };
    },
    async sendMedia(chatId, media, options) {
      if (failSecondAttachment && media.fileName === 'broken.txt') {
        throw new Error('media_upload_failed');
      }
      sentMediaCalls.push({ chatId, fileName: media.fileName, threadId: options?.threadId });
      return { messageId: `med-${sentMediaCalls.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'card-1' };
    },
  };

  const secretMap = new Map<string, string>();
  const secrets = {
    get: async (ref: string) => secretMap.get(ref),
    set: async (ref: string, val: string) => {
      secretMap.set(ref, val);
    },
    remove: async (ref: string) => {
      secretMap.delete(ref);
    },
  };

  try {
    const bot = (await domains.handlers['bots.save']!({ name: 'IM Bot', role: 'Helper' })) as { id: string };
    const channels = createChannels(
      store,
      runtime.runs,
      secrets as never,
      {
        submitBotMessage: (params) => domains.submitChannelMessage!(params),
        getAttention: (id) => runtime.getAttention(id),
        respondAttention: (input) => runtime.handlers['attention.respond']!(input),
        listRunAttachments: () => [
          {
            id: 'att-ok',
            botId: bot.id,
            name: 'ok.txt',
            mimeType: 'text/plain',
            bytes: 4,
            kind: 'text',
            sha256: 'abc',
            createdAt: Date.now(),
          },
          {
            id: 'att-fail',
            botId: bot.id,
            name: 'broken.txt',
            mimeType: 'text/plain',
            bytes: 4,
            kind: 'text',
            sha256: 'def',
            createdAt: Date.now(),
          },
        ],
        readAttachmentBytes: (attId) => ({
          bytes: Buffer.from('data'),
          name: attId === 'att-fail' ? 'broken.txt' : 'ok.txt',
          mimeType: 'text/plain',
        }),
      },
      () => fakeDriver,
    );

    const saved = (await channels.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Feishu Test',
      enabled: true,
      defaultBotId: bot.id,
      credentials: { appId: 'app-1', appSecret: 'secret-12345678' },
    })) as { id: string; version: number };

    // 2a. `/stop` when idle routes notice with threadId
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'in-stop-1',
      chatId: 'dm-1',
      chatType: 'dm',
      threadId: 'thr-stop',
      senderId: 'owner-1',
      text: '/stop',
      mentionedBot: true,
    });
    assert.equal(sentTexts.at(-1)?.text, 'No active task to stop.');
    assert.equal(sentTexts.at(-1)?.threadId, 'thr-stop');

    // 2b. Main text fails while attachment succeeds -> must NOT mark delivered, allowing retry!
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'in-msg-1',
      chatId: 'dm-1',
      chatType: 'dm',
      threadId: 'thr-1',
      senderId: 'owner-1',
      text: 'Generate report',
      mentionedBot: true,
    });
    await waitForCondition(() => sentMediaCalls.some((m) => m.fileName === 'ok.txt' && m.threadId === 'thr-1'));

    // Retry same inbound message with main text succeeding & second attachment failing -> delivers main text + concise failed-attachment notice in thread
    failMainText = false;
    failSecondAttachment = true;
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'in-msg-1',
      chatId: 'dm-1',
      chatType: 'dm',
      threadId: 'thr-1',
      senderId: 'owner-1',
      text: 'Generate report',
      mentionedBot: true,
    });
    await waitForCondition(
      () =>
        sentTexts.some((t) => t.text === 'Main answer text' && t.threadId === 'thr-1') &&
        sentTexts.some((t) => t.text.includes('broken.txt') && t.threadId === 'thr-1'),
    );

    // 2c. clearOwner clears active channel state cleanly
    const latestCh = (channels.handlers['channels.list']!({}) as Array<{ id: string; version: number }>).find(
      (c) => c.id === saved.id,
    )!;
    await channels.handlers['channels.clearOwner']!({ id: latestCh.id, expectedVersion: latestCh.version });
    await channels.close();
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R6-18: safeRealpath falls back on virtual-drive ENOENT/EISDIR/EINVAL/EUNKNOWN, verifies stat(), and preserves within() containment', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-18-'));
  const fileInside = join(root, 'inside.txt');
  writeFileSync(fileInside, 'ok');
  const outsidePath = join(root, '..', 'outside-nonexistent-check.txt');

  try {
    const makeErr = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

    // 1. Native fails with ENOENT -> callback realpath succeeds
    const res1 = await safeRealpath(fileInside, {
      promisesRealpath: async () => {
        throw makeErr('ENOENT');
      },
      callbackRealpath: (p, cb) => cb(null, p),
      promisesStat: async () => {
        throw new Error('should not reach stat');
      },
    });
    assert.equal(res1, fileInside);
    assert.equal(within(root, res1), true);

    // 2. Both native (EISDIR) and callback (EINVAL) fail -> stat() verifies and returns resolved path
    const res2 = await safeRealpath(fileInside, {
      promisesRealpath: async () => {
        throw makeErr('EISDIR');
      },
      callbackRealpath: (_p, cb) => cb(makeErr('EINVAL'), ''),
    });
    assert.equal(res2, fileInside);
    assert.equal(within(root, res2), true);

    // 3. Truly nonexistent path still fails at stat()
    await assert.rejects(
      () =>
        safeRealpath(join(root, 'missing.txt'), {
          promisesRealpath: async () => {
            throw makeErr('EUNKNOWN');
          },
          callbackRealpath: (_p, cb) => cb(makeErr('ENOENT'), ''),
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
    );

    // 4. Non-virtual-drive errors (EACCES) rethrow immediately without falling back
    await assert.rejects(
      () =>
        safeRealpath(fileInside, {
          promisesRealpath: async () => {
            throw makeErr('EACCES');
          },
          callbackRealpath: () => {
            throw new Error('must not fall back on EACCES');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
    );

    // 5. Containment still rejects traversal outside root
    assert.equal(within(root, outsidePath), false);

    // 6. Sync variant mirrors fallback chain
    const syncRes = safeRealpathSync(fileInside, {
      nativeRealpathSync: () => {
        throw makeErr('ENOENT');
      },
      jsRealpathSync: () => {
        throw makeErr('EUNKNOWN');
      },
    });
    assert.equal(syncRes, fileInside);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R6-25: Desktop remote transfers cap concurrency dynamically (4 on LAN/overlay, 2 on Relay)', async () => {
  assert.equal(resolveTransferConcurrency('lan'), DIRECT_TRANSFER_CONCURRENCY);
  assert.equal(resolveTransferConcurrency('overlay'), DIRECT_TRANSFER_CONCURRENCY);
  assert.equal(resolveTransferConcurrency('relay'), RELAY_TRANSFER_CONCURRENCY);
  assert.equal(DIRECT_TRANSFER_CONCURRENCY, 4);
  assert.equal(RELAY_TRANSFER_CONCURRENCY, 2);

  const measureDownloadPeak = async (transport: 'lan' | 'relay') => {
    let active = 0;
    let peak = 0;
    const chunkBuf = Buffer.from('chunk-data');
    const chunkSha = createHash('sha256').update(chunkBuf).digest('hex');
    const totalChunks = 6;
    const fullBuf = Buffer.concat(Array.from({ length: totalChunks }, () => chunkBuf));
    const fullSha = createHash('sha256').update(fullBuf).digest('hex');

    const rpc = {
      invoke: async (action: string, input: Data) => {
        if (action === 'remote.transferInit') {
          return {
            transferId: 'tx-1',
            direction: 'download',
            name: 'bundle.bin',
            mimeType: 'application/octet-stream',
            bytes: fullBuf.byteLength,
            sha256: fullSha,
            chunkSize: chunkBuf.byteLength,
            totalChunks,
          };
        }
        if (action === 'remote.transferPullChunk') {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return {
            transferId: 'tx-1',
            index: input.index,
            total: totalChunks,
            dataB64: chunkBuf.toString('base64'),
            sha256: chunkSha,
            done: input.index === totalChunks - 1,
          };
        }
        throw new Error(`unexpected action ${action}`);
      },
    } as unknown as RemoteRpcClient;

    const dl = await downloadArtifactFromRemoteHost(rpc, { runId: 'r1', artifactId: 'a1', transport });
    assert.equal(dl.bytes.byteLength, fullBuf.byteLength);
    return peak;
  };

  assert.equal(await measureDownloadPeak('lan'), 4);
  assert.equal(await measureDownloadPeak('relay'), 2);

  // Upload concurrency peak over relay
  let uploadActive = 0;
  let uploadPeak = 0;
  const uploadBytes = Buffer.alloc(6 * 1024, 7);
  const uploadRpc = {
    invoke: async (action: string) => {
      if (action === 'remote.transferInit') {
        return { transferId: 'up-1', chunkSize: 1024, totalChunks: 6, resumeFromIndex: 0 };
      }
      if (action === 'remote.transferCommit') {
        return {
          id: 'att-1',
          botId: 'b1',
          name: 'test.bin',
          mimeType: 'application/octet-stream',
          bytes: uploadBytes.byteLength,
          kind: 'file',
          sha256: 'abc',
          createdAt: Date.now(),
        };
      }
      return {};
    },
    sendBulkChunk: (chunk: { index: number }, onAck: (ack: { receivedIndex: number; ok: boolean }) => void) => {
      uploadActive += 1;
      uploadPeak = Math.max(uploadPeak, uploadActive);
      setTimeout(() => {
        uploadActive -= 1;
        onAck({ receivedIndex: chunk.index, ok: true });
      }, 15);
    },
    clearBulkListener: () => {},
  } as unknown as RemoteRpcClient;

  await uploadBufferToRemoteHost(uploadRpc, {
    owner: { kind: 'bot', id: 'b1' },
    name: 'test.bin',
    bytes: uploadBytes,
    transport: 'relay',
  });
  assert.equal(uploadPeak, 2);
});

test('R6-27: Scheduler self-heal bumps version & emits hooks, runNow dedupes before creating session, BOT contextRefs/retry edge cases & browser 8-tab live draft probe', async () => {
  const h = createBotHarness({
    execute: async () => ({ text: 'ok' }),
  });
  h.runtime.resume();

  try {
    const bot = (await h.invoke<{ id: string }>('bots.save', { name: 'R6-27 Bot', role: 'Helper' }))!;
    const oldSession = (await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      title: 'Bound Session',
    }))!;

    // 1. Scheduler self-heal emits hook, bumps version, and runNow deduplicates requestId before self-healing
    const selfHealEvents: Array<{ scheduleId: string; botId: string; sessionId: string; version: number }> = [];
    const scheduler = createScheduler(h.store, h.runtime, h.domains, Date.now, {
      onSelfHealSession: (ev) => selfHealEvents.push(ev),
    });

    const rule = (await scheduler.handlers['schedules.save']!({
      mode: 'bot',
      targetId: bot.id,
      sessionId: oldSession.id,
      name: 'Morning Digest',
      instruction: 'Summarize updates',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      enabled: true,
    })) as { id: string; version: number; sessionId?: string };
    assert.equal(rule.version, 1);

    // Delete bound session to force runtime self-heal
    const sessRow = h.store.get(STORE_TABLES.bot_sessions, oldSession.id)!;
    h.store.put(STORE_TABLES.bot_sessions, { ...sessRow, archived: true });

    const beforeSessionsCount = h.store.list(STORE_TABLES.bot_sessions).length;
    const run1 = (await scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'trial-dedupe-1',
    })) as Run;
    assert.equal(selfHealEvents.length, 1);
    assert.equal(selfHealEvents[0]!.scheduleId, rule.id);
    assert.equal(selfHealEvents[0]!.botId, bot.id);
    assert.equal(selfHealEvents[0]!.version, 2);
    const updatedRule = h.store.get<Item & { version: number; sessionId?: string }>(STORE_TABLES.schedules, rule.id)!;
    assert.equal(updatedRule.version, 2);
    assert.equal(updatedRule.sessionId, selfHealEvents[0]!.sessionId);
    assert.equal(h.store.list(STORE_TABLES.bot_sessions).length, beforeSessionsCount + 1);

    // Retrying schedules.runNow with the SAME requestId MUST return existing run without creating another session
    const run1Replay = (await scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'trial-dedupe-1',
    })) as Run;
    assert.equal(run1Replay.id, run1.id);
    assert.equal(selfHealEvents.length, 1);
    assert.equal(h.store.list(STORE_TABLES.bot_sessions).length, beforeSessionsCount + 1);
    await h.runtime.runs.wait(run1.id);

    // 2. Tray-only contextRefs send succeeds without raw text or attachments
    const chatSession = (await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      title: 'Tray Context Chat',
    }))!;
    const trayRef = { kind: 'file' as const, id: 'docs/readme.md', label: 'readme.md' };
    const traySend = (await h.invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: chatSession.id,
      requestId: 'req-tray-only',
      text: '',
      contextRefs: [trayRef],
    }))!;
    const trayRun = await h.runtime.runs.wait(traySend.runId);
    assert.equal(trayRun.status, 'succeeded');
    assert.deepEqual(trayRun.request.input?.contextRefs, [trayRef]);

    // 3. editAndResend preserves existing contextRefs and also accepts updated contextRefs
    const editedKeep = (await h.invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: chatSession.id,
      messageId: traySend.messageId,
      requestId: 'req-edit-keep',
      text: 'Summarize this file',
    }))!;
    const editedKeepRun = await h.runtime.runs.wait(editedKeep.runId);
    assert.deepEqual(editedKeepRun.request.input?.contextRefs, [trayRef]);

    const newRef = { kind: 'file' as const, id: 'src/app.ts', label: 'app.ts' };
    const editedReplace = (await h.invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: chatSession.id,
      messageId: traySend.messageId,
      requestId: 'req-edit-replace',
      text: '',
      contextRefs: [newRef],
    }))!;
    const editedReplaceRun = await h.runtime.runs.wait(editedReplace.runId);
    assert.deepEqual(editedReplaceRun.request.input?.contextRefs, [newRef]);

    // 4. conversations.retry gracefully drops a deleted replyToMessageId
    const secondSend = (await h.invoke<{ messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: chatSession.id,
      requestId: 'req-reply-quote',
      text: 'Follow-up quoting first message',
      replyToMessageId: traySend.messageId,
    }))!;
    await h.runtime.runs.wait(secondSend.runId);

    // Mark second run failed and delete the quoted message to simulate a deleted reply target
    const failedRunRow = h.store.get<Run>(STORE_TABLES.runs, secondSend.runId)!;
    h.store.put(STORE_TABLES.runs, { ...failedRunRow, status: 'failed', error: 'MODEL_ERROR' });
    h.store.remove(STORE_TABLES.messages, traySend.messageId);

    const retried = (await h.invoke<{ runId: string }>('conversations.retry', {
      botId: bot.id,
      sessionId: chatSession.id,
      runId: secondSend.runId,
      requestId: 'req-retry-after-quote-delete',
    }))!;
    const retriedRun = await h.runtime.runs.wait(retried.runId);
    assert.equal(retriedRun.status, 'succeeded');
    assert.equal(retriedRun.request.input?.replyToMessageId, undefined);

    // 5. Browser 8-tab cap eviction probes live unsent draft (400ms timeout) and skips draft tab
    const probedIds: string[] = [];
    const victim = await pickEvictableTabWithDraftProbe(
      [
        {
          tabId: 'tab-oldest-with-fresh-draft',
          lastUsedSeq: 1,
          hasUnsentDraft: false, // stale cached false!
          isEligible: () => true,
          probeUnsentDraft: async (timeoutMs: number) => {
            assert.equal(timeoutMs, UNSENT_DRAFT_PROBE_TIMEOUT_MS);
            probedIds.push('tab-oldest-with-fresh-draft');
            return true;
          },
        },
        {
          tabId: 'tab-second-clean',
          lastUsedSeq: 2,
          hasUnsentDraft: false,
          isEligible: () => true,
          probeUnsentDraft: async () => {
            probedIds.push('tab-second-clean');
            return false;
          },
        },
      ],
      UNSENT_DRAFT_PROBE_TIMEOUT_MS,
    );
    assert.deepEqual(probedIds, ['tab-oldest-with-fresh-draft', 'tab-second-clean']);
    assert.equal(victim?.tabId, 'tab-second-clean');
  } finally {
    await h.cleanup();
  }
});
