import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkspaceFrameDocument } from '@tidehand/remote-protocol';
import {
  clearAllQueryCache,
  clearQueryCacheForHost,
  getQueryCacheEntry,
  getQueryCacheHostScope,
  hydrateQueryCacheFromOfflineDocument,
  isSwrCacheableAction,
  setQueryCacheEntry,
  setQueryCacheHostScope,
  stableQueryKey,
  subscribeQueryCacheKey,
} from './query-cache';

test('stableQueryKey produces identical keys regardless of property order and omits undefined fields', () => {
  const k1 = stableQueryKey({ botId: 'bot-1', limit: 50, sessionId: 'sess-1', extra: undefined });
  const k2 = stableQueryKey({ sessionId: 'sess-1', botId: 'bot-1', limit: 50 });
  assert.equal(k1, k2);
});

test('query-cache isolates entries by host scope and clears revoked hosts cleanly', () => {
  clearAllQueryCache();
  const key = stableQueryKey({ botId: 'bot-1', includeArchived: true });

  setQueryCacheHostScope('host-a');
  assert.equal(getQueryCacheHostScope(), 'host-a');
  setQueryCacheEntry('conversations.list', key, [{ id: 'sess-a' }]);

  setQueryCacheHostScope('host-b');
  assert.equal(getQueryCacheEntry('conversations.list', key), undefined);
  setQueryCacheEntry('conversations.list', key, [{ id: 'sess-b' }]);

  assert.deepEqual(getQueryCacheEntry('conversations.list', key, 'host-a')?.data, [{ id: 'sess-a' }]);
  assert.deepEqual(getQueryCacheEntry('conversations.list', key, 'host-b')?.data, [{ id: 'sess-b' }]);

  clearQueryCacheForHost('host-a');
  assert.equal(getQueryCacheEntry('conversations.list', key, 'host-a'), undefined);
  assert.deepEqual(getQueryCacheEntry('conversations.list', key, 'host-b')?.data, [{ id: 'sess-b' }]);

  clearAllQueryCache();
});

test('isSwrCacheableAction skips paginated older pages with beforeSeq', () => {
  assert.equal(isSwrCacheableAction('conversations.page', { botId: 'b1', sessionId: 's1', limit: 50 }), true);
  assert.equal(
    isSwrCacheableAction('conversations.page', { botId: 'b1', sessionId: 's1', beforeSeq: 20, limit: 50 }),
    false,
  );
  assert.equal(isSwrCacheableAction('conversations.send', { botId: 'b1' }), false);
});

test('hydrateQueryCacheFromOfflineDocument seeds sessions and pages without overwriting live cache entries', () => {
  clearAllQueryCache();
  const listKey = stableQueryKey({ botId: 'bot-1', includeArchived: true });
  const pageKey = stableQueryKey({ botId: 'bot-1', sessionId: 'sess-1', limit: 50 });
  const livePage = {
    items: [{ id: 'live-1', seq: 99, role: 'assistant', text: 'live', createdAt: 999 }],
    hasMore: false,
  };

  // Seed live entry for sess-1 before offline hydration arrives.
  setQueryCacheEntry('conversations.page', pageKey, livePage, { hostScope: 'host-a' });

  let notifiedListCount = 0;
  const unsub = subscribeQueryCacheKey('host-a', 'conversations.list', listKey, () => {
    notifiedListCount += 1;
  });

  const doc: WorkspaceFrameDocument = {
    v: 1,
    hostId: 'host-a',
    savedAt: 1_760_000_000_000,
    bots: [{ id: 'bot-1', name: 'Helper' }],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: [],
    hostMeta: null,
    inboxSnapshot: null,
    conversationsByBot: {
      'bot-1': [{ id: 'sess-1', botId: 'bot-1', title: 'Main', updatedAt: 500 }],
    },
    recentSessions: [
      {
        botId: 'bot-1',
        sessionId: 'sess-1',
        title: 'Main',
        lastSeq: 2,
        updatedAt: 500,
        messages: [{ id: 'disk-1', role: 'user', text: 'from disk', createdAt: 400 }],
      },
      {
        botId: 'bot-2',
        sessionId: 'sess-2',
        title: 'Secondary',
        lastSeq: 1,
        updatedAt: 600,
        messages: [{ id: 'disk-2', role: 'assistant', text: 'cached bot-2', createdAt: 600 }],
      },
    ],
    recentGroupSessions: [
      {
        groupChatId: 'grp-1',
        sessionId: 'gsess-1',
        title: 'Team',
        updatedAt: 700,
        messages: [
          { id: 'gm-1', seq: 1, sender: { kind: 'user', displayName: 'Alex' }, text: 'hi team', createdAt: 700 },
        ],
      },
    ],
  };

  hydrateQueryCacheFromOfflineDocument('host-a', doc);
  unsub();

  assert.equal(notifiedListCount, 1);
  // Existing live entry for bot-1/sess-1 must NOT be overwritten by disk skeleton.
  assert.deepEqual(getQueryCacheEntry('conversations.page', pageKey, 'host-a')?.data, livePage);

  // Unvisited bot-2/sess-2 and group chat should be hydrated from disk with freshUntil = 0.
  const bot2PageKey = stableQueryKey({ botId: 'bot-2', sessionId: 'sess-2', limit: 50 });
  const bot2Entry = getQueryCacheEntry<{ items: Array<{ text: string; seq: number }> }>(
    'conversations.page',
    bot2PageKey,
    'host-a',
  );
  assert.ok(bot2Entry);
  assert.equal(bot2Entry.freshUntil, 0);
  assert.equal(bot2Entry.fromOfflineDisk, true);
  assert.equal(bot2Entry.data.items[0]?.text, 'cached bot-2');
  assert.equal(bot2Entry.data.items[0]?.seq, 1);

  const grpPageKey = stableQueryKey({ groupChatId: 'grp-1', groupSessionId: 'gsess-1', limit: 80 });
  const grpEntry = getQueryCacheEntry<{ items: Array<{ text: string }> }>(
    'groupChats.messages.page',
    grpPageKey,
    'host-a',
  );
  assert.equal(grpEntry?.data.items[0]?.text, 'hi team');

  clearAllQueryCache();
});
