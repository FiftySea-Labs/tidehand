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
  formatModelConnectionMeta,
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

test('Mobile model resolution surfaces ACP & step-committed metadata for DeepSeek Harness, ACP Registry, routes, and M18 scrubbed catalogs', () => {
  const catalog: MobileModelCatalog = {
    connections: [
      {
        id: 'c-dsh',
        name: 'DeepSeek Harness (ACP)',
        kind: 'acp-plugin',
        presetId: 'deepseek-harness',
        pluginCapabilities: { tools: true, streamingMode: 'step-committed' },
        enabled: true,
      },
      {
        id: 'c-gemini',
        name: 'Gemini CLI',
        kind: 'acp-plugin',
        presetId: 'acp-registry:gemini',
        pluginCapabilities: { tools: true, streamingMode: 'token' },
        enabled: true,
      },
    ],
    models: [
      { id: 'deepseek-v4-pro', connectionId: 'c-dsh', label: 'DeepSeek V4 Pro', available: true },
      { id: 'gemini-2.5-pro', connectionId: 'c-gemini', label: 'Gemini 2.5 Pro', available: true },
    ],
    routes: [
      {
        id: 'r-dsh',
        name: 'DSH Auto',
        candidates: [
          { connectionId: 'c-offline', enabled: true },
          { connectionId: 'c-dsh', enabled: true },
        ],
      },
    ],
  };

  // Direct DeepSeek Harness selection resolves step-committed & ACP flags.
  const dshResolved = resolveEffectiveModelSelection({
    botSelection: { kind: 'direct', connectionId: 'c-dsh', modelId: 'deepseek-v4-pro', effort: 'high' },
    catalog,
    language: 'zh-CN',
  });
  assert.equal(dshResolved.streamingMode, 'step-committed');
  assert.equal(dshResolved.isAcpPlugin, true);
  assert.equal(dshResolved.isDeepSeekHarness, true);

  // Route selection inherits step-committed from its first active candidate.
  const routeResolved = resolveEffectiveModelSelection({
    botSelection: { kind: 'modelRoute', routeId: 'r-dsh' },
    catalog,
    language: 'en',
  });
  assert.equal(routeResolved.streamingMode, 'step-committed');
  assert.equal(routeResolved.isAcpPlugin, true);

  // Formatting avoids duplicate "ACP" when already in connection name, adds it for Gemini CLI, and appends step-committed output.
  assert.equal(
    formatModelConnectionMeta(catalog.connections[0], catalog.models[0], 'en'),
    'DeepSeek Harness (ACP) · Step-committed output',
  );
  assert.equal(
    formatModelConnectionMeta(catalog.connections[0], catalog.models[0], 'zh-CN'),
    'DeepSeek Harness (ACP) · 步骤级输出',
  );
  assert.equal(formatModelConnectionMeta(catalog.connections[1], catalog.models[1], 'en'), 'Gemini CLI · ACP');

  // Non-owner M18 scrubbed catalog (empty connections[]) keeps models and preserves step-committed streamingMode.
  const nonOwnerCatalog: MobileModelCatalog = {
    connections: [],
    models: [
      { id: 'deepseek-v4-pro', modelId: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', streamingMode: 'step-committed' },
    ],
    routes: [],
  };
  const nonOwnerFiltered = filterActiveModelCatalog(nonOwnerCatalog)!;
  assert.equal(nonOwnerFiltered.models.length, 1);
  const nonOwnerResolved = resolveEffectiveModelSelection({
    botSelection: { kind: 'direct', connectionId: 'c-hidden', modelId: 'deepseek-v4-pro' },
    catalog: nonOwnerCatalog,
    language: 'zh-CN',
  });
  assert.equal(nonOwnerResolved.unavailable, false);
  assert.equal(nonOwnerResolved.streamingMode, 'step-committed');

  // Magpie gateway models include supplierLabel to distinguish identical names from different upstream providers.
  assert.equal(
    formatModelConnectionMeta(
      { id: 'c-magpie', name: 'Magpie', kind: 'pi', presetId: 'magpie', enabled: true },
      { id: 'one/deepseek-v4', connectionId: 'c-magpie', name: 'DeepSeek V4', supplierLabel: 'Supplier A' },
      'en',
    ),
    'Magpie · Supplier A',
  );
  assert.equal(
    formatModelConnectionMeta(
      { id: 'c-magpie', name: 'Magpie', kind: 'pi', presetId: 'magpie', enabled: true },
      { id: 'group/daily', connectionId: 'c-magpie', name: 'Daily', supplierLabel: 'Routing Group' },
      'zh-CN',
    ),
    'Magpie · 路由组',
  );
  assert.equal(
    formatModelConnectionMeta(
      { id: 'c-magpie', name: 'Magpie', kind: 'pi', presetId: 'magpie', enabled: true },
      { id: 'group/daily', connectionId: 'c-magpie', name: 'Daily', supplierLabel: 'Routing Group' },
      'en',
    ),
    'Magpie · Routing Group',
  );
});
