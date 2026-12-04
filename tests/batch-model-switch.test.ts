import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelSelection } from '../src/shared/host';
import type { Bot } from '../src/renderer/features/bots/live-types';
import {
  planBatchModelSwitch,
  runBatchModelSwitch,
  summarizeBatchModelSwitch,
  undoBatchModelSwitch,
} from '../src/renderer/features/settings/batch-model-switch';
import type { ModelDirectory } from '../src/renderer/features/settings/model-types';

const DIRECTORY: ModelDirectory = {
  connections: [
    { id: 'c-openai', version: 1, name: 'OpenAI', kind: 'codex', enabled: true, identityEpoch: 1, hasCredential: true },
    { id: 'c-off', version: 1, name: 'Paused', kind: 'pi', enabled: false, identityEpoch: 1, hasCredential: false },
  ],
  models: [
    { id: 'm-gpt5', connectionId: 'c-openai', name: 'GPT-5', modelKey: 'gpt-5', available: true },
    { id: 'm-old', connectionId: 'c-openai', name: 'GPT-4o', modelKey: 'gpt-4o', available: true },
  ],
  routes: [
    {
      id: 'route-smart',
      version: 1,
      name: 'Smart Fallback',
      kind: 'modelRoute',
      strategy: 'auto',
      autoFallback: true,
      enabled: true,
      candidates: [],
    },
  ],
};

const TARGET_DIRECT: ModelSelection = { kind: 'direct', connectionId: 'c-openai', modelId: 'm-gpt5' };
const TARGET_ROUTE: ModelSelection = { kind: 'modelRoute', routeId: 'route-smart' };

function makeBot(id: string, name: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'Assistant',
    archived: false,
    updatedAt: 1,
    ...overrides,
  };
}

test('planBatchModelSwitch classifies will_change, unchanged, archived, and unavailable targets', () => {
  const bots: Bot[] = [
    makeBot('b1', 'Harbor'),
    makeBot('b2', 'Quill', { selection: TARGET_DIRECT }),
    makeBot('b3', 'OldBot', { archived: true }),
  ];

  const plan = planBatchModelSwitch(bots, TARGET_DIRECT, DIRECTORY);
  assert.equal(plan[0]?.status, 'will_change');
  assert.equal(plan[1]?.status, 'unchanged');
  assert.equal(plan[2]?.status, 'skipped');
  assert.equal(plan[2]?.reason, 'archived');

  const routePlan = planBatchModelSwitch([bots[0]!], TARGET_ROUTE, DIRECTORY);
  assert.equal(routePlan[0]?.status, 'will_change');

  const unavailablePlan = planBatchModelSwitch(
    [bots[0]!],
    { kind: 'direct', connectionId: 'c-off', modelId: 'missing' },
    DIRECTORY,
  );
  assert.equal(unavailablePlan[0]?.status, 'skipped');
  assert.equal(unavailablePlan[0]?.reason, 'target_unavailable');
});

test('runBatchModelSwitch executes sequentially, isolates per-BOT errors, and supports one-click undo', async () => {
  const prevSel: ModelSelection = { kind: 'direct', connectionId: 'c-openai', modelId: 'm-old' };
  const bots: Bot[] = [
    makeBot('b1', 'Harbor', { version: 2 }),
    makeBot('b2', 'ConflictBot', { version: 3, selection: prevSel }),
    makeBot('b3', 'Atlas', { version: 4, selection: prevSel }),
  ];

  const calls: Array<{ id: string; selection: ModelSelection | null; version: number }> = [];

  const results = await runBatchModelSwitch({
    bots,
    selectedBotIds: new Set(['b1', 'b2', 'b3']),
    target: TARGET_DIRECT,
    directory: DIRECTORY,
    saveBot: async ({ bot, selection }) => {
      calls.push({ id: bot.id, selection, version: bot.version });
      if (bot.id === 'b2') throw new Error('VERSION_CONFLICT');
      return { version: bot.version + 1 };
    },
  });

  const summary = summarizeBatchModelSwitch(results);
  assert.deepEqual(summary, { total: 3, updated: 2, unchanged: 0, skipped: 0, failed: 1 });
  assert.deepEqual(
    calls.map((c) => c.id),
    ['b1', 'b2', 'b3'],
  );

  // Undo restores b1 to null (default inheritance) and b3 to prevSel with incremented versions
  const undoCalls: Array<{ id: string; selection: ModelSelection | null; version: number }> = [];
  const undoResults = await undoBatchModelSwitch({
    results,
    botsById: new Map(bots.map((b) => [b.id, b])),
    saveBot: async ({ bot, selection }) => {
      undoCalls.push({ id: bot.id, selection, version: bot.version });
      return { version: bot.version + 1 };
    },
  });

  assert.equal(undoResults.filter((r) => r.status === 'updated').length, 2);
  assert.deepEqual(undoCalls, [
    { id: 'b1', selection: null, version: 3 },
    { id: 'b3', selection: prevSel, version: 5 },
  ]);
});
