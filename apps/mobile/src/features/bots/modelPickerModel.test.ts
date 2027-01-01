import assert from 'node:assert/strict';
import test from 'node:test';
import { MODEL_PICKER_PREFS_CAPABILITY } from '@tidehand/remote-protocol';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';
import type { MobileModelCatalog } from './botChatTypes';
import {
  bindMobileModelPickerPrefsStorage,
  buildLocalModelPickerScopeKey,
  readLocalModelPickerPrefs,
  recordLocalModelPickerRecent,
  removeLocalModelPickerPrefsForHost,
  resetMobileModelPickerPrefsStoreForTests,
  toggleLocalModelPickerFavorite,
} from './mobileModelPickerPrefsStore';
import {
  buildMobileModelPickerCatalog,
  buildMobileModelPickerRows,
  buildMobileModelPickerTabs,
  extractConnectionQuotaRemainingPercent,
  getPickerSelectionIdentity,
  resolveInitialPickerTab,
  toCanonicalPickerSelection,
} from './modelPickerModel';
import { resolveEffectiveModelSelection } from './modelSelection';
import { toMobileSelectionKey } from './sessionModelPickerLogic';

const FULL_CATALOG: MobileModelCatalog = {
  connections: [
    {
      id: 'conn-oa-1',
      name: 'OpenAI #1',
      kind: 'codex',
      enabled: true,
      quota: {
        windows: [{ label: '5h', remaining: 12.4, resetsAt: Date.now() + 60_000, models: ['gpt-5.4'] }],
      },
    },
    { id: 'conn-oa-2', name: 'OpenAI #2', kind: 'codex', enabled: true },
    {
      id: 'conn-ag',
      name: 'Antigravity',
      kind: 'antigravity',
      enabled: true,
      quota: {
        windows: [{ label: 'Daily', remaining: 84, resetsAt: Date.now() + 3_600_000 }],
      },
    },
    { id: 'conn-anth', name: 'Anthropic', kind: 'claude', enabled: true },
  ],
  models: [
    {
      id: 'gpt-5.4',
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      connectionId: 'conn-oa-1',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      fast: true,
      available: true,
    },
    {
      id: 'gpt-5.4',
      modelId: 'gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      connectionId: 'conn-oa-2',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      fast: true,
      available: true,
    },
    {
      id: 'gpt-5.4-mini',
      modelId: 'gpt-5.4-mini',
      modelKey: 'openai/gpt-5.4-mini',
      name: 'GPT-5.4 Mini',
      connectionId: 'conn-oa-1',
      efforts: ['low', 'medium'],
      available: true,
    },
    {
      id: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      modelKey: 'google/gemini-4-neon',
      name: 'Gemini 4 Neon',
      connectionId: 'conn-ag',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      available: true,
    },
    {
      id: 'claude-sonnet-4',
      modelId: 'claude-sonnet-4',
      modelKey: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      connectionId: 'conn-anth',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      available: true,
    },
    {
      id: 'claude-opus-5',
      modelId: 'claude-opus-5',
      modelKey: 'anthropic/claude-opus-5',
      name: 'Claude Opus 5',
      connectionId: 'conn-anth',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      available: true,
    },
  ],
  routes: [
    {
      id: 'pool-openai',
      name: 'OpenAI',
      kind: 'providerRoute',
      automatic: true,
      enabled: true,
      candidates: [
        { connectionId: 'conn-oa-1', enabled: true },
        { connectionId: 'conn-oa-2', enabled: true },
      ],
    },
    {
      id: 'route-writing',
      name: 'Daily Writing Route',
      kind: 'modelRoute',
      enabled: true,
      candidates: [
        { connectionId: 'conn-anth', modelId: 'claude-sonnet-4', enabled: true },
        { connectionId: 'conn-ag', modelId: 'gemini-4-neon', enabled: true },
      ],
    },
  ],
  pickerPrefs: {
    favorites: [
      { kind: 'providerRoute', routeId: 'pool-openai', modelKey: 'openai/gpt-5.4' },
      { kind: 'direct', connectionId: 'conn-ag', modelId: 'gemini-4-neon' },
      { kind: 'modelRoute', routeId: 'route-writing' },
      // Dead/removed entry should be filtered out cleanly:
      { kind: 'direct', connectionId: 'conn-removed', modelId: 'gone' },
    ],
    recent: [
      { kind: 'direct', connectionId: 'conn-anth', modelId: 'claude-opus-5' },
      { kind: 'providerRoute', routeId: 'pool-openai', modelKey: 'openai/gpt-5.4' },
    ],
  },
};

