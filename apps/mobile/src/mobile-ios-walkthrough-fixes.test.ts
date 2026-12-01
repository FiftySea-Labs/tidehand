import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  createBotChatController,
  normalizeConversationSearchHits,
  type MobileModelCatalog,
} from './features/bots/botChatStore';
import {
  filterActiveModelCatalog,
  formatCompactTokens,
  resolveEffectiveModelSelection,
} from './features/bots/modelSelection';

function createStubRpc(
  invocations: Array<{ action: string; payload: unknown }>,
  responses: Record<string, unknown> = {},
) {
  return {
    invoke: async <T>(action: string, payload?: unknown) => {
      invocations.push({ action, payload });
      return (responses[action] ?? {}) as T;
    },
    subscribe: async () => {},
    onTopicEvent: () => () => {},
  } as unknown as RemoteRpcClient;
}

test('botChatStore passes expectedVersion on renameConversation and archiveConversation', async () => {
  const calls: Array<{ action: string; payload: unknown }> = [];
  const rpc = createStubRpc(calls, {
    'conversations.rename': { id: 's1', botId: 'b1', title: 'Renamed', version: 4 },
    'conversations.archive': { id: 's1', botId: 'b1', title: 'Renamed', version: 5, archived: true },
  });
  const ctrl = createBotChatController(rpc);

  const renamed = await ctrl.renameConversation('b1', 's1', 'Renamed', 3);
  assert.equal(renamed?.version, 4);
  assert.deepEqual(calls[0], {
    action: 'conversations.rename',
    payload: { botId: 'b1', sessionId: 's1', title: 'Renamed', expectedVersion: 3 },
  });

  await ctrl.archiveConversation('b1', 's1', 4);
  assert.deepEqual(calls[1], {
    action: 'conversations.archive',
    payload: { botId: 'b1', sessionId: 's1', expectedVersion: 4 },
  });
});

test('normalizeConversationSearchHits maps host { session, message } payloads and flat hits', () => {
  const hostPayload = [
    { session: { id: 'sess-1', title: 'Investment Digest' } },
    {
      session: { id: 'sess-2', title: 'Daily Notes' },
      message: { id: 'msg-9', text: 'Here is the photo analysis summary.' },
    },
    { sessionId: 'sess-3', messageId: 'msg-12', title: 'Flat', snippet: 'Already flat snippet' },
    { bogus: true },
  ];
  const hits = normalizeConversationSearchHits(hostPayload);
  assert.equal(hits.length, 3);
  assert.deepEqual(hits[0], {
    sessionId: 'sess-1',
    title: 'Investment Digest',
    snippet: 'Investment Digest',
  });
  assert.deepEqual(hits[1], {
    sessionId: 'sess-2',
    messageId: 'msg-9',
    title: 'Daily Notes',
    snippet: 'Here is the photo analysis summary.',
  });
  assert.deepEqual(hits[2], {
    sessionId: 'sess-3',
    messageId: 'msg-12',
    title: 'Flat',
    snippet: 'Already flat snippet',
  });
});

test('listModels preserves workspace default selection fields', async () => {
  const calls: Array<{ action: string; payload: unknown }> = [];
  const rpc = createStubRpc(calls, {
    'models.list': {
      connections: [{ id: 'c1', name: 'DeepSeek', enabled: true }],
      models: [{ id: 'deepseek-flash', connectionId: 'c1', label: 'deepseek-flash' }],
      routes: [],
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'deepseek-flash', effort: 'medium' },
      botSelection: { kind: 'direct', connectionId: 'c1', modelId: 'deepseek-flash', fast: true },
      botInheritsFlow: false,
    },
  });
  const ctrl = createBotChatController(rpc);
  const catalog = await ctrl.listModels();
  assert.deepEqual(catalog.botSelection, {
    kind: 'direct',
    connectionId: 'c1',
    modelId: 'deepseek-flash',
    fast: true,
  });
  assert.equal(catalog.botInheritsFlow, false);
});

test('filterActiveModelCatalog strips removed/disconnected connections and resolves effective selection', () => {
  const rawCatalog: MobileModelCatalog = {
    connections: [
      { id: 'c-removed', name: 'Google · Antigravity', enabled: false, removed: true, disconnected: true },
      { id: 'c-active', name: 'DeepSeek', enabled: true },
    ],
    models: [
      { id: 'gemini-3-pro', connectionId: 'c-removed', label: 'Gemini 3 Pro' },
      { id: 'deepseek-flash', connectionId: 'c-active', label: 'deepseek-flash', available: true },
      { id: 'deepseek-hidden', connectionId: 'c-active', label: 'Hidden', hidden: true },
    ],
    routes: [
      { id: 'r-dead', name: 'Removed Route', connectionIds: ['c-removed'] },
      { id: 'r-ok', name: 'Smart Route', connectionIds: ['c-active'] },
    ],
    botSelection: { kind: 'direct', connectionId: 'c-active', modelId: 'deepseek-flash', effort: 'high', fast: true },
  };

  const filtered = filterActiveModelCatalog(rawCatalog)!;
  assert.deepEqual(
    filtered.connections.map((c) => c.id),
    ['c-active'],
  );
  assert.deepEqual(
    filtered.models.map((m) => m.id),
    ['deepseek-flash'],
  );
  assert.deepEqual(
    filtered.routes.map((r) => r.id),
    ['r-ok'],
  );

  // Inherits workspace botSelection when BOT has no override
  const inherited = resolveEffectiveModelSelection({
    botSelection: undefined,
    catalog: rawCatalog,
    language: 'zh-CN',
  });
  assert.equal(inherited.selectionKey, 'direct:c-active:deepseek-flash');
  assert.equal(inherited.label, 'deepseek-flash');
  assert.equal(inherited.providerName, 'DeepSeek');
  assert.equal(inherited.effort, 'high');
  assert.equal(inherited.fast, true);
  assert.equal(inherited.source, 'workspace');
  assert.equal(inherited.unavailable, false);

  // Detects removed/unavailable BOT override cleanly
  const stale = resolveEffectiveModelSelection({
    botSelection: { kind: 'direct', connectionId: 'c-removed', modelId: 'gemini-3-pro' },
    catalog: rawCatalog,
    language: 'zh-CN',
  });
  assert.equal(stale.unavailable, true);
  assert.equal(stale.source, 'bot');
});

test('formatCompactTokens formats K and M boundaries accurately', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(850), '850');
  assert.equal(formatCompactTokens(4120), '4.1K');
  assert.equal(formatCompactTokens(128000), '128K');
  assert.equal(formatCompactTokens(1048576), '1.05M');
});
