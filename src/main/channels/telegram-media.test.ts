import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError, type Data, type Item, type Run, type Runs, type Store } from '../../shared/host';
import type { DomainSecrets } from '../domains/mcp';
import { formatPlatformMediaLimitLabel, resolveOutboundMediaLimitBytes } from './channel-helpers';
import { createChannels } from './index';
import {
  TELEGRAM_MEDIA_MAX_INBOUND_BYTES,
  TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES,
  TELEGRAM_PHOTO_MAX_OUTBOUND_BYTES,
  TelegramChannelDriver,
} from './telegram';
import type { InboundChannelMessage } from './types';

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
  return { store, secrets };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('TelegramChannelDriver extracts highest-res photo and document media refs with and without captions', async () => {
  const updatesQueue: Array<Record<string, unknown>> = [
    // 1. Photo with caption -> picks highest resolution (1280x720)
    {
      update_id: 1,
      message: {
        message_id: 101,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        message_thread_id: 9001,
        caption: 'Check this chart',
        photo: [
          { file_id: 'small-id', width: 90, height: 60, file_size: 1200 },
          { file_id: 'large-id', width: 1280, height: 720, file_size: 85_000 },
          { file_id: 'medium-id', width: 320, height: 180, file_size: 12_000 },
        ],
      },
    },
    // 2. Captionless PDF document -> file ref
    {
      update_id: 2,
      message: {
        message_id: 102,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        document: {
          file_id: 'doc-pdf-id',
          file_name: '../../evil/report.pdf',
          mime_type: 'application/pdf',
          file_size: 4096,
        },
      },
    },
    // 3. Captionless PNG document -> classified as image
    {
      update_id: 3,
      message: {
        message_id: 103,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        document: {
          file_id: 'doc-png-id',
          file_name: 'diagram.png',
          mime_type: 'image/png',
          file_size: 2048,
        },
      },
    },
    // 4. Unsupported voice note without text -> unsupportedMediaKinds
    {
      update_id: 4,
      message: {
        message_id: 104,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        voice: { file_id: 'voice-1' },
      },
    },
  ];

  const received: InboundChannelMessage[] = [];
  let deliveredBatch = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getMe')) {
      return jsonResponse({ ok: true, result: { id: 999, username: 'tidehand_bot', first_name: 'TideHand' } });
    }
    if (url.endsWith('/getUpdates')) {
      if (!deliveredBatch) {
        deliveredBatch = true;
        return jsonResponse({ ok: true, result: updatesQueue });
      }
      // Block until aborted by stop().
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return jsonResponse({ ok: true, result: {} });
  };

  const driver = new TelegramChannelDriver('ch-tg-in', {
    apiBaseUrl: 'http://127.0.0.1:9999',
    fetchImpl,
    pollTimeoutSec: 1,
  });
  await driver.start(
    { botToken: '123456:SECRET_TEST_TOKEN' },
    {},
    {
      onStatus: () => {},
      onMessage: (msg) => {
        received.push(msg);
      },
      onAction: () => {},
    },
  );
  await waitFor(() => received.length === 4);
  await driver.stop();

  // Photo with caption
  assert.equal(received[0]?.text, 'Check this chart');
  assert.equal(received[0]?.threadId, '9001');
  assert.equal(received[0]?.mediaRefs?.length, 1);
  assert.deepEqual(received[0]?.mediaRefs?.[0], {
    kind: 'image',
    messageId: '101',
    fileKey: 'large-id',
    resourceType: 'image',
    fileName: 'photo-101.jpg',
    mimeType: 'image/jpeg',
    byteLength: 85_000,
  });

  // Captionless PDF document with sanitized filename
  assert.equal(received[1]?.text, '');
  assert.equal(received[1]?.mediaRefs?.[0]?.kind, 'file');
  assert.equal(received[1]?.mediaRefs?.[0]?.fileName, 'report.pdf');
  assert.equal(received[1]?.mediaRefs?.[0]?.mimeType, 'application/pdf');

  // Image document classified as image
  assert.equal(received[2]?.text, '');
  assert.equal(received[2]?.mediaRefs?.[0]?.kind, 'image');
  assert.equal(received[2]?.mediaRefs?.[0]?.fileName, 'diagram.png');

  // Unsupported voice still reported
  assert.deepEqual(received[3]?.unsupportedMediaKinds, ['voice']);
});

