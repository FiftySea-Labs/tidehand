import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { presetAvatar } from '@tidehand/avatar-kit';
import type { Item, Runs, Store } from '../../shared/host';
import type { Bot } from './bots';
import { createBots } from './bots';
import type { Flow } from './flows';
import { createFlows } from './flows';
import { createPortability } from './portability';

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
      avatar: presetAvatar('koala'),
    }) as Bot;
    assert.deepEqual(withStructuredAvatar.avatar, presetAvatar('koala'));
    assert.equal(withStructuredAvatar.avatarColor, 'violet');
  });

  const flowInput = {
    name: 'Nightly Check',
    goal: 'Verify release health',
    steps: [{ id: 's1', instruction: 'Run health checks', required: true, kind: 'instruction' }],
    inputFields: [],
    output: 'Markdown summary',
    completion: 'All checks green',
  };
  const botInput = { name: 'Helper', role: 'Summarize notes' };
  const openBots = (store: Store) =>
    createBots(
      store,
      noopRuns,
      () => ({ epoch: 0, items: [] }),
      () => {},
    );

  it('resets existing rows in place, including archived images, without touching history or later choices', () => {
    const store = createMemoryStore();
    const original = { id: 'old', createdAt: 100, updatedAt: 250, version: 6, archived: false };
    const oldImage = { kind: 'image', assetId: 'a'.repeat(64), mimeType: 'image/webp', tone: 'ink' };
    store.put('bots', { ...original, ...botInput, avatarColor: 'sage', avatar: oldImage });
    store.put('bots', { ...original, ...botInput, id: 'archived', archived: true, avatar: oldImage });
    store.put('bots', { ...original, ...botInput, id: 'empty' });
    const oldFlow = { ...original, ...flowInput, avatar: { kind: 'symbol', symbol: 'clock', tone: 'teal' } };
    store.put('flows', oldFlow);
    store.put('flow_definition_versions', { id: 'old:6', flowId: 'old', definition: oldFlow });
    const bots = openBots(store);
    const flows = createFlows(store, noopRuns);
    for (const row of store.list<Bot>('bots')) {
      assert.deepEqual(row.avatar, presetAvatar('breaker'));
      assert.equal(row.avatarColor, 'coral');
      assert.equal(row.updatedAt, 250);
      assert.equal(row.version, 6);
    }
    assert.deepEqual(flows.get('old'), { ...oldFlow, avatar: presetAvatar('sequence') });
    assert.deepEqual(store.get('flow_definition_versions', 'old:6')?.definition, oldFlow);
    const image = { ...oldImage, version: 2 };
    bots.handlers['bots.save']({ ...botInput, id: 'old', expectedVersion: 6, avatar: image });
    flows.save({ id: 'old', expectedVersion: 6, avatar: presetAvatar('database') });
    assert.deepEqual(openBots(store).get('old').avatar, image);
    assert.deepEqual(createFlows(store, noopRuns).get('old').avatar, presetAvatar('database'));
  });

  it('allocates unused BOT and Flow presets within the save transaction and respects explicit choices', () => {
    const store = createMemoryStore();
    const bots = openBots(store);
    const saveBot = bots.handlers['bots.save'];
    const flows = createFlows(store, noopRuns);
    assert.deepEqual((saveBot(botInput) as Bot).avatar, presetAvatar('breaker'));
    assert.deepEqual((saveBot(botInput) as Bot).avatar, presetAvatar('blue-whale'));
    assert.deepEqual(
      (saveBot({ ...botInput, avatar: presetAvatar('breaker') }) as Bot).avatar,
      presetAvatar('breaker'),
    );
    assert.deepEqual(flows.save(flowInput).avatar, presetAvatar('sequence'));
    assert.deepEqual(flows.save(flowInput).avatar, presetAvatar('split'));
    assert.throws(() => saveBot({ ...botInput, avatar: presetAvatar('join') }), /INVALID_FIELD/);
    assert.throws(() => saveBot({ ...botInput, avatar: { kind: 'initials', tone: 'ink' } }), /INVALID_FIELD/);
    assert.throws(() => flows.save({ ...flowInput, avatar: presetAvatar('fox') }), /INVALID_FIELD/);
    assert.throws(
      () => flows.save({ ...flowInput, avatar: { kind: 'preset', id: 'unknown', tone: 'coral' } }),
      /INVALID_FIELD/,
    );
  });

  it('treats picker and full-form avatar edits as metadata and preserves the current choice on rollback', () => {
    const store = createMemoryStore();
    const flows = createFlows(store, noopRuns);
    const saved = flows.save({ ...flowInput, avatar: presetAvatar('route') });
    const picked = flows.save({ id: saved.id, expectedVersion: 1, avatar: presetAvatar('timer') });
    assert.deepEqual(picked, { ...saved, avatar: presetAvatar('timer') });
    assert.throws(() => flows.save({ id: saved.id, expectedVersion: 0, avatar: presetAvatar('timer') }));
    assert.throws(() => flows.save({ id: saved.id, expectedVersion: 1, avatar: presetAvatar('fox') }), /INVALID_FIELD/);
    const edited = flows.save({ ...picked, expectedVersion: 1, avatar: presetAvatar('database') });
    assert.deepEqual(edited, { ...saved, avatar: presetAvatar('database') });
    assert.equal(store.list('flow_definition_versions').length, 1);
    const changed = flows.save({ ...edited, name: 'New goal', expectedVersion: 1, avatar: presetAvatar('files') });
    assert.equal(changed.version, 2);
    assert.equal(changed.name, 'New goal');
    const rollback = flows.rollbackVersion({ flowId: saved.id, targetVersion: 1, expectedVersion: 2 });
    assert.equal(rollback.version, 3);
    assert.equal(rollback.name, saved.name);
    assert.deepEqual(rollback.avatar, presetAvatar('files'));
  });

  it('round-trips portable choices and strips host-local assets and legacy Flow artwork', () => {
    const store = createMemoryStore();
    const bots = openBots(store);
    const flows = createFlows(store, noopRuns);
    const portability = createPortability(store, bots, flows);
    const bot = bots.handlers['bots.save']({ ...botInput, avatar: presetAvatar('bee') }) as Bot;
    const exported = portability.handlers['portability.exportEntity']({ kind: 'bot', id: bot.id }) as {
      zipBase64: string;
    };
    const imported = portability.handlers['portability.importEntity']({ zipBase64: exported.zipBase64 }) as {
      entity: Bot;
    };
    assert.deepEqual(imported.entity.avatar, bot.avatar);
    const flow = flows.save({ ...flowInput, avatar: presetAvatar('pen') });
    const file = flows.handlers['flows.exportFile']({ id: flow.id }) as { flow: Record<string, unknown> };
    assert.deepEqual(file.flow.avatar, flow.avatar);
    for (const avatar of [
      undefined,
      { kind: 'symbol', symbol: 'clock', tone: 'teal' },
      { kind: 'image', version: 2, assetId: 'b'.repeat(64), mimeType: 'image/webp', tone: 'ink' },
    ]) {
      const result = flows.handlers['flows.importFile']({ flow: { ...file.flow, avatar } }) as { flow: Flow };
      assert.deepEqual(result.flow.avatar, presetAvatar('sequence'));
    }
  });
});
