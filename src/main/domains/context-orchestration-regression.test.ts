import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMentionToken } from '@tidehand/composer-kit';
import {
  HostError,
  type Execution,
  type Item,
  type PromptMessage,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { computeHarnessSessionKey } from '../context/session-keys';
import { dispatch } from '../models/dispatch';
import { TABLE } from '../models/routes';
import type { Connection, Kind, Model, OwnedSession, Runtime, Secrets } from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function createMemRuns(store: Store): Runs {
  let seqTs = Date.now();
  return {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'running',
          lastSeq: 0,
          createdAt: ++seqTs,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      const prev = store.get<Run>('runs', id);
      if (!prev) throw new HostError('RUN_NOT_FOUND');
      return store.put<Run>('runs', { ...prev, status: 'cancelled' });
    },
  };
}

const dummySecrets: Secrets = {
  async get() {
    return JSON.stringify({ apiKey: 'sk-test-key' });
  },
  async set() {},
  async remove() {},
};

function makeStubRuntimes(piRuntime: Runtime): Record<Kind, Runtime> {
  const unused: Runtime = {
    tools: true,
    async run() {
      throw new Error('unused');
    },
  };
  return {
    pi: piRuntime,
    codex: unused,
    claude: unused,
    opencode: unused,
    antigravity: unused,
    'acp-plugin': unused,
  };
}