test('MOBILE_REMOTE_CAPABILITIES advertises model-picker-prefs-v1', () => {
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes(MODEL_PICKER_PREFS_CAPABILITY), true);
});

test('buildMobileModelPickerCatalog resolves favorites across direct, modelRoute, and auto-merged providerRoute pools', () => {
  const model = buildMobileModelPickerCatalog({
    catalog: FULL_CATALOG,
    language: 'en',
  });

  // Auto-merged OpenAI pool folds conn-oa-1 and conn-oa-2 so GPT-5.4 appears once under OpenAI.
  assert.deepEqual(
    model.sourceSections.map((s) => s.title),
    ['OpenAI', 'Antigravity', 'Anthropic'],
  );
  const openAiPool = model.sourceSections.find((s) => s.key === 'provider:pool-openai');
  assert.ok(openAiPool);
  assert.deepEqual(
    openAiPool.choices.map((c) => c.identity),
    ['providerRoute:pool-openai:openai/gpt-5.4', 'providerRoute:pool-openai:openai/gpt-5.4-mini'],
  );

  // Favorites include all 3 kinds and drop the dead connection entry.
  assert.deepEqual(
    model.favoriteChoices.map((c) => c.identity),
    ['providerRoute:pool-openai:openai/gpt-5.4', 'direct:conn-ag:gemini-4-neon', 'modelRoute:route-writing'],
  );
  assert.equal(resolveInitialPickerTab(model.favoriteChoices.length), 'favorites');
  assert.equal(resolveInitialPickerTab(0), 'all');

  // Quota percentages are surfaced accurately for owner connections.
  assert.equal(model.favoriteChoices[0]?.quotaRemainingPercent, 12);
  assert.equal(model.favoriteChoices[1]?.quotaRemainingPercent, 84);

  // Tabs begin with Favorites -> Recent -> All -> Routes -> individual source pills.
  const tabs = buildMobileModelPickerTabs({ model, language: 'zh-CN' });
  assert.deepEqual(
    tabs.map((t) => t.key),
    ['favorites', 'recent', 'all', 'routes', 'provider:pool-openai', 'connection:conn-ag', 'connection:conn-anth'],
  );
  assert.equal(tabs[0]?.count, 3);
  assert.equal(tabs[1]?.count, 2);
});

test('providerRoute selectionKey distinguishes sibling models within the same pool', () => {
  const gpt54 = { kind: 'providerRoute', routeId: 'pool-openai', modelKey: 'openai/gpt-5.4' };
  const gptMini = { kind: 'providerRoute', routeId: 'pool-openai', modelKey: 'openai/gpt-5.4-mini' };

  assert.equal(toMobileSelectionKey(gpt54), 'providerRoute:pool-openai:openai/gpt-5.4');
  assert.equal(toMobileSelectionKey(gptMini), 'providerRoute:pool-openai:openai/gpt-5.4-mini');
  assert.notEqual(toMobileSelectionKey(gpt54), toMobileSelectionKey(gptMini));

  const resolved = resolveEffectiveModelSelection({
    sessionSelection: gpt54,
    catalog: FULL_CATALOG,
    language: 'en',
  });
  assert.equal(resolved.selectionKey, 'providerRoute:pool-openai:openai/gpt-5.4');
  assert.equal(resolved.label, 'GPT-5.4');
  assert.equal(resolved.providerName, 'OpenAI');
});

