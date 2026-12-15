import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type * as Lark from '@larksuiteoapi/node-sdk';
import type { Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCheckScriptGuard } from '../domains/flow-guard';
import { openWorkspace } from '../storage/sqlite';
import { createChannels } from './index';
import { DiscordChannelDriver } from './extended-drivers';
import { FeishuChannelDriver } from './feishu';
import { parseChannelDmPurposeRef, resolveScheduledPushTargetsWithDiagnostics } from './schedule-delivery-helpers';
import { TelegramChannelDriver } from './telegram';
import { chunkChannelText } from './text-chunker';

test('DM topic purposeRef parses chatId and threadId without triggering CHANNEL_REBOUND', () => {
  const parsed = parseChannelDmPurposeRef('channel:ch-feishu-1:dm:oc_owner_dm:omt_topic_42');
  assert.deepEqual(parsed, {
    channelId: 'ch-feishu-1',
    chatId: 'oc_owner_dm',
    threadId: 'omt_topic_42',
  });

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dm-thread-rebound-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.schedules, {
      id: 'sched-1',
      name: 'Topic Digest',
      mode: 'bot',
      targetId: 'bot-1',
      sessionId: 'sess-dm-topic',
      channelDelivery: { mode: 'bound_channel' },
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-dm-topic',
      botId: 'bot-1',
      purpose: 'channel',
      purposeRef: 'channel:ch-feishu-1:dm:oc_owner_dm:omt_topic_42',
    });

    const run: Run = {
      id: 'run-dm-topic',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: Date.now(),
      text: 'Summary ready',
      request: {
        requestId: 'req-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-dm-topic' },
        origin: { scheduleId: 'sched-1' },
        input: {},
      },
    };

    const diag = resolveScheduledPushTargetsWithDiagnostics({
      store,
      run,
      channels: [
        {
          id: 'ch-feishu-1',
          name: 'Feishu',
          platform: 'feishu',
          enabled: true,
          defaultBotId: 'bot-1',
          ownerDmChatId: 'oc_owner_dm',
        },
      ],
    });
    assert.equal(diag.blocked.length, 0, 'DM topic session must not fail with CHANNEL_REBOUND');
    assert.equal(diag.targets.length, 1);
    assert.equal(diag.targets[0]?.chatId, 'oc_owner_dm');
    assert.equal((diag.targets[0] as { threadId?: string })?.threadId, 'omt_topic_42');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FeishuChannelDriver persists threadRoots across stop/restart and replies in-thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-feishu-thread-persist-'));
  const store = openWorkspace(dir);
  try {
    const replyCalls: unknown[] = [];
    const createCalls: unknown[] = [];
    const fakeClient = {
      request: async () => ({ code: 0, bot: { open_id: 'ou_bot', app_name: 'TideHand' } }),
      im: {
        v1: {
          message: {
            reply: async (req: unknown) => {
              replyCalls.push(req);
              return { data: { message_id: 'om_reply_1' } };
            },
            create: async (req: unknown) => {
              createCalls.push(req);
              return { data: { message_id: 'om_create_1' } };
            },
          },
        },
      },
    } as unknown as Lark.Client;
    const fakeWs = {
      start: async () => {},
      close: () => {},
    } as unknown as Lark.WSClient;

    const driver1 = new FeishuChannelDriver('ch-feishu-persist', {
      clientFactory: () => fakeClient,
      wsClientFactory: () => fakeWs,
      store,
    } as ConstructorParameters<typeof FeishuChannelDriver>[1]);
    await driver1.start(
      { appId: 'cli_1', appSecret: 'sec_1' },
      {},
      {
        onStatus: () => {},
        onMessage: () => {},
        onAction: () => {},
      },
    );
    await driver1.handleReceiveEvent(
      {
        sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
        message: {
          message_id: 'om_msg_2',
          root_id: 'om_root_99',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          thread_id: 'omt_thread_99',
          message_type: 'text',
          content: JSON.stringify({ text: 'Schedule this in thread' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
        },
      },
      { onMessage: () => {} },
    );
    await driver1.stop();

    // Simulate process restart with a fresh driver instance sharing the same store
    const driver2 = new FeishuChannelDriver('ch-feishu-persist', {
      clientFactory: () => fakeClient,
      wsClientFactory: () => fakeWs,
      store,
    } as ConstructorParameters<typeof FeishuChannelDriver>[1]);
    await driver2.start(
      { appId: 'cli_1', appSecret: 'sec_1' },
      {},
      {
        onStatus: () => {},
        onMessage: () => {},
        onAction: () => {},
      },
    );
    try {
      await driver2.sendText('oc_group_1', 'Scheduled thread update', undefined, { threadId: 'omt_thread_99' });

      assert.equal(createCalls.length, 0, 'threaded push after restart must not fall back to main group create()');
      assert.equal(replyCalls.length, 1);
      const req = replyCalls[0] as { path: { message_id: string }; data: { reply_in_thread?: boolean } };
      assert.equal(req.path.message_id, 'om_root_99');
      assert.equal(req.data.reply_in_thread, true);
    } finally {
      await driver2.stop();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramChannelDriver forwards message_thread_id and chunks emoji/fenced code safely', async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.endsWith('/getMe')) {
      return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'tidehand_bot' } }));
    }
    if (url.endsWith('/sendMessage')) {
      sentBodies.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentBodies.length + 10 } }));
    }
    return new Response(JSON.stringify({ ok: true, result: [] }));
  };

  const driver = new TelegramChannelDriver('ch-tg-1', { fetchImpl: fakeFetch, pollTimeoutSec: 1 });
  await driver.start(
    { botToken: '123:abc' },
    {},
    {
      onStatus: () => {},
      onMessage: () => {},
      onAction: () => {},
    },
  );
  try {
    // 1. Thread ID forwarding
    await driver.sendText('-100123456', 'Topic reply', undefined, { threadId: '4242' });
    assert.equal(
      sentBodies.at(-1)?.message_thread_id,
      4242,
      'Telegram sendText must forward numeric message_thread_id',
    );

    // 2. Surrogate-pair emoji + fenced code block across 3800-char boundary
    sentBodies.length = 0;
    const longCodeBody = `\`\`\`ts\n${'const rocket = "🚀"; // padding line\n'.repeat(130)}\`\`\``;
    await driver.sendText('-100123456', longCodeBody);
    assert.ok(sentBodies.length >= 2, 'long Telegram text must split into multiple chunks');
    for (const body of sentBodies) {
      const text = String(body.text ?? '');
      // Verify zero lone UTF-16 surrogates
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text),
        false,
        'chunk must never split a UTF-16 surrogate pair',
      );
      // Every chunk inside a fenced block must have balanced opening/closing ``` fences
      const fenceCount = (text.match(/^```/gm) ?? []).length;
      assert.equal(fenceCount % 2, 0, `fenced code chunk must have balanced fences, got ${fenceCount}`);
    }
  } finally {
    await driver.stop();
  }
});

test('DiscordChannelDriver chunks messages > 2000 chars instead of silently truncating', async () => {
  const sentContents: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/users/@me')) {
      return new Response(JSON.stringify({ id: 'bot-1', username: 'TideHand' }));
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
    sentContents.push(body.content ?? '');
    return new Response(JSON.stringify({ id: `msg-${sentContents.length}` }));
  };

  const driver = new DiscordChannelDriver('ch-discord-1', { fetchImpl: fakeFetch });
  await driver.start(
    { botToken: 'discord-token' },
    {},
    {
      onStatus: () => {},
      onMessage: () => {},
      onAction: () => {},
    },
  );
  try {
    const longMessage = `${'A'.repeat(1600)}\n\n${'B'.repeat(900)} TAIL_MARKER_END`;
    await driver.sendText('chan-1', longMessage);

    assert.ok(sentContents.length >= 2, `Discord must send multiple chunks, got ${sentContents.length}`);
    for (const content of sentContents) {
      assert.ok(content.length <= 2000, 'each Discord chunk must fit within Discord 2000-char limit');
    }
    assert.ok(
      sentContents.join('\n').includes('TAIL_MARKER_END'),
      'Discord must deliver the tail instead of silently truncating at 2000 chars',
    );
  } finally {
    await driver.stop();
  }
});

test('evaluateCheckScriptGuard skips leading Node warnings in stderr and extracts real error', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'tidehand-check-script-stderr-'));
  try {
    mkdirSync(join(workspaceDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(workspaceDir, 'scripts', 'warn-then-fail.mjs'),
      `
process.stderr.write('(node:12345) [DEP0040] DeprecationWarning: The punycode module is deprecated. Please use a userland alternative instead.\\n');
process.stderr.write('(Use \`node --trace-deprecation ...\` to show where the warning was created)\\n');
process.stderr.write('(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time across versions.\\n');
process.stderr.write('(Use \`node --trace-warnings ...\` to show where the warning was created)\\n');
process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/missing-dep.mjs' imported from /workspace/scripts/warn-then-fail.mjs\\n");
process.exit(1);
`,
      'utf8',
    );

    const res = await evaluateCheckScriptGuard({
      workspacePath: workspaceDir,
      script: 'warn-then-fail.mjs',
      scheduleId: 'sched-err-1',
      botId: 'bot-err-1',
    });

    assert.equal(res.reason, 'check_script_error');
    assert.match(
      res.diagnostic ?? '',
      /ERR_MODULE_NOT_FOUND/,
      `diagnostic must surface real ERR_MODULE_NOT_FOUND instead of truncating to leading warnings; got: ${res.diagnostic}`,
    );
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('M4: parseChannelDmPurposeRef rejects empty chatId (colonIdx === 0), Feishu sendApprovalCard forwards threadId, and channels.delete cleans orphan thread roots', async () => {
  // 1. colonIdx === 0 guard
  assert.equal(
    parseChannelDmPurposeRef('channel:ch-feishu-1:dm::omt_topic_only'),
    undefined,
    'malformed purposeRef with empty chatId (:threadId) must be rejected',
  );

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-m4-channels-'));
  const store = openWorkspace(dir);
  try {
    // 2. Feishu sendApprovalCard forwards threadId into reply(reply_in_thread: true)
    const replyCalls: Array<{
      path?: { message_id?: string };
      data?: { msg_type?: string; reply_in_thread?: boolean };
    }> = [];
    const createCalls: unknown[] = [];
    const fakeClient = {
      request: async () => ({ code: 0, bot: { open_id: 'ou_bot', app_name: 'TideHand' } }),
      im: {
        v1: {
          message: {
            reply: async (req: {
              path?: { message_id?: string };
              data?: { msg_type?: string; reply_in_thread?: boolean };
            }) => {
              replyCalls.push(req);
              return { data: { message_id: 'om_card_reply_1' } };
            },
            create: async (req: unknown) => {
              createCalls.push(req);
              return { data: { message_id: 'om_card_create_1' } };
            },
          },
        },
      },
    } as unknown as Lark.Client;
    const fakeWs = { start: async () => {}, close: () => {} } as unknown as Lark.WSClient;

    store.put(STORE_TABLES.channel_thread_roots, {
      id: 'ch-feishu-m4:omt_dm_topic_7',
      channelId: 'ch-feishu-m4',
      threadId: 'omt_dm_topic_7',
      rootMessageId: 'om_dm_root_7',
      updatedAt: Date.now(),
    });
    store.put(STORE_TABLES.channel_thread_roots, {
      id: 'ch-other:omt_other_1',
      channelId: 'ch-other',
      threadId: 'omt_other_1',
      rootMessageId: 'om_other_root',
      updatedAt: Date.now(),
    });

    const driver = new FeishuChannelDriver('ch-feishu-m4', {
      clientFactory: () => fakeClient,
      wsClientFactory: () => fakeWs,
      store,
    });
    await driver.start(
      { appId: 'cli_m4', appSecret: 'sec_m4' },
      {},
      { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
    );
    try {
      const sent = await driver.sendApprovalCard(
        'oc_owner_dm',
        {
          attentionId: 'att-m4-1',
          title: 'Run shell',
          summary: 'ls -la',
          executorName: 'Ops Bot',
        },
        { threadId: 'omt_dm_topic_7' },
      );
      assert.equal(sent.messageId, 'om_card_reply_1');
      assert.equal(createCalls.length, 0, 'threaded approval card must reply in-thread instead of top-level create');
      assert.equal(replyCalls.length, 1);
      assert.equal(replyCalls[0]?.path?.message_id, 'om_dm_root_7');
      assert.equal(replyCalls[0]?.data?.msg_type, 'interactive');
      assert.equal(replyCalls[0]?.data?.reply_in_thread, true);
    } finally {
      await driver.stop();
    }

    // 3. channels.delete cleans orphan channel_thread_roots for deleted channel only
    const secretMap = new Map<string, string>([
      ['sec-ref-m4', JSON.stringify({ appId: 'cli_m4', appSecret: 'sec_m4' })],
    ]);
    store.put(STORE_TABLES.channels, {
      id: 'ch-feishu-m4',
      version: 1,
      platform: 'feishu',
      name: 'Feishu M4',
      enabled: false,
      status: 'offline',
      allowedUsers: [],
      groupPolicy: 'mention_only',
      pushSchedules: false,
      pushFollowUps: false,
      secretRef: 'sec-ref-m4',
      secretNames: ['appId', 'appSecret'],
      updatedAt: Date.now(),
    });
    const channels = createChannels(
      store,
      { get: () => undefined, wait: async () => ({}) as Run, cancel: () => {} } as unknown as Parameters<
        typeof createChannels
      >[1],
      {
        get: async (k) => secretMap.get(k),
        set: async (k, v) => {
          secretMap.set(k, v);
        },
        remove: async (k) => {
          secretMap.delete(k);
        },
      },
      {
        submitBotMessage: () => ({ runId: 'r', sessionId: 's', messageId: 'm' }),
        respondAttention: () => {},
        getAttention: () => undefined,
      },
    );
    await channels.handlers['channels.delete']!({ id: 'ch-feishu-m4', expectedVersion: 1 });
    const remainingRoots = store.list<{ id: string; channelId: string }>(STORE_TABLES.channel_thread_roots);
    assert.deepEqual(
      remainingRoots.map((r) => r.id),
      ['ch-other:omt_other_1'],
      'channels.delete must purge channel_thread_roots belonging to the deleted channel only',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Minor: chunkChannelText enforces small maxChars, preserves code indent on hard cuts, and caps JSON-escaped bytes for Feishu', async () => {
  // 1. Small maxChars guard
  const smallChunks = chunkChannelText('abcdefghijklmnopqrstuvwxyz0123456789', { maxChars: 12 });
  assert.ok(smallChunks.length >= 3);
  for (const chunk of smallChunks) {
    assert.ok(chunk.length <= 12, `chunk exceeded maxChars=12: len=${chunk.length}`);
  }

  // 2. Hard cut preserves code indentation inside fenced blocks
  const indentedCode = `\`\`\`ts\n    const a = "${'x'.repeat(40)}";\n        const b = "${'y'.repeat(40)}";\n\`\`\``;
  const codeChunks = chunkChannelText(indentedCode, { maxChars: 60 });
  assert.ok(codeChunks.length >= 2);
  assert.ok(
    codeChunks.some((c) => c.includes('\n        const b')),
    'code chunking must preserve leading 8-space indentation on subsequent lines',
  );

  // 3. Feishu JSON escaping byte cap: 20_000 quotes (`"`) is 20 KB raw UTF-8 but 40 KB when JSON-escaped!
  const sentPayloads: string[] = [];
  const fakeClient = {
    request: async () => ({ code: 0, bot: { open_id: 'ou_bot', app_name: 'TideHand' } }),
    im: {
      v1: {
        message: {
          create: async (req: { data?: { content?: string } }) => {
            sentPayloads.push(req.data?.content ?? '');
            return { data: { message_id: `om_${sentPayloads.length}` } };
          },
        },
      },
    },
  } as unknown as Lark.Client;
  const fakeWs = { start: async () => {}, close: () => {} } as unknown as Lark.WSClient;
  const feishu = new FeishuChannelDriver('ch-feishu-json', {
    clientFactory: () => fakeClient,
    wsClientFactory: () => fakeWs,
  });
  await feishu.start(
    { appId: 'cli_j', appSecret: 'sec_j' },
    {},
    { onStatus: () => {}, onMessage: () => {}, onAction: () => {} },
  );
  try {
    await feishu.sendText('oc_chat_1', '"'.repeat(20_000));
    assert.ok(sentPayloads.length >= 2, '20k escaped quotes must split into multiple Feishu messages');
    for (const content of sentPayloads) {
      assert.ok(
        Buffer.byteLength(content, 'utf8') <= 24 * 1024,
        `serialized Feishu JSON payload exceeded 24 KiB: ${Buffer.byteLength(content, 'utf8')}`,
      );
    }
  } finally {
    await feishu.stop();
  }
});

test('Minor: evaluateCheckScriptGuard retains trailing stderr bytes when > 16 KiB of warnings precede the real error', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'tidehand-check-script-tail-stderr-'));
  try {
    mkdirSync(join(workspaceDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(workspaceDir, 'scripts', 'huge-warn-then-fail.mjs'),
      `
for (let i = 0; i < 400; i += 1) {
  process.stderr.write('(node:999) Warning: noisy repeated warning padding line #' + i + ' ' + 'w'.repeat(40) + '\\n');
}
process.stderr.write('TypeError: TAIL_SENTINEL_CRASH_9981 cannot read property foo of undefined\\n');
process.exitCode = 1;
`,
      'utf8',
    );
    const res = await evaluateCheckScriptGuard({
      workspacePath: workspaceDir,
      script: 'huge-warn-then-fail.mjs',
      scheduleId: 'sched-tail-1',
      botId: 'bot-tail-1',
    });
    assert.equal(res.reason, 'check_script_error');
    assert.match(
      res.diagnostic ?? '',
      /TAIL_SENTINEL_CRASH_9981/,
      `rolling stderr tail buffer must preserve error after >16 KiB of warnings; got: ${res.diagnostic}`,
    );
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});
