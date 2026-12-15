import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError, type Item, type Run, type Runs, type Store } from '../../../shared/host';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl';
import type { SessionCompaction } from '../context';
import type { TurnChanges } from '../turn-changes';
import {
  commitBotConversationRewind,
  exportBotConversationMarkdown,
  forkBotConversation,
  formatConversationExportSlug,
  previewBotConversationRewind,
  type ConversationOpsDeps,
} from './conversation-ops';
import type { Bot, Message, Session } from './types';

function createMemoryStore(): Store & { txCount: number } {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  const state = {
    txCount: 0,
    get<T extends Item>(table: string, id: string) {
      return ensure(table).get(id) as T | undefined;
    },
    put<T extends Item>(table: string, item: T) {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string) {
      return ensure(table).delete(id);
    },
    list<T extends Item>(table: string) {
      return [...ensure(table).values()] as T[];
    },
    transaction<T>(fn: () => T) {
      state.txCount += 1;
      return fn();
    },
  };
  return state as unknown as Store & { txCount: number };
}

function seedFixtures(store: Store) {
  const bot: Bot = {
    id: 'bot-1',
    version: 1,
    name: 'Planner BOT',
    role: 'Assist with planning',
    archived: false,
    historyEpoch: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
  const session: Session = {
    id: 'sess-1',
    version: 1,
    botId: 'bot-1',
    title: 'Sprint Plan',
    purpose: 'chat',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'private',
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    nextSeq: 4,
    completedSeq: 2,
  };
  store.put('bots', bot);
  store.put('bot_sessions', session);
  const msgs: Message[] = [
    {
      id: 'm-1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 1,
      role: 'user',
      text: 'Draft the release checklist',
      createdAt: 1001,
    },
    {
      id: 'm-2',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 2,
      role: 'assistant',
      text: 'Here is the draft.',
      userMessageId: 'm-1',
      completedSeq: 1,
      createdAt: 1002,
    },
    {
      id: 'm-3',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 3,
      role: 'user',
      text: 'Add rollback steps',
      createdAt: 1003,
    },
  ];
  for (const m of msgs) store.put('messages', m);
  return { bot, session, msgs };
}

function makeDeps(store: Store, overrides: Partial<ConversationOpsDeps> = {}): ConversationOpsDeps {
  return {
    store,
    runs: { get: () => undefined } as unknown as Runs,
    getBot: (botId) => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) throw new HostError('BOT_NOT_FOUND');
      return bot;
    },
    getActiveBot: (botId) => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) throw new HostError('BOT_NOT_FOUND');
      return bot;
    },
    getSession: (botId, sessionId) => {
      const s = store.get<Session>('bot_sessions', sessionId);
      if (!s || s.botId !== botId) throw new HostError('CONVERSATION_NOT_FOUND');
      return s;
    },
    sessionMessages: (botId, sessionId) =>
      store
        .list<Message>('messages')
        .filter((m) => m.botId === botId && m.sessionId === sessionId)
        .sort((a, b) => a.seq - b.seq),
    ensureNoActiveRunForSession: () => {},
    invalidateSources: () => {},
    getUserProfile: () => ({ version: 1, displayName: 'Alice Lin', text: '' }),
    ...overrides,
  };
}

test('formatConversationExportSlug preserves Latin and CJK tokens while trimming separators', () => {
  assert.equal(formatConversationExportSlug('Release Plan / 2026!'), 'Release-Plan-2026');
  assert.equal(formatConversationExportSlug('周报整理：产品评审'), '周报整理-产品评审');
  assert.equal(formatConversationExportSlug('   ***   '), 'conversation');
  assert.equal(formatConversationExportSlug('a'.repeat(80)).length, 48);
});

