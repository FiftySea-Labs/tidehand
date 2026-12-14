import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import {
  CHANNEL_OUTBOUND_TOOL_NAMES,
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
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
