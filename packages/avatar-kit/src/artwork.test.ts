import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AVATAR_LIVE_STATES,
  avatarFrame,
  avatarPresets,
  avatarStylePacks,
  groupedAvatarPresets,
  isAnimatedAvatarState,
  presetAvatar,
  shufflePreset,
} from './index';

const all = [...avatarPresets('bot'), ...avatarPresets('flow')];

test('both pickers provide the full ordered library in groups of eight and keep style-scoped shuffles distinct', () => {
  for (const kind of ['bot', 'flow'] as const) {
    const sections = groupedAvatarPresets(kind);
    assert.deepEqual(
      sections.flatMap(({ items }) => items),
      avatarPresets(kind),
    );
    for (const pack of avatarStylePacks(kind)) {
      assert.deepEqual(groupedAvatarPresets(kind, pack.id), pack.sections);
      const packItems = avatarPresets(kind, pack.id);
      assert.deepEqual(
        pack.sections.flatMap(({ items }) => items),
        packItems,
      );
      for (const item of packItems) {
        const next = shufflePreset(kind, presetAvatar(item.id), pack.id);
        assert.notEqual(next.id, item.id);
        assert.ok(
          packItems.some((candidate) => candidate.id === next.id),
          `Expected style-scoped shuffle to stay inside ${pack.id}`,
        );
      }
    }
    for (const { group, items, title } of sections) {
      assert.equal(items.length, 8);
      for (const [i, item] of items.entries()) {
        assert.equal(item.index, i);
        assert.equal(item.group, group);
        assert.equal(item.groupKey, title);
        assert.notEqual(shufflePreset(kind, presetAvatar(item.id)).id, item.id);
      }
    }
  }
});

test('artwork emits valid vector layers in all seven poses, at small and large sizes in both themes', () => {
  const silhouettes = new Set<string>();
  for (const { id } of all) {
    for (const dark of [false, true]) {
      for (const size of [14, 28, 42, 68]) {
        for (const state of AVATAR_LIVE_STATES) {
          const options = { dark, size, state, hero: size > 46, t: 1.3, age: 0.18 };
          const layers = avatarFrame(id, options);
          assert.ok(layers.length > 0, id);
          const data = JSON.stringify(layers);
          assert.doesNotMatch(data, /NaN|Infinity|undefined|null/, id);
          if (state === 'idle' && size === 42 && !dark) silhouettes.add(data);
          for (const layer of layers) {
            assert.ok(layer.d.startsWith('M'), id);
            assert.ok(layer.fill !== 'none' || layer.stroke !== 'none', id);
            assert.ok(layer.opacity >= 0 && layer.opacity <= 1, id);
            assert.match(layer.transform, /^matrix\([-0-9. ]+\)$/, id);
          }
        }
      }
    }
  }
  assert.equal(silhouettes.size, all.length);
});

test('only thinking and working animate continuously in lists and Reduce Motion freezes all transitions', () => {
  assert.deepEqual(AVATAR_LIVE_STATES.filter(isAnimatedAvatarState), ['working', 'thinking']);
  for (const { id } of all) {
    for (const state of AVATAR_LIVE_STATES) {
      const options = { size: 28, dark: false, state };
      const samples = [0, 0.4, 0.84, 1.55, 2.88].map((t) => JSON.stringify(avatarFrame(id, { ...options, t })));
      assert.equal(new Set(samples).size > 1, isAnimatedAvatarState(state), id + ' ' + state);
      const still = { ...options, hero: true, still: true };
      assert.deepEqual(
        avatarFrame(id, { ...still, t: 2.88, previous: 'working', age: 0.15 }),
        avatarFrame(id, { ...still, t: 0, age: 90 }),
        id + ' ' + state,
      );
    }
  }
});

test('all 96 new style-pack presets animate across every state (hero idle, active loops, transition arrivals, and distinct offline)', () => {
  const newStyles = ['editorial', 'origami', 'bauhaus', 'signal'] as const;
  for (const kind of ['bot', 'flow'] as const) {
    for (const style of newStyles) {
      for (const { id } of avatarPresets(kind, style)) {
        const heroIdleFrames = [0, 0.9, 2.1, 2.88].map((t) =>
          JSON.stringify(avatarFrame(id, { size: 64, dark: false, state: 'idle', hero: true, t })),
        );
        assert.ok(new Set(heroIdleFrames).size > 1, `${id} hero idle should animate`);

        for (const transition of ['waiting', 'done', 'error'] as const) {
          for (const hero of [true, false]) {
            const arrival = JSON.stringify(
              avatarFrame(id, { size: hero ? 48 : 28, dark: false, state: transition, hero, t: 0.2, age: 0.14 }),
            );
            const settled = JSON.stringify(
              avatarFrame(id, { size: hero ? 48 : 28, dark: false, state: transition, hero, t: 0.2, age: 100 }),
            );
            assert.notEqual(arrival, settled, `${id} ${transition} (hero=${hero}) should play an entrance animation`);
          }
        }

        const idle = JSON.stringify(avatarFrame(id, { size: 48, dark: false, state: 'idle', still: true }));
        const offline = JSON.stringify(avatarFrame(id, { size: 48, dark: false, state: 'offline', still: true }));
        assert.notEqual(idle, offline, `${id} offline pose should differ from idle`);
      }
    }
  }
});