test('TelegramChannelDriver downloadInboundMedia enforces 20 MiB streaming cap, rejects path traversal, and never leaks token', async () => {
  const token = '987654:SUPER_SECRET_BOT_TOKEN';
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getMe')) {
      return jsonResponse({ ok: true, result: { id: 999, username: 'tidehand_bot', first_name: 'TideHand' } });
    }
    if (url.endsWith('/getUpdates')) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (url.endsWith('/getFile')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { file_id?: string };
      if (body.file_id === 'ok-photo') {
        return jsonResponse({ ok: true, result: { file_id: 'ok-photo', file_path: 'photos/pic_1.png', file_size: 8 } });
      }
      if (body.file_id === 'traversal-1') {
        return jsonResponse({ ok: true, result: { file_id: 'traversal-1', file_path: '../etc/passwd' } });
      }
      if (body.file_id === 'traversal-2') {
        return jsonResponse({ ok: true, result: { file_id: 'traversal-2', file_path: 'photos/%2e%2e/secret.txt' } });
      }
      if (body.file_id === 'stream-oversize') {
        return jsonResponse({ ok: true, result: { file_id: 'stream-oversize', file_path: 'docs/huge.bin' } });
      }
      if (body.file_id === 'api-too-big') {
        return jsonResponse({ ok: false, error_code: 400, description: 'Bad Request: file is too big' }, 400);
      }
      if (body.file_id === 'net-fail') {
        return jsonResponse({ ok: true, result: { file_id: 'net-fail', file_path: 'docs/fail.txt' } });
      }
    }
    if (url.includes('/file/bot') && url.endsWith('/photos/pic_1.png')) {
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (url.includes('/file/bot') && url.endsWith('/docs/huge.bin')) {
      // Stream chunks totaling > 20 MiB without Content-Length header to test streaming cap.
      const chunkSize = 5 * 1024 * 1024;
      let emitted = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          emitted += 1;
          controller.enqueue(new Uint8Array(chunkSize));
          if (emitted >= 5) controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (url.includes('/file/bot') && url.endsWith('/docs/fail.txt')) {
      throw new Error(`ECONNRESET fetching https://api.telegram.org/file/bot${token}/docs/fail.txt`);
    }
    return jsonResponse({ ok: false, error_code: 400 }, 400);
  };

  const driver = new TelegramChannelDriver('ch-tg-dl', {
    apiBaseUrl: 'http://127.0.0.1:9999',
    fetchImpl,
  });
  await driver.start({ botToken: token }, {}, { onStatus: () => {}, onMessage: () => {}, onAction: () => {} });

  const results = await driver.downloadInboundMedia([
    { kind: 'image', fileKey: 'ok-photo', fileName: 'pic_1.png' },
    {
      kind: 'file',
      fileKey: 'precheck-oversize',
      fileName: 'too-big.zip',
      byteLength: TELEGRAM_MEDIA_MAX_INBOUND_BYTES + 1,
    },
    { kind: 'file', fileKey: 'api-too-big', fileName: 'api-big.zip' },
    { kind: 'file', fileKey: 'stream-oversize', fileName: 'huge.bin' },
    { kind: 'file', fileKey: 'traversal-1', fileName: 'bad1.txt' },
    { kind: 'file', fileKey: 'traversal-2', fileName: 'bad2.txt' },
    { kind: 'file', fileKey: 'net-fail', fileName: 'fail.txt' },
  ]);

  await driver.stop();

  assert.equal(results.length, 7);
  // 1. Success with MIME inferred from extension despite generic octet-stream header
  assert.equal(results[0]?.ok, true);
  if (results[0]?.ok) {
    assert.deepEqual(results[0].bytes, pngBytes);
    assert.equal(results[0].mimeType, 'image/png');
    assert.equal(results[0].isImage, true);
  }
  // 2. Pre-check oversize
  assert.deepEqual(results[1], { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE', fileName: 'too-big.zip' });
  // 3. Telegram getFile HTTP 400 "file is too big"
  assert.deepEqual(results[2], { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE', fileName: 'api-big.zip' });
  // 4. Streaming oversize cap
  assert.deepEqual(results[3], { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE', fileName: 'huge.bin' });
  // 5 & 6. Path traversal rejection
  assert.deepEqual(results[4], { ok: false, errorCode: 'TELEGRAM_MEDIA_INVALID_PATH', fileName: 'bad1.txt' });
  assert.deepEqual(results[5], { ok: false, errorCode: 'TELEGRAM_MEDIA_INVALID_PATH', fileName: 'bad2.txt' });
  // 7. Network error never leaks bot token
  assert.deepEqual(results[6], { ok: false, errorCode: 'TELEGRAM_MEDIA_DOWNLOAD_FAILED', fileName: 'fail.txt' });
  assert.ok(!JSON.stringify(results).includes(token));
});

test('TelegramChannelDriver sendMedia selects sendPhoto vs sendDocument, falls back on HTTP 400, and forwards message_thread_id', async () => {
  const calls: Array<{
    method: string;
    jsonBody?: Data;
    formFields?: Record<string, string>;
    fileField?: string;
    fileName?: string;
  }> = [];
  let failSendPhotoWith400 = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = url.split('/').pop() ?? '';
    if (method === 'getMe') {
      return jsonResponse({ ok: true, result: { id: 999, username: 'tidehand_bot', first_name: 'TideHand' } });
    }
    if (method === 'getUpdates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (init?.body instanceof FormData) {
      const formFields: Record<string, string> = {};
      let fileField: string | undefined;
      let fileName: string | undefined;
      for (const [k, v] of init.body.entries()) {
        if (typeof v === 'string') formFields[k] = v;
        else {
          fileField = k;
          fileName = (v as File).name;
        }
      }
      calls.push({ method, formFields, fileField, fileName });
      if (method === 'sendPhoto' && failSendPhotoWith400) {
        return jsonResponse({ ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: calls.length + 500 } });
    }
    const jsonBody = JSON.parse(String(init?.body ?? '{}')) as Data;
    calls.push({ method, jsonBody });
    return jsonResponse({ ok: true, result: { message_id: calls.length + 500 } });
  };

  const driver = new TelegramChannelDriver('ch-tg-out', {
    apiBaseUrl: 'http://127.0.0.1:9999',
    fetchImpl,
  });
  await driver.start({ botToken: '123456:TOKEN' }, {}, { onStatus: () => {}, onMessage: () => {}, onAction: () => {} });

  assert.equal(driver.maxOutboundMediaBytes, TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES);
  assert.equal(resolveOutboundMediaLimitBytes('telegram', driver), TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES);
  assert.equal(
    formatPlatformMediaLimitLabel('telegram', TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES),
    "Telegram's 50 MB file limit",
  );

  // 1. Small raster PNG -> sendPhoto with reply_to_message_id and message_thread_id
  await driver.sendMedia(
    '777',
    { bytes: Buffer.from([1, 2, 3, 4]), fileName: 'chart.png', mimeType: 'image/png', kind: 'image' },
    { replyToMessageId: '88', threadId: '42' },
  );
  assert.equal(calls[0]?.method, 'sendPhoto');
  assert.equal(calls[0]?.fileField, 'photo');
  assert.equal(calls[0]?.fileName, 'chart.png');
  assert.equal(calls[0]?.formFields?.chat_id, '777');
  assert.equal(calls[0]?.formFields?.reply_to_message_id, '88');
  assert.equal(calls[0]?.formFields?.message_thread_id, '42');

  // 2. SVG image -> sendDocument (never sendPhoto)
  await driver.sendMedia('777', {
    bytes: Buffer.from('<svg></svg>'),
    fileName: 'icon.svg',
    mimeType: 'image/svg+xml',
    kind: 'image',
  });
  assert.equal(calls[1]?.method, 'sendDocument');
  assert.equal(calls[1]?.fileField, 'document');

  // 3. GIF image -> sendDocument (never sendPhoto)
  await driver.sendMedia('777', {
    bytes: Buffer.from('GIF89a'),
    fileName: 'anim.gif',
    mimeType: 'image/gif',
    kind: 'image',
  });
  assert.equal(calls[2]?.method, 'sendDocument');

  // 4. Oversized photo (> 10 MiB, <= 50 MiB) -> sendDocument
  await driver.sendMedia('777', {
    bytes: Buffer.alloc(TELEGRAM_PHOTO_MAX_OUTBOUND_BYTES + 1),
    fileName: 'huge.png',
    mimeType: 'image/png',
    kind: 'image',
  });
  assert.equal(calls[3]?.method, 'sendDocument');

  // 5. > 50 MiB -> throws CHANNEL_MEDIA_TOO_LARGE
  await assert.rejects(
    () =>
      driver.sendMedia('777', {
        bytes: Buffer.alloc(TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES + 1),
        fileName: 'too-big.bin',
      }),
    (err: unknown) => err instanceof HostError && err.code === 'CHANNEL_MEDIA_TOO_LARGE',
  );

  // 6. sendPhoto HTTP 400 fallback -> retries automatically with sendDocument
  failSendPhotoWith400 = true;
  const fallbackRes = await driver.sendMedia(
    '777',
    { bytes: Buffer.from([1, 2, 3]), fileName: 'wide-panorama.png', mimeType: 'image/png', kind: 'image' },
    { threadId: '99' },
  );
  assert.ok(fallbackRes.messageId);
  assert.equal(calls[4]?.method, 'sendPhoto');
  assert.equal(calls[5]?.method, 'sendDocument');
  assert.equal(calls[5]?.formFields?.message_thread_id, '99');

  // 7. sendText forwards numeric message_thread_id and omits non-numeric threadId
  await driver.sendText('777', 'hello topic', '12', { threadId: '55' });
  assert.equal(calls[6]?.method, 'sendMessage');
  assert.equal(calls[6]?.jsonBody?.message_thread_id, 55);
  assert.equal(calls[6]?.jsonBody?.reply_to_message_id, 12);

  await driver.sendText('777', 'hello non-numeric', undefined, { threadId: 'not-a-number' });
  assert.equal(calls[7]?.jsonBody?.message_thread_id, undefined);

  await driver.stop();
});

test('createChannels integrates Telegram inbound photo staging, oversized 20 MB notice, and outbound deliverable media', async () => {
  const { store, secrets } = createMemoryStoreAndSecrets();
  store.put('bots', { id: 'bot-1', name: 'Test Bot', archived: false });
  const stagedFiles: Array<{ id: string; name: string; bytes: Buffer; mimeType: string }> = [];
  const submittedCalls: Array<{ text: string; attachmentIds?: string[]; origin: Data }> = [];
  const sentTexts: Array<{ text: string; threadId?: number }> = [];
  const sentMediaMethods: Array<{ method: string; fileName?: string; threadId?: string }> = [];

  const deliverableBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const inboundBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const updates: Array<Record<string, unknown>> = [
    // Normal inbound photo without caption -> stages attachment & runs BOT
    {
      update_id: 10,
      message: {
        message_id: 201,
        from: { id: 500, first_name: 'Owner' },
        chat: { id: 500, type: 'private' },
        message_thread_id: 333,
        photo: [{ file_id: 'good-photo', width: 800, height: 600, file_size: inboundBytes.byteLength }],
      },
    },
    // Oversized inbound document (> 20 MiB) -> replies with 20 MB limit notice
    {
      update_id: 11,
      message: {
        message_id: 202,
        from: { id: 500, first_name: 'Owner' },
        chat: { id: 500, type: 'private' },
        document: {
          file_id: 'oversize-doc',
          file_name: 'giant.pdf',
          mime_type: 'application/pdf',
          file_size: TELEGRAM_MEDIA_MAX_INBOUND_BYTES + 1024,
        },
      },
    },
  ];

  let delivered = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = url.split('/').pop() ?? '';
    if (method === 'getMe') {
      return jsonResponse({ ok: true, result: { id: 888, username: 'demo_bot', first_name: 'Demo' } });
    }
    if (method === 'getUpdates') {
      if (!delivered) {
        delivered = true;
        return jsonResponse({ ok: true, result: updates });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (method === 'getFile') {
      return jsonResponse({ ok: true, result: { file_id: 'good-photo', file_path: 'photos/good.jpg', file_size: 6 } });
    }
    if (url.includes('/file/bot') && url.endsWith('/photos/good.jpg')) {
      return new Response(inboundBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (method === 'sendMessage') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string; message_thread_id?: number };
      sentTexts.push({ text: body.text, threadId: body.message_thread_id });
      return jsonResponse({ ok: true, result: { message_id: 900 + sentTexts.length } });
    }
    if (method === 'sendPhoto' || method === 'sendDocument') {
      const form = init?.body as FormData;
      const fileEntry = form.get('photo') ?? form.get('document');
      sentMediaMethods.push({
        method,
        fileName: fileEntry && typeof fileEntry !== 'string' ? (fileEntry as File).name : undefined,
        threadId: typeof form.get('message_thread_id') === 'string' ? String(form.get('message_thread_id')) : undefined,
      });
      return jsonResponse({ ok: true, result: { message_id: 950 } });
    }
    return jsonResponse({ ok: true, result: {} });
  };

  const settledRun: Run = {
    id: 'run-tg-1',
    version: 1,
    lastSeq: 1,
    createdAt: Date.now(),
    status: 'succeeded',
    text: 'Here is the generated chart.',
    request: {
      requestId: 'req-tg-1',
      executor: { kind: 'bot', id: 'bot-1' },
      trigger: 'bot_message',
      target: { sessionId: 'sess-tg-1' },
      origin: { kind: 'channel' },
    },
  };
  const runs = {
    get: () => settledRun,
    wait: async () => settledRun,
    cancel: () => {},
  } as unknown as Runs;

  const channels = createChannels(
    store,
    runs,
    secrets,
    {
      submitBotMessage: (params) => {
        submittedCalls.push({ text: params.text, attachmentIds: params.attachmentIds, origin: params.origin });
        return { runId: 'run-tg-1', sessionId: 'sess-tg-1', messageId: 'msg-1' };
      },
      respondAttention: () => ({}),
      getAttention: () => undefined,
      stageAttachmentBuffer: (params) => {
        const id = `att-${stagedFiles.length + 1}`;
        stagedFiles.push({
          id,
          name: params.name,
          bytes: params.bytes,
          mimeType: params.mimeType ?? 'application/octet-stream',
        });
        return {
          id,
          name: params.name,
          mimeType: params.mimeType ?? 'application/octet-stream',
          kind: 'image',
          bytes: params.bytes.byteLength,
        };
      },
      listRunAttachments: () => [
        {
          id: 'out-att-1',
          name: 'output.png',
          mimeType: 'image/png',
          kind: 'image',
          bytes: deliverableBytes.byteLength,
        },
      ],
      readAttachmentBytes: () => ({ name: 'output.png', mimeType: 'image/png', bytes: deliverableBytes }),
    },
    (channel) => new TelegramChannelDriver(channel.id, { apiBaseUrl: 'http://127.0.0.1:9999', fetchImpl }),
  );

  await channels.handlers['channels.save']({
    platform: 'telegram',
    name: 'My Telegram',
    enabled: true,
    defaultBotId: 'bot-1',
    credentials: { botToken: '123456:INTEGRATION_TOKEN' },
  });

  await waitFor(() => sentMediaMethods.length >= 1 && sentTexts.some((item) => item.text.includes('20 MB')));
  await channels.close();

  // Inbound captionless photo staged & submitted with default prompt
  assert.equal(stagedFiles.length, 1);
  assert.equal(stagedFiles[0]?.name, 'photo-201.jpg');
  assert.equal(submittedCalls.length, 1);
  assert.equal(submittedCalls[0]?.text, 'Please inspect the attached files.');
  assert.deepEqual(submittedCalls[0]?.attachmentIds, ['att-1']);

  // Outbound text & photo preserved forum threadId
  assert.ok(sentTexts.some((item) => item.text === 'Here is the generated chart.' && item.threadId === 333));
  assert.deepEqual(sentMediaMethods[0], { method: 'sendPhoto', fileName: 'output.png', threadId: '333' });

  // Oversized inbound file triggered the 20 MB user notice
  assert.ok(sentTexts.some((item) => item.text.includes('20 MB')));
});
