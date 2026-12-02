import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Item, Runs, Store } from '../../shared/host';
import type { Bot } from './bots';
import { createBots } from './bots';
import type { Flow } from './flows';
import { createFlows } from './flows';

function createMemoryStore(): Store {
  let records = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map<string, Item>();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
}

const noopRuns = {
  create: () => {
    throw new Error('not used');
  },
  get: () => undefined,
  list: () => [],
  cancel: () => undefined,
} as unknown as Runs;

describe('BOT and Flow unified avatar persistence', () => {
  it('accepts unified 8 tones and legacy desktop/mobile aliases on bots.save', () => {
    const store = createMemoryStore();
    const bots = createBots(
      store,
      noopRuns,
      () => ({ epoch: 0, items: [] }),
      () => {},
    );

    const fromMobileAlias = bots.handlers['bots.save']({
      name: 'Mobile Bot',
      role: 'Helps on mobile',
      avatarColor: 'forest',
    }) as Bot;
    assert.equal(fromMobileAlias.avatarColor, 'sage');

    const fromDesktopAlias = bots.handlers['bots.save']({
      id: fromMobileAlias.id,
      expectedVersion: fromMobileAlias.version,
      name: 'Mobile Bot',
      role: 'Helps on mobile',
      avatarColor: 'slate',
    }) as Bot;
    assert.equal(fromDesktopAlias.avatarColor, 'cobalt');

    const withStructuredAvatar = bots.handlers['bots.save']({
      id: fromDesktopAlias.id,
      expectedVersion: fromDesktopAlias.version,
      name: 'Mobile Bot',
      role: 'Helps on mobile',
      avatar: { kind: 'tidekin', shape: 'cat', tone: 'violet' },
    }) as Bot;
    assert.deepEqual(withStructuredAvatar.avatar, { kind: 'tidekin', shape: 'cat', tone: 'violet' });
    assert.equal(withStructuredAvatar.avatarColor, 'violet');
  });

  it('persists Flow symbol avatars and rejects anthropomorphic BOT shapes on flows.save', () => {
    const store = createMemoryStore();
    const flows = createFlows(store, noopRuns);

    const saved = flows.handlers['flows.save']({
      name: 'Nightly Check',
      goal: 'Verify release health',
      steps: [{ id: 's1', instruction: 'Run health checks', required: true, kind: 'instruction' }],
      inputFields: [],
      output: 'Markdown summary',
      completion: 'All checks green',
      avatar: { kind: 'symbol', symbol: 'shield', tone: 'teal' },
    }) as Flow;
    assert.deepEqual(saved.avatar, { kind: 'symbol', symbol: 'shield', tone: 'teal' });

    assert.throws(() =>
      flows.handlers['flows.save']({
        id: saved.id,
        expectedVersion: saved.version,
        name: 'Nightly Check',
        goal: 'Verify release health',
        steps: saved.steps,
        inputFields: [],
        output: saved.output,
        completion: saved.completion,
        avatar: { kind: 'tidekin', shape: 'cat', tone: 'coral' },
      }),
    );
  });
});
