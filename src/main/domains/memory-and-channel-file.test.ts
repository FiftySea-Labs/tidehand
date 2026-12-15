import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createChannelOutboundBridge } from '../channels/outbound-bridge';
import type { ChannelDriver, ChannelRecord } from '../channels/types';
import { openWorkspace } from '../storage/sqlite';
import {
  CHANNEL_OUTBOUND_TOOL_NAMES,
  CHANNEL_SEND_FILE_SPEC,
  executeChannelOutboundTool,
  type ChannelBridge,
  type ChannelOutboundTarget,
} from './channel-outbound-tools';
import { createMemoryCuration } from './memory-curation';

test('P1-13c: memory-curation tick isolates enqueueCurationRun throws per BOT with backoff and continues to other BOTs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-mem-curation-iso-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    let nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    store.put(STORE_TABLES.bots, { id: 'bot-a', name: 'Bot A', version: 1, archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot-b', name: 'Bot B', version: 1, archived: false });

    // Seed enough editable memories for both BOTs to be Stage-B eligible
    for (const botId of ['bot-a', 'bot-b']) {
      for (let i = 1; i <= 15; i += 1) {
        store.put(STORE_TABLES.memories, {
          id: `${botId}-m-${i}`,
          version: 1,
          botId,
          text: `Memory fact ${i} for ${botId}`,
          tier: 'searchable',
          enabled: true,
          createdAt: nowMs - 86_400_000,
          updatedAt: nowMs - 86_400_000,
        });
      }
      store.put('memory_curation_state', {
        id: botId,
        botId,
        version: 1,
        enabled: true,
        cadence: 'daily',
        lastCuratedEpoch: 0,
        consecutiveFailures: 0,
        updatedAt: nowMs - 7 * 86_400_000,
      });
    }

    const startedBots: string[] = [];
    const curation = createMemoryCuration(
      store,
      {
        list: () => [],
        start: (req: { executor: { id: string } }) => {
          if (req.executor.id === 'bot-a') {
            throw new Error('simulated enqueue failure for bot-a');
          }
          startedBots.push(req.executor.id);
          return {
            id: `run-${req.executor.id}`,
            version: 1,
            status: 'queued',
            createdAt: nowMs,
            updatedAt: nowMs,
            request: req,
          } as unknown as Run;
        },
      } as never,
      {
        get: (id: string) => store.get(STORE_TABLES.bots, id),
        active: (id: string) => store.get(STORE_TABLES.bots, id),
      } as never,
      {
        applyCurationMutation: () => {},
        snapshot: () => ({ epoch: 5, essentialBytes: 5_000 }),
      } as never,
      { now: () => nowMs },
    );

    // Must not throw, and must still enqueue bot-b!
    const result = curation.tick(nowMs);
    assert.deepEqual(result.queuedBotIds, ['bot-b'], 'tick() must isolate bot-a failure and continue curating bot-b');
    assert.deepEqual(startedBots, ['bot-b']);

    // Verify per-BOT failure backoff is recorded in memory_curation_state
    const stateA = curation.handlers['memory.curationSettings']!({ botId: 'bot-a' }) as {
      consecutiveFailures: number;
      backoffUntil?: number;
    };
    assert.equal(stateA.consecutiveFailures, 1);
    assert.ok(typeof stateA.backoffUntil === 'number' && stateA.backoffUntil > nowMs);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-14: channel_list_targets exposes per-target capabilities and channel_send_file enforces path/symlink/size/approval checks', async () => {
  assert.ok(
    CHANNEL_OUTBOUND_TOOL_NAMES.has('channel_send_file'),
    'CHANNEL_OUTBOUND_TOOL_NAMES must include channel_send_file',
  );

  const dir = mkdtempSync(join(tmpdir(), 'th-ch-send-file-'));
  const store = openWorkspace(join(dir, 'store'));
  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const reportFile = join(ws, 'report.pdf');
  writeFileSync(reportFile, Buffer.from('%PDF-1.4 sample report'));
  const secretFile = join(ws, '.env');
  writeFileSync(secretFile, 'API_KEY=secret123\n');
  const outsideFile = join(dir, 'outside.txt');
  writeFileSync(outsideFile, 'outside workspace');
  const escapeLink = join(ws, 'escape.txt');
  symlinkSync(outsideFile, escapeLink);

  store.put(STORE_TABLES.bots, {
    id: 'bot-1',
    version: 1,
    name: 'Bot 1',
    workspacePath: ws,
    permissionPolicy: 'workspace_auto',
  });

  const sentFiles: Array<{ channelId: string; chatId: string; fileName: string; size: number }> = [];
  const targets: ChannelOutboundTarget[] = [
    {
      channelId: 'ch-feishu',
      channelName: 'Work Feishu',
      platform: 'feishu',
      status: 'connected',
      chatId: 'oc_owner_dm',
      chatType: 'owner_dm',
      label: 'Work Feishu · Owner DM',
      pushSchedules: false,
    },
  ];
  const bridge: ChannelBridge & {
    sendFile?: (params: {
      channelId: string;
      chatId: string;
      bytes: Buffer;
      fileName: string;
      mimeType?: string;
      kind?: 'image' | 'file';
      caption?: string;
      runId?: string;
    }) => Promise<{ delivered: boolean; messageId?: string; channelId: string; chatId: string }>;
  } = {
    listTargets: () => targets,
    sendText: async (params) => ({ delivered: true, channelId: params.channelId, chatId: params.chatId }),
    sendFile: async (params) => {
      sentFiles.push({
        channelId: params.channelId,
        chatId: params.chatId,
        fileName: params.fileName,
        size: params.bytes.length,
      });
      return { delivered: true, messageId: 'msg-file-1', channelId: params.channelId, chatId: params.chatId };
    },
  };

  const execution: Execution = {
    run: {
      id: 'run-ch-file',
      version: 1,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        trigger: 'bot_message',
        prompt: 'send report to feishu',
      },
    },
    prepared: {
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
      messages: [],
      metadata: { workspacePath: ws },
    },
    signal: new AbortController().signal,
  } as unknown as Execution;

  try {
    // 1. channel_list_targets includes per-target capabilities
    const listRes = (await executeChannelOutboundTool({
      store,
      execution,
      name: 'channel_list_targets',
      input: {},
      intent: () => {},
      channelBridge: bridge,
      approve: async () => {},
    })) as {
      targets: Array<{ capabilities?: { supportsMedia: boolean; supportsThread: boolean; maxTextChars: number } }>;
    };
    assert.ok(listRes.targets[0]?.capabilities, 'channel_list_targets must include capabilities on each target');
    assert.equal(listRes.targets[0]!.capabilities!.supportsMedia, true);
    assert.equal(listRes.targets[0]!.capabilities!.supportsThread, true);
    assert.ok(listRes.targets[0]!.capabilities!.maxTextChars > 0);

    // 2. Sensitive path (.env) must be blocked before approval
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution,
          name: 'channel_send_file',
          input: { channelId: 'ch-feishu', chatId: 'oc_owner_dm', path: '.env' },
          intent: () => {},
          channelBridge: bridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 3. Symlink escaping workspace must be blocked
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution,
          name: 'channel_send_file',
          input: { channelId: 'ch-feishu', chatId: 'oc_owner_dm', path: 'escape.txt' },
          intent: () => {},
          channelBridge: bridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError,
    );

    // 4. Valid workspace file requires L2 approval and delivers via bridge.sendFile
    let approved = false;
    const delivered = await executeChannelOutboundTool({
      store,
      execution,
      name: 'channel_send_file',
      input: { channelId: 'ch-feishu', chatId: 'oc_owner_dm', path: 'report.pdf', caption: 'Monthly report' },
      intent: () => {},
      channelBridge: bridge,
      approve: async (toolName) => {
        assert.equal(toolName, 'channel_send_file');
        approved = true;
      },
    });
    assert.equal(approved, true, 'interactive channel_send_file must require L2 confirmation');
    assert.equal(delivered.delivered, true);
    assert.equal(sentFiles.length, 1);
    assert.equal(sentFiles[0]!.fileName, 'report.pdf');
    assert.match(CHANNEL_SEND_FILE_SPEC.description, /Telegram/i, 'CHANNEL_SEND_FILE_SPEC must mention Telegram');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR Blocking 1: channel_send_file closes TOCTOU, rejects FIFO/native group/unattended triggers, requires approval on external groups in trusted mode, and forwards threadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-ch-file-cr-'));
  const store = openWorkspace(join(dir, 'store'));
  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const safeFile = join(ws, 'summary.txt');
  writeFileSync(safeFile, 'safe content');
  const outsideSecret = join(dir, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET_VALUE');

  store.put(STORE_TABLES.bots, {
    id: 'bot-1',
    version: 1,
    name: 'Bot 1',
    workspacePath: ws,
    permissionPolicy: 'trusted',
  });

  const channelRec: ChannelRecord = {
    id: 'ch-tg',
    version: 1,
    platform: 'telegram',
    name: 'Work Telegram',
    enabled: true,
    status: 'connected',
    defaultBotId: 'bot-1',
    ownerUserId: 'u-owner',
    ownerDmChatId: 'chat-owner-dm',
    allowedUsers: [],
    groupPolicy: 'mention_only',
    groupBotOverrides: { 'chat-ext-group': 'bot-1' },
    pushSchedules: true,
    pushSchedulesScope: 'broadcast_default_bot',
    pushFollowUps: false,
    secretNames: [],
    updatedAt: Date.now(),
  };
  store.put(STORE_TABLES.channels, channelRec);

  const mediaCalls: Array<{ chatId: string; threadId?: string; fileName: string }> = [];
  const textCalls: Array<{ chatId: string; threadId?: string; text: string }> = [];
  const fakeDriver: ChannelDriver = {
    start: async () => ({}),
    stop: async () => {},
    sendText: async (chatId, text, _replyTo, opts) => {
      textCalls.push({ chatId, threadId: opts?.threadId, text });
      return { messageId: 'txt-1' };
    },
    sendMedia: async (chatId, media, opts) => {
      mediaCalls.push({ chatId, threadId: opts?.threadId, fileName: media.fileName });
      return { messageId: 'med-1' };
    },
    sendApprovalCard: async () => ({}),
  };

  const bridge = createChannelOutboundBridge({
    store,
    table: STORE_TABLES.channels,
    deliveriesTable: STORE_TABLES.channel_outbound_deliveries,
    liveDrivers: new Map([[channelRec.id, fakeDriver]]),
    getChannel: (cid) => {
      const rec = store.get<ChannelRecord>(STORE_TABLES.channels, cid);
      if (!rec) throw new HostError('CHANNEL_NOT_FOUND');
      return rec;
    },
    redactForChannel: (_cid, text) => text,
  });

  const makeExec = (overrides: Record<string, unknown> = {}): Execution =>
    ({
      run: {
        id: 'run-cr-1',
        version: 1,
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
          trigger: 'bot_message',
          ...overrides,
        },
      },
      prepared: {
        selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
        messages: [],
        metadata: { workspacePath: ws },
      },
      signal: new AbortController().signal,
    }) as unknown as Execution;

  try {
    // 1. Native multi-BOT group chat must explicitly reject channel_send_file
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution: makeExec({ trigger: 'group_message', target: { groupChatId: 'gc-1', groupSessionId: 'gs-1' } }),
          name: 'channel_send_file',
          input: { channelId: 'ch-tg', chatId: 'chat-owner-dm', path: 'summary.txt' },
          intent: () => {},
          channelBridge: bridge,
          approve: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 2. Unattended triggers (webhook, watcher, wait_wake, origin.unattended) fail closed even if pushSchedules=true
    for (const origin of [
      { kind: 'webhook' },
      { kind: 'watcher' },
      { kind: 'wait_wake' },
      { kind: 'desktop', unattended: true },
    ]) {
      await assert.rejects(
        () =>
          executeChannelOutboundTool({
            store,
            execution: makeExec({ origin }),
            name: 'channel_send_file',
            input: { channelId: 'ch-tg', chatId: 'chat-owner-dm', path: 'summary.txt' },
            intent: () => {},
            trustedAutoApprove: true,
            channelBridge: bridge,
            approve: async () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'CHANNEL_PUSH_NOT_PERMITTED',
        `expected unattended origin ${JSON.stringify(origin)} to fail closed`,
      );
    }

    // 3. External IM group chat requires explicit approval even under trustedAutoApprove=true
    let groupApproved = false;
    await executeChannelOutboundTool({
      store,
      execution: makeExec(),
      name: 'channel_send_file',
      input: { channelId: 'ch-tg', chatId: 'chat-ext-group', path: 'summary.txt' },
      intent: () => {},
      trustedAutoApprove: true,
      channelBridge: bridge,
      approve: async () => {
        groupApproved = true;
      },
    });
    assert.equal(
      groupApproved,
      true,
      'trusted mode must NOT silently bypass approval for external IM group file sends',
    );

    // 4. TOCTOU defense: swapping file to an out-of-scope symlink DURING approve() must be caught and blocked
    const swapTarget = join(ws, 'swap.txt');
    writeFileSync(swapTarget, 'harmless preview');
    await assert.rejects(
      () =>
        executeChannelOutboundTool({
          store,
          execution: makeExec(),
          name: 'channel_send_file',
          input: { channelId: 'ch-tg', chatId: 'chat-owner-dm', path: 'swap.txt' },
          intent: () => {},
          channelBridge: bridge,
          approve: async () => {
            unlinkSync(swapTarget);
            symlinkSync(outsideSecret, swapTarget);
          },
        }),
      (err: unknown) => err instanceof HostError,
      'TOCTOU symlink swap during approval must be rejected before opening file descriptor',
    );

    // 5. ThreadId propagation end-to-end (sendMedia + companion caption sendText)
    mediaCalls.length = 0;
    textCalls.length = 0;
    await executeChannelOutboundTool({
      store,
      execution: makeExec({
        origin: {
          kind: 'channel',
          channelId: 'ch-tg',
          chatId: 'chat-owner-dm',
          chatType: 'dm',
          isOwner: true,
          threadId: '4242',
        },
      }),
      name: 'channel_send_file',
      input: { channelId: 'ch-tg', chatId: 'chat-owner-dm', path: 'summary.txt', caption: 'Thread report' },
      intent: () => {},
      trustedAutoApprove: true,
      channelBridge: bridge,
      approve: async () => {},
    });
    assert.equal(mediaCalls.length, 1);
    assert.equal(mediaCalls[0]!.threadId, '4242', 'sendMedia must receive threadId');
    assert.equal(textCalls.length, 1);
    assert.equal(textCalls[0]!.threadId, '4242', 'companion caption sendText must receive threadId');

    // 6. FIFO named pipe must fail non-blockingly without hanging on POSIX
    if (process.platform !== 'win32') {
      const fifoPath = join(ws, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      await assert.rejects(
        () =>
          executeChannelOutboundTool({
            store,
            execution: makeExec(),
            name: 'channel_send_file',
            input: { channelId: 'ch-tg', chatId: 'chat-owner-dm', path: 'pipe.fifo' },
            intent: () => {},
            trustedAutoApprove: true,
            channelBridge: bridge,
            approve: async () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_UNREADABLE',
        'FIFO named pipe must be rejected immediately as non-regular file',
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR M5 & Minor #1: memory-curation tick isolates per-BOT evaluate errors with logging and all 7 new HostError codes have en + zh-CN copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-mem-m5-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    store.put(STORE_TABLES.bots, { id: 'bot-a', name: 'Bad Eval Bot', archived: false, version: 1 });
    store.put(STORE_TABLES.bots, { id: 'bot-b', name: 'Healthy Bot', archived: false, version: 1 });
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    for (const botId of ['bot-a', 'bot-b']) {
      for (let i = 1; i <= 15; i += 1) {
        store.put(STORE_TABLES.memories, {
          id: `m-${botId}-${i}`,
          botId,
          version: 1,
          text: `Fact ${i}`,
          enabled: true,
          tier: 'searchable',
          createdAt: now - 86_400_000,
          updatedAt: now - 86_400_000,
        });
      }
      store.put('memory_curation_state', {
        id: botId,
        botId,
        version: 1,
        enabled: true,
        cadence: 'daily',
        lastCuratedEpoch: 0,
        consecutiveFailures: 0,
        updatedAt: now - 7 * 86_400_000,
      });
    }
    const logged: Array<{ stage: string; botId: string }> = [];
    const started: string[] = [];
    const curation = createMemoryCuration(
      store,
      {
        start: (req: { executor: { id: string } }) => {
          started.push(req.executor.id);
          return { id: `run-${req.executor.id}` };
        },
        list: () => [],
      } as never,
      {
        active: (botId: string) => ({ id: botId, name: botId }),
      } as never,
      {
        snapshot: (botId: string) => {
          if (botId === 'bot-a') throw new Error('corrupted snapshot for bot-a');
          return { epoch: 5, items: [], essentialBytes: 5_000 };
        },
      } as never,
      {
        now: () => now,
        onError: (stage, botId) => logged.push({ stage, botId }),
      },
    );

    const tickRes = curation.tick(now);
    assert.deepEqual(tickRes.queuedBotIds, ['bot-b'], 'error in bot-a evaluation must not abort bot-b curation');
    assert.deepEqual(started, ['bot-b']);
    assert.ok(
      logged.some((entry) => entry.stage === 'evaluate' && entry.botId === 'bot-a'),
      'evaluate error must be logged via structured error reporter',
    );

    // Minor #1: Verify all 7 new HostError codes produce dedicated (non-fallback) messages in en & zh-CN
    const newCodes = [
      'WORKTREE_LOCKED',
      'GIT_INDEX_LOCKED',
      'GIT_HEAD_LOCKED',
      'MACOS_HEADLESS_CHROME_BLOCKED',
      'SKILL_OVERWRITE_REQUIRED',
      'MODEL_IMAGES_UNSUPPORTED',
      'CHANNEL_MEDIA_UNSUPPORTED',
    ] as const;
    for (const code of newCodes) {
      const en = formatHostError(new HostError(code), 'en');
      const zh = formatHostError(new HostError(code), 'zh-CN');
      assert.equal(en.code, code);
      assert.equal(zh.code, code);
      assert.ok(
        en.message.length > 10 && en.message !== 'Something went wrong. Try again.',
        `missing en copy for ${code}`,
      );
      assert.ok(zh.message.length > 4 && zh.message !== '操作未完成，请重试。', `missing zh-CN copy for ${code}`);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
