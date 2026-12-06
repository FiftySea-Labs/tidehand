import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLegacyOptions, mapMobileAttentionIcon } from './helpers';

test('extractLegacyOptions parses string arrays and object label arrays while filtering empty entries', () => {
  assert.deepEqual(extractLegacyOptions(undefined), []);
  assert.deepEqual(extractLegacyOptions({ options: ['Alpha', '', 'Beta'] }), ['Alpha', 'Beta']);
  assert.deepEqual(extractLegacyOptions({ choices: [{ label: 'One' }, { label: '' }, { nope: true }, 'Two'] }), [
    'One',
    'Two',
  ]);
  assert.deepEqual(extractLegacyOptions({ options: 'not-an-array' }), []);
});

test('mapMobileAttentionIcon prioritizes shieldAlert for high-risk attentions and maps semantic icon kinds', () => {
  assert.equal(mapMobileAttentionIcon('terminal', true), 'shieldAlert');
  assert.equal(mapMobileAttentionIcon('file', true), 'shieldAlert');
  assert.equal(mapMobileAttentionIcon('terminal', false), 'fileCode');
  assert.equal(mapMobileAttentionIcon('file', false), 'fileText');
  assert.equal(mapMobileAttentionIcon('plug', false), 'layers');
  assert.equal(mapMobileAttentionIcon('globe', false), 'globe');
  assert.equal(mapMobileAttentionIcon('monitor', false), 'sidebar');
  assert.equal(mapMobileAttentionIcon('send', false), 'send');
  assert.equal(mapMobileAttentionIcon('server', false), 'database');
  assert.equal(mapMobileAttentionIcon('key', false), 'lock');
  assert.equal(mapMobileAttentionIcon('sliders', false), 'sliders');
  assert.equal(mapMobileAttentionIcon('bot', false), 'bots');
  assert.equal(mapMobileAttentionIcon('swap', false), 'flows');
  assert.equal(mapMobileAttentionIcon('help', false), 'alertCircle');
  assert.equal(mapMobileAttentionIcon('shield', false), 'shieldCheck');
});
