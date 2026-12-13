import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AVATAR_AMBIENT_BREATH_MS,
  AVATAR_IDLE_CYCLE_SECONDS,
  AVATAR_LIVE_STATES,
  AVATAR_POKE_DURATION_SECONDS,
  avatarAmbientDelayMs,
  avatarFrame,
  avatarPhaseOffset,
  avatarPresets,
  avatarStylePacks,
  groupedAvatarPresets,
  isAnimatedAvatarState,
  presetAvatar,
  sampleIdleBlink,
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

test('all 192 BOT and Flow presets animate in hero idle with staggered phases, hover wake, poke pulse, and Reduce Motion freeze', () => {
  const bots = avatarPresets('bot');
  const flows = avatarPresets('flow');
  assert.equal(bots.length, 128);
  assert.equal(flows.length, 64);

  // Verify natural blink timing covers both normal blinks and double-blink beats.
  assert.ok(sampleIdleBlink(2.3) > 0.9);
  assert.ok(sampleIdleBlink(6.9) > 0.9);
  assert.ok(sampleIdleBlink(7.18) > 0.9);
  assert.equal(sampleIdleBlink(0.5), 0);

  // Deterministic staggering stays bounded and differs across entities.
  const phaseA = avatarPhaseOffset('bot-alpha');
  const phaseB = avatarPhaseOffset('bot-beta');
  assert.equal(phaseA, avatarPhaseOffset('bot-alpha'));
  assert.notEqual(phaseA, phaseB);
  assert.ok(phaseA >= 0 && phaseA < AVATAR_IDLE_CYCLE_SECONDS);
  const delayA = avatarAmbientDelayMs('bot-alpha');
  const delayB = avatarAmbientDelayMs('bot-beta');
  assert.ok(delayA >= 0 && delayA < AVATAR_AMBIENT_BREATH_MS);
  assert.notEqual(delayA, delayB);

  for (const { id } of [...bots, ...flows]) {
    // 1. Focused hero idle animates smoothly across all 192 BOT and Flow presets.
    const heroFrames = [0, 0.9, 2.3, 3.4].map((t) =>
      JSON.stringify(avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, t })),
    );
    assert.ok(new Set(heroFrames).size > 2, `${id} hero idle should animate`);

    // 2. Phase stagger shifts concurrent idle poses at the same timestamp.
    const f0 = JSON.stringify(avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, t: 0.4, phase: 0 }));
    const f1 = JSON.stringify(
      avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, t: 0.4, phase: 1.7 }),
    );
    assert.notEqual(f0, f1, `${id} phase offset should stagger concurrent idle frames`);

    // 3. Hover greeting and click poke produce distinct lively poses on idle BOTs.
    const rest = JSON.stringify(avatarFrame(id, { size: 40, dark: false, state: 'idle', hero: false, t: 0 }));
    const hovered = JSON.stringify(
      avatarFrame(id, { size: 40, dark: false, state: 'idle', hero: false, hovered: true, t: 0.2 }),
    );
    const poked = JSON.stringify(
      avatarFrame(id, {
        size: 68,
        dark: false,
        state: 'idle',
        hero: true,
        t: 0.2,
        pokeAge: AVATAR_POKE_DURATION_SECONDS * 0.4,
      }),
    );
    assert.notEqual(rest, hovered, `${id} hover greeting should wake idle BOT`);
    assert.notEqual(rest, poked, `${id} poke bounce should react on idle BOT`);

    // 4. Reduce Motion freezes idle, hover, and poke identically to static rest.
    const stillRest = JSON.stringify(
      avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, still: true }),
    );
    const stillHovered = JSON.stringify(
      avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, still: true, hovered: true, t: 1.2 }),
    );
    const stillPoked = JSON.stringify(
      avatarFrame(id, { size: 48, dark: false, state: 'idle', hero: true, still: true, pokeAge: 0.2, t: 1.2 }),
    );
    assert.equal(stillHovered, stillRest, `${id} Reduce Motion must freeze hover`);
    assert.equal(stillPoked, stillRest, `${id} Reduce Motion must freeze poke`);

    // 5. Non-idle states (e.g. waiting / error) are never masked by hover or poke.
    const waitingBase = JSON.stringify(
      avatarFrame(id, { size: 40, dark: false, state: 'waiting', hero: false, t: 0.2 }),
    );
    const waitingHovered = JSON.stringify(
      avatarFrame(id, { size: 40, dark: false, state: 'waiting', hero: false, hovered: true, pokeAge: 0.2, t: 0.2 }),
    );
    assert.equal(waitingHovered, waitingBase, `${id} waiting state must not be masked by hover/poke`);
  }
});