test('global search supports multi-token queries, deduplicates results, and ranks favorites first', () => {
  const model = buildMobileModelPickerCatalog({
    catalog: FULL_CATALOG,
    language: 'en',
  });

  // Search "gpt" matches both GPT-5.4 (favorited) and GPT-5.4 Mini (not favorited) with zero duplicates.
  const gptRows = buildMobileModelPickerRows({
    model,
    activeTab: 'favorites',
    searchQuery: 'gpt',
    language: 'en',
  });
  assert.equal(gptRows.length, 2);
  assert.equal(gptRows[0]?.kind, 'choice');
  assert.equal(gptRows[1]?.kind, 'choice');
  if (gptRows[0]?.kind === 'choice' && gptRows[1]?.kind === 'choice') {
    assert.equal(gptRows[0].choice.identity, 'providerRoute:pool-openai:openai/gpt-5.4');
    assert.equal(gptRows[0].choice.isFavorite, true);
    assert.equal(gptRows[0].mixedView, true);
    assert.equal(gptRows[1].choice.identity, 'providerRoute:pool-openai:openai/gpt-5.4-mini');
    assert.equal(gptRows[1].choice.isFavorite, false);
  }

  // Multi-token search across model name + source name:
  const multiTokenRows = buildMobileModelPickerRows({
    model,
    activeTab: 'all',
    searchQuery: 'anthropic opus',
    language: 'en',
  });
  assert.equal(multiTokenRows.length, 1);
  if (multiTokenRows[0]?.kind === 'choice') {
    assert.equal(multiTokenRows[0].choice.identity, 'direct:conn-anth:claude-opus-5');
  }
});

test('non-owner scrubbed catalog hides source/route tabs while supporting local favorites and search', () => {
  const scrubbedCatalog: MobileModelCatalog = {
    connections: [],
    connectionsScrubbed: true,
    models: [
      { id: 'claude-sonnet-4', modelId: 'claude-sonnet-4', name: 'Claude Sonnet 4', connectionId: 'c1' },
      { id: 'gemini-4-neon', modelId: 'gemini-4-neon', name: 'Gemini 4 Neon', connectionId: 'c2' },
    ],
    routes: [],
  };

  const localPrefs = {
    favorites: [{ kind: 'direct', connectionId: 'c2', modelId: 'gemini-4-neon' }],
    recent: [],
  };
  const model = buildMobileModelPickerCatalog({
    catalog: scrubbedCatalog,
    pickerPrefs: localPrefs,
    language: 'en',
  });

  assert.equal(model.isScrubbed, true);
  assert.equal(model.favoriteChoices.length, 1);
  assert.equal(model.favoriteChoices[0]?.identity, 'direct:c2:gemini-4-neon');

  const tabs = buildMobileModelPickerTabs({ model, language: 'en' });
  assert.deepEqual(
    tabs.map((t) => t.key),
    ['favorites', 'all'],
  );
});

