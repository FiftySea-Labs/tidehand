import assert from 'node:assert/strict';
import test from 'node:test';
import { areBotConversationsEqual } from '../../context/remote-app/helpers';
import type { MobileConversationItem, MobileModelCatalog } from './botChatStore';
import {
  buildMobileRouteRowSelection,
  buildSelectionWithOptions,
  filterSelectableMobileRoutes,
  formatEffortLabel,
  formatResolvedModelSummary,
  normalizeEffort,
  resolveEffectiveModelSelection,
  resolvePickerRowSelectionPayload,
  resolveSelectionModelCapabilities,
} from './modelSelection';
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

test('normalizeEffort and formatEffortLabel preserve extended and custom tiers across locales', () => {
  assert.equal(normalizeEffort(''), '');
  assert.equal(normalizeEffort('none'), '');
  assert.equal(normalizeEffort('NONE'), '');
  assert.equal(normalizeEffort('  xhigh  '), 'xhigh');
  assert.equal(normalizeEffort('max'), 'max');
  assert.equal(normalizeEffort('persistent'), 'persistent');
  assert.equal(normalizeEffort('custom-tier'), 'custom-tier');

  assert.equal(formatEffortLabel('xhigh', 'zh-CN', false), '超深度');
  assert.equal(formatEffortLabel('xhigh', 'zh-CN', true), '超深');
  assert.equal(formatEffortLabel('max', 'en', false), 'Max');
  assert.equal(formatEffortLabel('minimal', 'zh-CN', false), '极简');
  assert.equal(formatEffortLabel('ultra', 'en', false), 'Ultra');
  assert.equal(formatEffortLabel('persistent', 'zh-CN', false), '持久');
  assert.equal(formatEffortLabel('custom-tier', 'en', false), 'custom-tier');
  assert.equal(formatEffortLabel('', 'en', false), null);
});

