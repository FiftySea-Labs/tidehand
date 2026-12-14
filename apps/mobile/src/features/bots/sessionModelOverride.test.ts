import assert from 'node:assert/strict';
import test from 'node:test';
import { areBotConversationsEqual } from '../../context/remote-app/helpers';
import type { MobileConversationItem, MobileModelCatalog } from './botChatStore';
import { resolveEffectiveModelSelection } from './modelSelection';

const CATALOG: MobileModelCatalog = {
  selection: { kind: 'direct', connectionId: 'conn-ws', modelId: 'ws-default' },
  connections: [
    { id: 'conn-ws', kind: 'pi', name: 'Workspace Provider', enabled: true },
    { id: 'conn-bot', kind: 'pi', name: 'BOT Provider', enabled: true },
    { id: 'conn-temp', kind: 'antigravity', name: 'Antigravity', enabled: true },
  ],
  models: [
    { id: 'ws-default', modelId: 'ws-default', name: 'WS Default', connectionId: 'conn-ws', available: true },
    { id: 'bot-default', modelId: 'bot-default', name: 'BOT Default', connectionId: 'conn-bot', available: true },
    { id: 'opus-temp', modelId: 'opus-temp', name: 'Claude Opus Temp', connectionId: 'conn-temp', available: true },
  ],
  routes: [],
};

test('resolveEffectiveModelSelection prioritizes sessionSelection over botSelection and workspace default', () => {
  const fromSession = resolveEffectiveModelSelection({
    sessionSelection: { kind: 'direct', connectionId: 'conn-temp', modelId: 'opus-temp', effort: 'high' },
    botSelection: { kind: 'direct', connectionId: 'conn-bot', modelId: 'bot-default' },
    catalog: CATALOG,
    language: 'en',
  });
  assert.equal(fromSession.source, 'session');
  assert.equal(fromSession.label, 'Claude Opus Temp');
  assert.equal(fromSession.effort, 'high');
  assert.equal(fromSession.unavailable, false);

  const fromBot = resolveEffectiveModelSelection({
    sessionSelection: undefined,
    botSelection: { kind: 'direct', connectionId: 'conn-bot', modelId: 'bot-default' },
    catalog: CATALOG,
    language: 'en',
  });
  assert.equal(fromBot.source, 'bot');
  assert.equal(fromBot.label, 'BOT Default');

  const unavailableSession = resolveEffectiveModelSelection({
    sessionSelection: { kind: 'direct', connectionId: 'conn-removed', modelId: 'gone-model' },
    botSelection: { kind: 'direct', connectionId: 'conn-bot', modelId: 'bot-default' },
    catalog: CATALOG,
    language: 'en',
  });
  assert.equal(unavailableSession.source, 'session');
  assert.equal(unavailableSession.unavailable, true);
});

test('areBotConversationsEqual detects session modelOverride changes', () => {
  const base: MobileConversationItem[] = [{ id: 'sess-1', botId: 'bot-1', title: 'Chat', version: 1, updatedAt: 1000 }];
  const overridden: MobileConversationItem[] = [
    {
      id: 'sess-1',
      botId: 'bot-1',
      title: 'Chat',
      version: 1,
      updatedAt: 1000,
      modelOverride: { kind: 'direct', connectionId: 'conn-temp', modelId: 'opus-temp' },
    },
  ];
  assert.equal(areBotConversationsEqual(base, base), true);
  assert.equal(areBotConversationsEqual(base, overridden), false);
});