test('extractConnectionQuotaRemainingPercent isolates multi-pool quotas, ignores expired windows, and scopes by modelId', () => {
  const now = 1_000_000;
  const quota = {
    windows: [
      { label: 'Expired', remaining: 5, resetsAt: now - 10, models: ['gpt-5.4'] },
      { label: '5h', remaining: 42.6, resetsAt: now + 60_000, models: ['gpt-5.4'] },
      { label: 'Other', remaining: 10, resetsAt: now + 60_000, models: ['other-model'] },
      { label: 'Global', remaining: 75, resetsAt: now + 60_000 },
    ],
  };
  assert.equal(extractConnectionQuotaRemainingPercent(quota, 'gpt-5.4', now), 43);
  // Unknown model must inherit only unscoped global windows (75), never another model's explicit window (10).
  assert.equal(extractConnectionQuotaRemainingPercent(quota, 'unmatched-model', now), 75);

  // Antigravity dual-pool isolation: Gemini low quota (10%) never bleeds into Claude/GPT pool (85%).
  const dualPoolQuota = {
    windows: [
      { label: 'Gemini pool', pool: 'gemini', remaining: 10, resetsAt: now + 60_000 },
      { label: 'Claude / GPT pool', pool: 'claude_gpt', remaining: 85, resetsAt: now + 60_000 },
    ],
  };
  assert.equal(extractConnectionQuotaRemainingPercent(dualPoolQuota, 'claude-sonnet-4', now), 85);
  assert.equal(extractConnectionQuotaRemainingPercent(dualPoolQuota, 'gemini-4-neon', now), 10);
  assert.equal(extractConnectionQuotaRemainingPercent(dualPoolQuota, 'deepseek-r1', now), undefined);

  // Label-inferred pool isolation when explicit `pool` field is omitted:
  const labelPoolQuota = {
    windows: [
      { label: 'Gemini', remaining: 8, resetsAt: now + 60_000 },
      { label: 'Claude / Third-party', remaining: 90, resetsAt: now + 60_000 },
    ],
  };
  assert.equal(extractConnectionQuotaRemainingPercent(labelPoolQuota, 'claude-opus-5', now), 90);
  assert.equal(extractConnectionQuotaRemainingPercent(labelPoolQuota, 'gemini-4-helium', now), 8);
});

test('providerRoute removed single model, removed route, and hidden-only empty modelRoute fail closed cleanly', () => {
  const catalogWithEdgeRoutes: MobileModelCatalog = {
    connections: [{ id: 'conn-oa', name: 'OpenAI', kind: 'codex', enabled: true }],
    models: [
      {
        id: 'gpt-5.4',
        modelId: 'gpt-5.4',
        modelKey: 'openai/gpt-5.4',
        name: 'GPT-5.4',
        connectionId: 'conn-oa',
        available: true,
      },
      {
        id: 'hidden-only',
        modelId: 'hidden-only',
        modelKey: 'openai/hidden-only',
        name: 'Hidden Only',
        connectionId: 'conn-oa',
        hidden: true,
        available: true,
      },
    ],
    routes: [
      {
        id: 'pool-oa',
        name: 'OpenAI',
        kind: 'providerRoute',
        automatic: true,
        enabled: true,
        candidates: [{ connectionId: 'conn-oa', enabled: true }],
      },
      {
        id: 'route-removed',
        name: 'Removed Route',
        kind: 'modelRoute',
        enabled: true,
        removed: true,
        candidates: [{ connectionId: 'conn-oa', modelId: 'gpt-5.4', enabled: true }],
      },
      {
        id: 'route-empty-shell',
        name: 'Empty Shell Route',
        kind: 'modelRoute',
        enabled: true,
        candidates: [{ connectionId: 'conn-oa', modelId: 'hidden-only', enabled: true }],
      },
    ],
    pickerPrefs: {
      favorites: [{ kind: 'modelRoute', routeId: 'route-empty-shell' }],
      recent: [],
    },
  };

  // Single removed modelKey inside an otherwise active providerRoute pool must report unavailable: true.
  const removedPoolMember = resolveEffectiveModelSelection({
    sessionSelection: { kind: 'providerRoute', routeId: 'pool-oa', modelKey: 'openai/removed-model' },
    catalog: catalogWithEdgeRoutes,
    language: 'en',
  });
  assert.equal(removedPoolMember.unavailable, true);

  // Soft-deleted route (`removed: true`) must report unavailable: true.
  const removedRoute = resolveEffectiveModelSelection({
    sessionSelection: { kind: 'modelRoute', routeId: 'route-removed' },
    catalog: catalogWithEdgeRoutes,
    language: 'en',
  });
  assert.equal(removedRoute.unavailable, true);

  // Empty-shell modelRoute whose candidates are all hidden must be excluded from routeChoices & favoriteChoices.
  const pickerModel = buildMobileModelPickerCatalog({
    catalog: catalogWithEdgeRoutes,
    language: 'en',
  });
  assert.deepEqual(pickerModel.routeChoices, []);
  assert.deepEqual(pickerModel.favoriteChoices, []);
});