test('T4-CACHE-04: @file mention resolves before Pre-Turn budget trimming in 1:1 BOT and matches deliveredUserContent byte-for-byte in Group Chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-cache-04-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  // Create a ~12 KB referenced file (fits inside group 16 KB deliveredUserContent cap, large enough to impact small context windows).
  const largeFileBody = Array.from({ length: 240 }, (_, i) => `export const line_${i} = "${'x'.repeat(36)}";`).join(
    '\n',
  );
  writeFileSync(join(wsDir, 'src', 'big.ts'), largeFileBody, 'utf8');

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runs = createMemRuns(store);
  const aclStore = createRemoteAclStore(store);
  let preTurnCompactionCalled = 0;
  const domains = createDomains(store, runs, undefined, undefined, {
    root: dataDir,
    aclStore,
  });
  domains.bindRuntimePorts({
    compactionSummarizer: async () => {
      preTurnCompactionCalled += 1;
      return 'Pre-turn compacted summary triggered because referenced-context pushed turn over 80% threshold.';
    },
  });

  try {
    // Configure a tight 4,096-token model window so a ~12 KB @file mention (~3,000+ tokens) triggers Pre-Turn compaction.
    store.put(TABLE.connection, {
      id: 'conn-small',
      version: 1,
      name: 'Small Window API',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      presetId: 'openai-api',
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put(TABLE.model, {
      id: 'm-small',
      connectionId: 'conn-small',
      identityEpoch: 1,
      modelId: 'small-4k',
      modelKey: 'small-4k',
      name: 'Small 4K',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 4_096,
    });

    const bot = (await domains.handlers['bots.save']({
      name: 'Budget Bot',
      role: 'Engineer',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: 'conn-small', modelId: 'small-4k' },
    })) as { id: string };
    const sess = (await domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Mention Budget',
    })) as { id: string };

    // Seed 3 completed turns (6 messages) so Pre-Turn guard has >= 6 messages.
    for (let i = 1; i <= 3; i += 1) {
      const s = (await domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: sess.id,
        requestId: `req-hist-${i}`,
        text: `Short question ${i}`,
      })) as { runId: string };
      const r = runs.get(s.runId)!;
      const p = await domains.prepare(r);
      domains.settle(store.put<Run>('runs', { ...r, status: 'succeeded', text: `Short answer ${i}` }), p);
    }
    assert.equal(preTurnCompactionCalled, 0, 'small turns should not trigger pre-turn compaction');

    // Now send a turn referencing the ~12 KB file via @file token.
    const bigMentionSend = (await domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'req-big-mention',
      text: `Please review ${formatMentionToken('file', 'src/big.ts', 'big.ts')}`,
    })) as { runId: string };
    const bigRun = runs.get(bigMentionSend.runId)!;
    const bigPrepared = await domains.prepare(bigRun);

    assert.ok(
      preTurnCompactionCalled >= 1,
      'Pre-Turn 80% budget guard must count <referenced-context> before bots.prepare runs',
    );
    const lastUser1on1 = bigPrepared.messages[bigPrepared.messages.length - 1]!.content;
    assert.match(lastUser1on1, /<referenced-context>/u);
    assert.match(lastUser1on1, /export const line_0/u);

    // Part B: Group chat with @file mention -> metadata.deliveredUserContent MUST match messages[last].content byte-for-byte!
    const peerBot = (await domains.handlers['bots.save']({
      name: 'Peer Bot',
      role: 'Reviewer',
      workspacePath: wsDir,
    })) as { id: string };
    const gc = (await domains.handlers['groupChats.save']({
      name: 'Mention Sync Room',
      memberBotIds: [bot.id, peerBot.id],
      leadBotId: bot.id,
    })) as { id: string };
    const grpSent = (await domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      requestId: 'req-grp-mention-1',
      text: `Inspect ${formatMentionToken('file', 'src/big.ts', 'big.ts')}`,
    })) as { groupSessionId: string; runIds: string[] };
    const grpRun = runs.get(grpSent.runIds[0]!)!;
    const grpPrepared = await domains.prepare(grpRun);
    const grpLastUser = grpPrepared.messages[grpPrepared.messages.length - 1]!.content;
    assert.match(grpLastUser, /<referenced-context>/u);
    assert.equal(
      grpPrepared.metadata?.deliveredUserContent,
      grpLastUser,
      'Group chat deliveredUserContent snapshot must match messages[last].content byte-for-byte',
    );
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-DISP-01: Turn 2 plain-text follow-up after Turn 1 image sets metadata.hasImages=true and routes to vision model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-disp-01-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runs = createMemRuns(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runs, undefined, undefined, { root: dir, aclStore });
  try {
    const connText: Connection = {
      id: 'conn-text-only',
      version: 1,
      name: 'Text Only',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      presetId: 'deepseek-api',
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const connVision: Connection = {
      id: 'conn-vision',
      version: 1,
      name: 'Vision Capable',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      presetId: 'openai-api',
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const modelText: Model = {
      id: 'm-text',
      connectionId: connText.id,
      identityEpoch: 1,
      modelId: 'text-only-model',
      modelKey: 'text-only-model',
      name: 'Text Only',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: false,
      efforts: [],
      contextWindow: 128_000,
    };
    const modelVision: Model = {
      id: 'm-vision',
      connectionId: connVision.id,
      identityEpoch: 1,
      modelId: 'vision-model',
      modelKey: 'vision-model',
      name: 'Vision Model',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: true,
      overrides: { images: true },
      efforts: [],
      contextWindow: 128_000,
    };
    store.put(TABLE.connection, connText);
    store.put(TABLE.connection, connVision);
    store.put(TABLE.model, modelText);
    store.put(TABLE.model, modelVision);
    store.put(TABLE.route, {
      id: 'route-prefer-img',
      kind: 'modelRoute',
      version: 1,
      name: 'Prefer Vision Route',
      enabled: true,
      automatic: false,
      autoFallback: true,
      strategy: 'priority',
      preferImages: true,
      candidates: [
        { connectionId: connText.id, modelId: modelText.modelId, enabled: true },
        { connectionId: connVision.id, modelId: modelVision.modelId, enabled: true },
      ],
    });

    const bot = (await domains.handlers['bots.save']({
      name: 'Vision Bot',
      role: 'Analyst',
      selection: { kind: 'modelRoute', routeId: 'route-prefer-img' },
    })) as { id: string };
    const sess = (await domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Image Followup',
    })) as { id: string };

    // Turn 1: Upload image attachment and complete turn.
    const pngBase64 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    ).toString('base64');
    const imgAtt = (await domains.handlers['attachments.stageFromData']({
      botId: bot.id,
      name: 'chart.png',
      mimeType: 'image/png',
      base64: pngBase64,
    })) as { id: string };

    const t1 = (await domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'req-img-t1',
      text: 'Here is a chart.',
      attachmentIds: [imgAtt.id],
    })) as { runId: string };
    const run1 = runs.get(t1.runId)!;
    const prep1 = await domains.prepare(run1);
    assert.equal(prep1.metadata?.hasImages, true);
    domains.settle(store.put<Run>('runs', { ...run1, status: 'succeeded', text: 'I see the chart.' }), prep1);

    // Turn 2: Pure text follow-up referencing the image from Turn 1.
    const t2 = (await domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'req-img-t2',
      text: 'What is written on the second line of that chart?',
    })) as { runId: string };
    const run2 = runs.get(t2.runId)!;
    const prep2 = await domains.prepare(run2);
    assert.equal(
      prep2.metadata?.hasImages,
      true,
      'Historical image parts in coalescedHistory must set metadata.hasImages=true',
    );

    // Dispatch under preferImages route -> MUST pick vision-model rather than text-only-model!
    let pickedModelId: string | undefined;
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        pickedModelId = input.modelId;
        input.sent();
        input.accepted();
        return { text: 'Second line says Revenue.' };
      },
    };
    const exec: Execution = {
      run: run2,
      prepared: prep2,
      signal: new AbortController().signal,
      attempt: () => 'att-img',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };
    await dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec);
    assert.equal(pickedModelId, 'vision-model');
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-DISP-02: coalesced consecutive user turns keep 1:1 historyIdGroups alignment so restrictHistory retains post-floor history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-disp-02-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runs = createMemRuns(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runs, undefined, undefined, { root: dir, aclStore });
  try {
    const conn: Connection = {
      id: 'conn-restrict',
      version: 1,
      name: 'API',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      authMode: 'api-key',
      presetId: 'openai-api',
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const model: Model = {
      id: 'm-restrict',
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'gpt-4o',
      modelKey: 'gpt-4o',
      name: 'GPT-4o',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    };
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    const bot = (await domains.handlers['bots.save']({
      name: 'Coalesce Bot',
      role: 'Assistant',
      selection: { kind: 'direct', connectionId: conn.id, modelId: model.modelId },
    })) as { id: string };
    const sess = (await domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Coalesced History',
    })) as { id: string };

    // Manually seed messages with 2 consecutive answered user messages followed by an assistant reply,
    // plus an earlier pre-floor turn that must be excluded.
    const now = Date.now();
    store.put('messages', {
      id: 'm1',
      botId: bot.id,
      sessionId: sess.id,
      seq: 1,
      role: 'user',
      text: 'Pre-floor secret',
      createdAt: now - 50,
    });
    store.put('messages', {
      id: 'm2',
      botId: bot.id,
      sessionId: sess.id,
      seq: 2,
      role: 'assistant',
      text: 'Pre-floor reply',
      userMessageId: 'm1',
      createdAt: now - 40,
    });
    // Two consecutive user messages (e.g. steered user turn) after historyFloor = 3:
    store.put('messages', {
      id: 'm3',
      botId: bot.id,
      sessionId: sess.id,
      seq: 3,
      role: 'user',
      text: 'Post-floor part A',
      createdAt: now - 30,
    });
    store.put('messages', {
      id: 'm4',
      botId: bot.id,
      sessionId: sess.id,
      seq: 4,
      role: 'user',
      text: 'Post-floor part B',
      createdAt: now - 20,
    });
    store.put('messages', {
      id: 'm5',
      botId: bot.id,
      sessionId: sess.id,
      seq: 5,
      role: 'assistant',
      text: 'Post-floor combined reply',
      userMessageId: 'm3',
      createdAt: now - 10,
    });
    store.put('messages', {
      id: 'm5b',
      botId: bot.id,
      sessionId: sess.id,
      seq: 6,
      role: 'assistant',
      text: 'Post-floor followup',
      userMessageId: 'm4',
      createdAt: now - 5,
    });
    // Advance session nextSeq past seeded messages.
    const sessRow = store.get<Item & { nextSeq: number }>('bot_sessions', sess.id)!;
    store.put('bot_sessions', { ...sessRow, nextSeq: 7, completedSeq: 6 });

    // Seed OwnedSession with restrictHistory = true and historyFloor = 3 on same connection.
    const harnessKey = computeHarnessSessionKey(bot.id, sess.id);
    store.put<OwnedSession>(TABLE.session, {
      id: harnessKey,
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: model.modelId,
      fingerprint: 'old-fp',
      handle: 'h-r',
      restrictHistory: true,
      historyFloor: 3,
    });

    const sent = (await domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'req-coalesce-next',
      text: 'Current question after coalesced history',
    })) as { runId: string };
    const run = runs.get(sent.runId)!;
    const prep = await domains.prepare(run);

    const priorMsgs = prep.messages.filter((m) => m.role !== 'system').slice(0, -1);
    const idGroups = prep.metadata?.historyIdGroups as string[][];
    assert.ok(Array.isArray(idGroups));
    assert.equal(priorMsgs.length, idGroups.length, 'historyIdGroups must align 1:1 with coalescedHistory');
    const historyIds = prep.metadata?.historyIds as string[] | undefined;
    assert.ok(Array.isArray(historyIds));
    assert.equal(historyIds.length, priorMsgs.length);

    let sentToModel: PromptMessage[] = [];
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        sentToModel = input.messages;
        input.sent();
        input.accepted();
        return { text: 'OK' };
      },
    };
    const exec: Execution = {
      run,
      prepared: prep,
      signal: new AbortController().signal,
      attempt: () => 'att-coal',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };
    await dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec);

    const joined = sentToModel.map((m) => m.content).join('\n');
    assert.equal(joined.includes('Pre-floor secret'), false, 'history before floor must stay excluded');
    assert.ok(joined.includes('Post-floor part A'), 'coalesced post-floor user history must be preserved');
    assert.ok(joined.includes('Post-floor part B'), 'coalesced post-floor user history must be preserved');
    assert.ok(joined.includes('Post-floor combined reply'), 'coalesced post-floor assistant history must be preserved');
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