test('exportBotConversationMarkdown hides host owner displayName from non-owner callers', () => {
  const store = createMemoryStore();
  seedFixtures(store);
  const deps = makeDeps(store);

  const ownerExport = exportBotConversationMarkdown(deps, { botId: 'bot-1', sessionId: 'sess-1' });
  assert.match(ownerExport.markdown, /## Alice Lin \(/);

  const memberExport = exportBotConversationMarkdown(deps, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    origin: { principalId: 'member-guest-1' },
  });
  assert.equal(memberExport.markdown.includes('Alice Lin'), false);
  assert.match(memberExport.markdown, /## User \(/);
});

test('exportBotConversationMarkdown redacts memory tool steps for non-owners and shared sessions (T3-P0-2)', () => {
  const store = createMemoryStore();
  seedFixtures(store);
  store.put<Session>('bot_sessions', {
    ...store.get<Session>('bot_sessions', 'sess-1')!,
    visibility: 'shared',
  });
  store.put<Message>('messages', {
    ...store.get<Message>('messages', 'm-2')!,
    runId: 'run-mem-export',
  });
  const fakeRun: Run = {
    id: 'run-mem-export',
    status: 'succeeded',
    lastSeq: 2,
    createdAt: 1001,
    text: 'Replied',
    request: {
      requestId: 'rq-exp',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hello' },
    },
    steps: [
      {
        id: 'st-mem',
        kind: 'tool',
        name: 'memory_search',
        label: 'Search memory: OWNER_PRIVATE_NOTE_42',
        status: 'confirmed',
        startedAt: 1001,
      },
      {
        id: 'st-web',
        kind: 'tool',
        name: 'web_search',
        label: 'Search docs',
        status: 'confirmed',
        startedAt: 1002,
      },
    ],
  };
  const deps = makeDeps(store, {
    runs: {
      get: (id: string) => (id === 'run-mem-export' ? fakeRun : undefined),
    } as unknown as ConversationOpsDeps['runs'],
  });

  // Non-owner exporting shared session with includeSteps:true must NOT see memory step plaintext
  const guestExport = exportBotConversationMarkdown(deps, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    includeSteps: true,
    origin: { principalId: 'member-guest-1' },
  });
  assert.equal(guestExport.markdown.includes('OWNER_PRIVATE_NOTE_42'), false);
  assert.ok(guestExport.markdown.includes('- [confirmed] Memory'));
  assert.ok(guestExport.markdown.includes('- [confirmed] Search docs'));

  // Owner exporting shared session without includeMemory:true also redacts memory step plaintext
  const ownerSharedDefault = exportBotConversationMarkdown(deps, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    includeSteps: true,
  });
  assert.equal(ownerSharedDefault.markdown.includes('OWNER_PRIVATE_NOTE_42'), false);

  // Owner explicitly opting into includeMemory:true sees full step label
  const ownerSharedOptIn = exportBotConversationMarkdown(deps, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    includeSteps: true,
    includeMemory: true,
  });
  assert.ok(ownerSharedOptIn.markdown.includes('OWNER_PRIVATE_NOTE_42'));
});

test('forkBotConversation clones prefix messages and remaps session_compactions boundary and sourceIds', () => {
  const store = createMemoryStore();
  seedFixtures(store);
  store.put<SessionCompaction>('session_compactions', {
    id: 'cmp-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    coveredUntilSeq: 2,
    summary: 'Earlier planning summary',
    beforeTokens: 2000,
    afterTokens: 400,
    sourceIds: ['sess-1', 'm-1', 'm-2'],
    invalidated: false,
    createdAt: 1002,
  });

  const forked = forkBotConversation(makeDeps(store), {
    botId: 'bot-1',
    sessionId: 'sess-1',
    fromMessageId: 'm-2',
  });
  const forkedMsgs = store
    .list<Message>('messages')
    .filter((m) => m.sessionId === forked.id)
    .sort((a, b) => a.seq - b.seq);
  assert.equal(forkedMsgs.length, 2);
  assert.equal(forkedMsgs[1]!.userMessageId, forkedMsgs[0]!.id);

  const forkedCompaction = store.list<SessionCompaction>('session_compactions').find((c) => c.sessionId === forked.id);
  assert.ok(forkedCompaction);
  assert.equal(forkedCompaction.coveredUntilSeq, 2);
  assert.deepEqual(forkedCompaction.sourceIds, [forked.id, forkedMsgs[0]!.id, forkedMsgs[1]!.id]);
});

test('rewind rejects non-user targets and active runs, and reverts files before DB transaction', async () => {
  const store = createMemoryStore();
  seedFixtures(store);

  assert.throws(
    () =>
      previewBotConversationRewind(makeDeps(store), {
        botId: 'bot-1',
        sessionId: 'sess-1',
        targetMessageId: 'm-2',
      }),
    (err: unknown) => err instanceof HostError && err.code === 'REWIND_TARGET_MUST_BE_USER_MESSAGE',
  );

  assert.throws(
    () =>
      previewBotConversationRewind(
        makeDeps(store, {
          ensureNoActiveRunForSession: () => {
            throw new HostError('CONVERSATION_BUSY');
          },
        }),
        { botId: 'bot-1', sessionId: 'sess-1', targetMessageId: 'm-1' },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'CONVERSATION_BUSY',
  );

  const order: string[] = [];
  const origTx = store.transaction.bind(store);
  store.transaction = (<T>(fn: () => T) => {
    order.push('db_transaction');
    return origTx(fn);
  }) as Store['transaction'];

  const turnChanges = {
    previewRewindFiles: () => ({ affectedChangeSets: [], filesToRevert: [], hasConflicts: false }),
    revertForRewind: async () => {
      order.push('file_revert');
      return { revertedChangeSetCount: 1, revertedFileCount: 2, preRollbackSnapshotId: 'snap-1' };
    },
    removeForMessages: () => {
      order.push('remove_turn_changes');
    },
  } as unknown as TurnChanges;

  const result = await commitBotConversationRewind(makeDeps(store, { turnChanges }), {
    botId: 'bot-1',
    sessionId: 'sess-1',
    targetMessageId: 'm-3',
    restoreFiles: true,
  });
  assert.deepEqual(order, ['file_revert', 'db_transaction', 'remove_turn_changes']);
  assert.equal(result.removedMessageCount, 1);
  assert.equal(result.revertedFileCount, 2);
  assert.equal(store.get('messages', 'm-3'), undefined);
  assert.ok(store.get('messages', 'm-2'));
});