test('mobileModelPickerPrefsStore isolates scopes per host+principal, persists cleanly, and clears on host removal', () => {
  resetMobileModelPickerPrefsStoreForTests();
  const backing = new Map<string, string>();
  bindMobileModelPickerPrefsStorage(() => ({
    getItemSync: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
  }));

  try {
    const scopeHostA = buildLocalModelPickerScopeKey({ hostId: 'host-a', principalId: 'member-1' });
    const scopeHostB = buildLocalModelPickerScopeKey({ hostId: 'host-b', principalId: 'member-1' });
    const scopeDemo = buildLocalModelPickerScopeKey({ demoMode: true, hostId: 'host-a' });
    assert.equal(scopeDemo, '__demo__');

    // Canonicalization strips effort/fast so starring the same model with different effort toggles cleanly.
    const sel = { kind: 'direct', connectionId: 'c1', modelId: 'm1', effort: 'high', fast: true };
    assert.deepEqual(toCanonicalPickerSelection(sel), { kind: 'direct', connectionId: 'c1', modelId: 'm1' });
    assert.equal(getPickerSelectionIdentity(sel), 'direct:c1:m1');

    toggleLocalModelPickerFavorite(scopeHostA, sel);
    recordLocalModelPickerRecent(scopeHostA, sel);
    toggleLocalModelPickerFavorite(scopeHostB, { kind: 'direct', connectionId: 'c2', modelId: 'm2' });

    assert.equal(readLocalModelPickerPrefs(scopeHostA).favorites.length, 1);
    assert.equal(readLocalModelPickerPrefs(scopeHostA).recent.length, 1);
    assert.equal(readLocalModelPickerPrefs(scopeHostB).favorites.length, 1);
    assert.equal(readLocalModelPickerPrefs(scopeDemo).favorites.length, 0);

    // Toggling again removes from favorites.
    toggleLocalModelPickerFavorite(scopeHostA, { kind: 'direct', connectionId: 'c1', modelId: 'm1' });
    assert.equal(readLocalModelPickerPrefs(scopeHostA).favorites.length, 0);

    // Removing host-a clears host-a entries while preserving host-b.
    removeLocalModelPickerPrefsForHost('host-a');
    assert.equal(readLocalModelPickerPrefs(scopeHostA).recent.length, 0);
    assert.equal(readLocalModelPickerPrefs(scopeHostB).favorites.length, 1);
  } finally {
    resetMobileModelPickerPrefsStoreForTests();
  }
});

test('mobileModelPickerPrefsStore strips revoked host entries even when removed before async hydration finishes', async () => {
  resetMobileModelPickerPrefsStoreForTests();
  let resolveRead!: (value: string | null) => void;
  let persistedValue: string | null = null;
  const storedBeforeBoot = JSON.stringify({
    'host-revoked::member-1': {
      favorites: [{ kind: 'direct', connectionId: 'c1', modelId: 'm1' }],
      recent: [],
    },
    'host-keep::member-1': {
      favorites: [{ kind: 'direct', connectionId: 'c2', modelId: 'm2' }],
      recent: [],
    },
  });
  bindMobileModelPickerPrefsStorage(() => ({
    getItem: () =>
      new Promise<string | null>((resolve) => {
        resolveRead = resolve;
      }),
    setItem: (_k, v) => {
      persistedValue = v;
    },
  }));

  try {
    // Revocation happens before async hydration resolves.
    removeLocalModelPickerPrefsForHost('host-revoked');
    resolveRead(storedBeforeBoot);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(readLocalModelPickerPrefs('host-revoked::member-1').favorites.length, 0);
    assert.equal(readLocalModelPickerPrefs('host-keep::member-1').favorites.length, 1);
    assert.ok(persistedValue);
    assert.equal(String(persistedValue).includes('host-revoked'), false);
    assert.equal(String(persistedValue).includes('host-keep'), true);
  } finally {
    resetMobileModelPickerPrefsStoreForTests();
  }
});
