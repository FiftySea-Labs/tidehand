import assert from 'node:assert/strict';
import test from 'node:test';
import { parseInlineSpans, parseRichBlocks } from './features/bots/botChatStore';
import { validateFlowInputs } from './features/flows/flowStore';
import { resolveMobileTheme } from './theme/tokens';

test('M07 P0-B: resolveMobileTheme uses platform-appropriate monospace font', () => {
  const iosTheme = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
    platform: 'ios',
  });
  const androidTheme = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
    platform: 'android',
  });

  assert.equal(iosTheme.typography.fontMono, 'Menlo');
  assert.equal(androidTheme.typography.fontMono, 'monospace');
});

test('M09 P0-B: parseRichBlocks handles headings, lists, blockquotes, tables, code, and paragraphs', () => {
  const md = [
    '# Release Summary',
    '',
    'Paragraph with **bold**, *italic*, `inline`, and [docs](https://tidehand.app).',
    '',
    '> Zero-egress mobile rendering',
    '',
    '- First item',
    '- Second item',
    '',
    '1. Step one',
    '2. Step two',
    '',
    '| Milestone | Status |',
    '| --- | --- |',
    '| M09 | Done |',
    '| M11 | Done |',
    '',
    '```ts',
    'export const ok = true;',
    '```',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'paragraph', 'blockquote', 'list', 'list', 'table', 'code'],
  );

  assert.equal(blocks[0]!.kind === 'heading' && blocks[0]!.level, 1);
  assert.equal(blocks[0]!.kind === 'heading' && blocks[0]!.text, 'Release Summary');
  assert.equal(blocks[3]!.kind === 'list' && blocks[3]!.ordered, false);
  assert.deepEqual(blocks[3]!.kind === 'list' ? blocks[3]!.items : [], ['First item', 'Second item']);
  assert.equal(blocks[4]!.kind === 'list' && blocks[4]!.ordered, true);
  assert.deepEqual(blocks[5]!.kind === 'table' ? blocks[5]!.headers : [], ['Milestone', 'Status']);
  assert.deepEqual(blocks[5]!.kind === 'table' ? blocks[5]!.rows : [], [
    ['M09', 'Done'],
    ['M11', 'Done'],
  ]);
  assert.equal(blocks[6]!.kind === 'code' && blocks[6]!.language, 'ts');

  const spans = parseInlineSpans('Use **bold**, *italic*, `npm test`, and [site](https://tidehand.app).');
  assert.deepEqual(
    spans.map((s) => s.kind),
    ['text', 'bold', 'text', 'italic', 'text', 'code', 'text', 'link', 'text'],
  );
});

test('M11 P0-B: validateFlowInputs enforces required, number, and select option rules', () => {
  const fields = [
    { key: 'topic', label: 'Topic', type: 'text' as const, required: true },
    { key: 'limit', label: 'Limit', type: 'number' as const },
    { key: 'env', label: 'Environment', type: 'select' as const, options: ['staging', 'prod'] },
  ];

  assert.deepEqual(validateFlowInputs(fields, { topic: '', limit: Number.NaN, env: 'dev' }), {
    topic: 'REQUIRED',
    limit: 'INVALID_NUMBER',
    env: 'INVALID_OPTION',
  });

  assert.deepEqual(validateFlowInputs(fields, { topic: 'Weekly report', limit: 10, env: 'staging' }), {});
});
