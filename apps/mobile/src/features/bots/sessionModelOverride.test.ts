import assert from 'node:assert/strict';
import test from 'node:test';
import { areBotConversationsEqual } from '../../context/remote-app/helpers';
import type { MobileConversationItem, MobileModelCatalog } from './botChatStore';
import { resolveEffectiveModelSelection } from './modelSelection';
import { normalizeMobileSessionModelOverride, resolveMobileModelPickerSelectionPlan } from './sessionModelPickerLogic';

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

test('P0-1: Mobile empty-draft composer selection stages draft override and NEVER falls back to persist_bot_default', () => {
  const botDefault = { kind: 'direct', connectionId: 'conn-bot', modelId: 'bot-default' };
  const tempSel = { kind: 'direct', connectionId: 'conn-temp', modelId: 'opus-temp', effort: 'high' };

  // Empty/new conversation (resolvedSessionId: undefined) in session scope -> MUST stage draft, NEVER mutate BOT default!
  const emptyPlan = resolveMobileModelPickerSelectionPlan({
    scope: 'session',
    botId: 'bot-1',
    resolvedSessionId: undefined,
    selection: tempSel,
    botSelection: botDefault,
    catalog: CATALOG,
  });
  assert.equal(emptyPlan.kind, 'stage_draft');
  if (emptyPlan.kind === 'stage_draft') {
    assert.deepEqual(emptyPlan.normalizedOverride, tempSel);
    assert.equal(emptyPlan.selectionKey, 'direct:conn-temp:opus-temp');
  }

  // Selecting the exact same model as BOT default on an empty draft normalizes to undefined (clears draft override).
  const sameAsDefaultPlan = resolveMobileModelPickerSelectionPlan({
    scope: 'session',
    botId: 'bot-1',
    resolvedSessionId: undefined,
    selection: botDefault,
    botSelection: botDefault,
    catalog: CATALOG,
  });
  assert.equal(sameAsDefaultPlan.kind, 'stage_draft');
  if (sameAsDefaultPlan.kind === 'stage_draft') {
    assert.equal(sameAsDefaultPlan.normalizedOverride, undefined);
  }
  assert.equal(normalizeMobileSessionModelOverride(botDefault, botDefault, CATALOG), undefined);

  // Persisted conversation in session scope -> persist_session
  const persistedPlan = resolveMobileModelPickerSelectionPlan({
    scope: 'session',
    botId: 'bot-1',
    resolvedSessionId: 'sess-1',
    selection: tempSel,
    botSelection: botDefault,
    catalog: CATALOG,
  });
  assert.equal(persistedPlan.kind, 'persist_session');

  // Only explicit bot scope -> persist_bot_default
  const botPlan = resolveMobileModelPickerSelectionPlan({
    scope: 'bot',
    botId: 'bot-1',
    resolvedSessionId: undefined,
    selection: tempSel,
    botSelection: botDefault,
    catalog: CATALOG,
  });
  assert.equal(botPlan.kind, 'persist_bot_default');
});
