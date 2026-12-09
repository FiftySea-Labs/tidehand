import assert from 'node:assert/strict';
import test from 'node:test';
import { scanMarkdownFences } from './markdown-fences';

test('scanMarkdownFences handles empty code blocks without swallowing trailing prose', () => {
  const md = 'Before\n```ts\n```\nAfter text that must survive';
  const chunks = scanMarkdownFences(md);
  assert.deepEqual(chunks, [
    { kind: 'prose', text: 'Before' },
    { kind: 'fence', info: 'ts', lang: 'ts', code: '', closed: true },
    { kind: 'prose', text: 'After text that must survive' },
  ]);
});

test('scanMarkdownFences supports consecutive fences, tilde/4-backtick fences, info attrs, and closing >= opening length', () => {
  const md = [
    '~~~~svg title="Peak"',
    '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    '~~~~~',
    '````md',
    '```js',
    'const x = 1;',
    '```',
    '````',
    'Tail',
  ].join('\n');
  const chunks = scanMarkdownFences(md);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0]!.kind, 'fence');
  if (chunks[0]!.kind === 'fence') {
    assert.equal(chunks[0]!.lang, 'svg');
    assert.equal(chunks[0]!.closed, true);
  }
  assert.equal(chunks[1]!.kind, 'fence');
  if (chunks[1]!.kind === 'fence') {
    assert.equal(chunks[1]!.lang, 'md');
    assert.ok(chunks[1]!.code.includes('const x = 1;'));
  }
  assert.deepEqual(chunks[2], { kind: 'prose', text: 'Tail' });
});
