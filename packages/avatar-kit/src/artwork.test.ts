import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AVATAR_LIVE_STATES,
  avatarFrame,
  avatarPresets,
  groupedAvatarPresets,
  isAnimatedAvatarState,
  presetAvatar,
  shufflePreset,
} from './index';

const all = [...avatarPresets('bot'), ...avatarPresets('flow')];

test('both pickers provide the full ordered library in groups of eight and avoid shuffle repeats', () => {
  for (const kind of ['bot', 'flow'] as const) {
    const sections = groupedAvatarPresets(kind);
    assert.deepEqual(
      sections.flatMap(({ items }) => items),
      avatarPresets(kind),
    );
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
