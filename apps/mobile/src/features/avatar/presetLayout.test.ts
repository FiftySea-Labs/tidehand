import assert from 'node:assert/strict';
import test from 'node:test';
import { groupedAvatarPresets } from '@tidehand/avatar-kit';
import { presetLayouts, presetScrollOffset } from './presetLayout';

test('the picker measures two-, three- and six-row sections and reveals the last row on short sheets', () => {
  for (const entity of ['bot', 'flow'] as const) {
    const layouts = presetLayouts(groupedAvatarPresets(entity, 'default'));
    const expanded = entity === 'bot' ? 8 : 4;
    assert.deepEqual(layouts[expanded - 1], { index: expanded - 1, length: 280, offset: (expanded - 1) * 280 });
    assert.deepEqual(layouts[expanded], { index: expanded, length: 200, offset: expanded * 280 });
    assert.equal(layouts.at(-1)?.offset, expanded * 280 + (layouts.length - expanded - 1) * 200);
    assert.equal(layouts.at(-1)?.length, 520);
    assert.equal(presetScrollOffset(280, 23, 200), 592);
    assert.equal(presetScrollOffset(280, 11, 200), 352);
    assert.equal(presetScrollOffset(280, 11, 300), 280);
    assert.equal(presetScrollOffset(280, 0, 200), 280);
    assert.equal(presetLayouts(groupedAvatarPresets(entity, 'origami'))[0].length, 200);
  }
});