test('resolveSelectionModelCapabilities adapts dynamically per model, route, and opt-in exclusion', () => {
  const richCatalog: MobileModelCatalog = {
    connections: [
      { id: 'c-agy', name: 'Google · Antigravity', enabled: true },
      { id: 'c-codex', name: 'OpenAI Codex', enabled: true },
      { id: 'c-free', name: 'OpenCode · Free', enabled: true },
    ],
    models: [
      {
        id: 'gemini-4-neon',
        modelId: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        connectionId: 'c-agy',
        efforts: ['high', 'low', 'xhigh', 'medium'],
        available: true,
      },
      {
        id: 'gpt-5.5',
        modelId: 'gpt-5.5',
        name: 'GPT-5.5',
        connectionId: 'c-codex',
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'persistent'],
        defaultEffort: 'medium',
        fast: true,
        available: true,
      },
      {
        id: 'nemotron-free',
        modelId: 'nemotron-free',
        name: 'Nemotron Free',
        connectionId: 'c-free',
        efforts: [],
        available: true,
      },
    ],
    routes: [
      {
        id: 'r-mixed',
        name: 'Mixed Route',
        kind: 'modelRoute',
        enabled: true,
        candidates: [
          { connectionId: 'c-agy', modelId: 'gemini-4-neon', enabled: true },
          { connectionId: 'c-codex', modelId: 'gpt-5.5', enabled: true },
          { connectionId: 'c-free', modelId: 'nemotron-free', enabled: false },
        ],
      },
    ],
  };

  // Gemini 4 Neon: canonical order with xhigh, NO Fast toggle.
  const neonCaps = resolveSelectionModelCapabilities(
    { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon' },
    richCatalog,
  );
  assert.deepEqual(neonCaps.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(neonCaps.displayEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neonCaps.supportsFast, false);
  assert.equal(neonCaps.showFastToggle, false);

  // Non-reasoning model: hides effort bar and Fast toggle completely.
  const freeCaps = resolveSelectionModelCapabilities(
    { kind: 'direct', connectionId: 'c-free', modelId: 'nemotron-free' },
    richCatalog,
  );
  assert.deepEqual(freeCaps.supportedEfforts, []);
  assert.deepEqual(freeCaps.displayEfforts, []);
  assert.equal(freeCaps.showFastToggle, false);

  // Codex GPT-5.5: includes persistent + Fast for interactive chat, excludes persistent for Flow/Schedule.
  const codexInteractive = resolveSelectionModelCapabilities(
    { kind: 'direct', connectionId: 'c-codex', modelId: 'gpt-5.5' },
    richCatalog,
  );
  assert.deepEqual(codexInteractive.supportedEfforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'persistent']);
  assert.equal(codexInteractive.defaultEffort, 'medium');
  assert.equal(codexInteractive.supportsFast, true);
  assert.equal(codexInteractive.showFastToggle, true);

  const codexFlow = resolveSelectionModelCapabilities(
    { kind: 'direct', connectionId: 'c-codex', modelId: 'gpt-5.5' },
    richCatalog,
    { excludeOptInEfforts: true },
  );
  assert.deepEqual(codexFlow.supportedEfforts, ['minimal', 'low', 'medium', 'high', 'xhigh']);

  // Route unions active candidate capabilities.
  const routeCaps = resolveSelectionModelCapabilities({ kind: 'modelRoute', routeId: 'r-mixed' }, richCatalog);
  assert.deepEqual(routeCaps.supportedEfforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'persistent']);
  assert.equal(routeCaps.supportsFast, true);

  // Extended effort preserved in resolveEffectiveModelSelection and immediate option updates.
  const resolvedNeon = resolveEffectiveModelSelection({
    sessionSelection: { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon', effort: 'xhigh' },
    catalog: richCatalog,
    language: 'zh-CN',
  });
  assert.equal(resolvedNeon.effort, 'xhigh');
  assert.deepEqual(resolvedNeon.selection, {
    kind: 'direct',
    connectionId: 'c-agy',
    modelId: 'gemini-4-neon',
    effort: 'xhigh',
  });

  // In-place immediate option update & reset back to default cleanly strips unset keys.
  const toHigh = buildSelectionWithOptions(resolvedNeon.selection!, { effort: 'high', fast: false });
  assert.deepEqual(toHigh, { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon', effort: 'high' });
  const toDefault = buildSelectionWithOptions(toHigh, { effort: '', fast: false });
  assert.deepEqual(toDefault, { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon' });
  assert.equal('effort' in toDefault, false);
  assert.equal('fast' in toDefault, false);

  // Switching from Codex (persistent + fast) to non-reasoning model clears stale options.
  const switchedToFree = resolvePickerRowSelectionPayload({
    targetSelection: { kind: 'direct', connectionId: 'c-free', modelId: 'nemotron-free' },
    isCurrentlySelected: false,
    hasActiveSelection: true,
    effort: 'persistent',
    fast: true,
    catalog: richCatalog,
  });
  assert.deepEqual(switchedToFree, { kind: 'direct', connectionId: 'c-free', modelId: 'nemotron-free' });

  // Selecting initial model from unset state keeps only target-compatible options.
  const firstPickNeon = resolvePickerRowSelectionPayload({
    targetSelection: { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon' },
    isCurrentlySelected: false,
    hasActiveSelection: false,
    effort: 'xhigh',
    fast: true,
    catalog: richCatalog,
  });
  assert.deepEqual(firstPickNeon, {
    kind: 'direct',
    connectionId: 'c-agy',
    modelId: 'gemini-4-neon',
    effort: 'xhigh',
  });

  // Case normalization: mixed-case persisted effort aligns to target model's declared casing.
  const normalizedCasing = resolvePickerRowSelectionPayload({
    targetSelection: { kind: 'direct', connectionId: 'c-agy', modelId: 'gemini-4-neon' },
    isCurrentlySelected: true,
    hasActiveSelection: true,
    effort: 'High',
    fast: false,
    catalog: richCatalog,
  });
  assert.deepEqual(normalizedCasing, {
    kind: 'direct',
    connectionId: 'c-agy',
    modelId: 'gemini-4-neon',
    effort: 'high',
  });
});

test('CR regressions: providerRoute modelKey preservation, legacy scrubbed catalogs, connectionIds routes, and summaries', () => {
  const catalogWithPool: MobileModelCatalog = {
    connections: [
      { id: 'c-oa-1', name: 'OpenAI #1', enabled: true },
      { id: 'c-oa-2', name: 'OpenAI #2', enabled: false },
    ],
    models: [
      {
        id: 'gpt-5.5',
        modelId: 'gpt-5.5',
        modelKey: 'openai/gpt-5.5',
        name: 'GPT-5.5',
        connectionId: 'c-oa-1',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        fast: true,
        available: true,
      },
      {
        id: 'gpt-4o',
        modelId: 'gpt-4o',
        modelKey: 'openai/gpt-4o',
        name: 'GPT-4o',
        connectionId: 'c-oa-1',
        efforts: [],
        available: true,
      },
      {
        id: 'gpt-disabled',
        modelId: 'gpt-disabled',
        modelKey: 'openai/gpt-5.5',
        name: 'Disabled Conn Model',
        connectionId: 'c-oa-2',
        efforts: ['persistent'],
        available: true,
      },
    ],
    routes: [
      {
        id: 'pool-openai',
        name: 'OpenAI Pool',
        kind: 'providerRoute',
        enabled: true,
        candidates: [
          { connectionId: 'c-oa-1', enabled: true },
          { connectionId: 'c-oa-2', enabled: true },
        ],
      },
      {
        id: 'route-connids',
        name: 'Fallback Route',
        kind: 'modelRoute',
        enabled: true,
        connectionIds: ['c-oa-1'],
      },
    ],
  };

  // Bare providerRoute rows are hidden when not active; active providerRoute is retained and preserves modelKey.
  const withoutActivePool = filterSelectableMobileRoutes(catalogWithPool.routes, {
    kind: 'direct',
    connectionId: 'c-oa-1',
    modelId: 'gpt-5.5',
  });
  assert.deepEqual(
    withoutActivePool.map((r) => r.id),
    ['route-connids'],
  );

  const activeProviderSelection = {
    kind: 'providerRoute',
    routeId: 'pool-openai',
    modelKey: 'openai/gpt-4o',
  };
  const withActivePool = filterSelectableMobileRoutes(catalogWithPool.routes, activeProviderSelection);
  assert.deepEqual(
    withActivePool.map((r) => r.id),
    ['pool-openai', 'route-connids'],
  );
  assert.deepEqual(buildMobileRouteRowSelection(catalogWithPool.routes[0], activeProviderSelection), {
    kind: 'providerRoute',
    routeId: 'pool-openai',
    modelKey: 'openai/gpt-4o',
  });

  // providerRoute scopes capabilities strictly to matching modelKey on enabled connections (never leaks disabled c-oa-2 or gpt-5.5).
  const poolGpt4oCaps = resolveSelectionModelCapabilities(activeProviderSelection, catalogWithPool);
  assert.deepEqual(poolGpt4oCaps.supportedEfforts, []);
  assert.equal(poolGpt4oCaps.supportsFast, false);

  const poolGpt55Caps = resolveSelectionModelCapabilities(
    { kind: 'providerRoute', routeId: 'pool-openai', modelKey: 'openai/gpt-5.5' },
    catalogWithPool,
  );
  assert.deepEqual(poolGpt55Caps.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(poolGpt55Caps.supportsFast, true);

  // Route with connectionIds fallback resolves capabilities across active connections.
  const connIdRouteCaps = resolveSelectionModelCapabilities(
    { kind: 'modelRoute', routeId: 'route-connids' },
    catalogWithPool,
  );
  assert.deepEqual(connIdRouteCaps.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(connIdRouteCaps.supportsFast, true);

  // Legacy scrubbed host catalog (`efforts: undefined`): capabilitiesUnknown=true preserves existing effort on re-select.
  const legacyScrubbedCatalog: MobileModelCatalog = {
    connections: [],
    models: [{ id: 'gemini-4', modelId: 'gemini-4', name: 'Gemini 4', connectionId: 'c3' }],
    routes: [],
  };
  const legacyCaps = resolveSelectionModelCapabilities(
    { kind: 'direct', connectionId: 'c3', modelId: 'gemini-4', effort: 'high' },
    legacyScrubbedCatalog,
  );
  assert.equal(legacyCaps.capabilitiesUnknown, true);
  assert.deepEqual(legacyCaps.displayEfforts, ['high']);
  const legacyReselect = resolvePickerRowSelectionPayload({
    targetSelection: { kind: 'direct', connectionId: 'c3', modelId: 'gemini-4' },
    isCurrentlySelected: true,
    hasActiveSelection: true,
    effort: 'high',
    fast: false,
    catalog: legacyScrubbedCatalog,
  });
  assert.deepEqual(legacyReselect, { kind: 'direct', connectionId: 'c3', modelId: 'gemini-4', effort: 'high' });

  // Flow/Schedule readout summary includes short effort and Fast tags.
  assert.equal(
    formatResolvedModelSummary({ label: 'GPT-5.5', effort: 'xhigh', fast: true }, 'zh-CN'),
    'GPT-5.5 · 超深 · 极速',
  );
  assert.equal(formatResolvedModelSummary({ label: 'GPT-5.5', effort: '', fast: false }, 'en'), 'GPT-5.5');
});
