import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExcerptSideQuestionPrompt, normalizeSelectedExcerpt, sanitizeSelectedText } from './sanitizeSelectedText';
import { buildMobileSelectionActionPlan } from './selectionActionPlan';
import {
  canUseInlineNativeTextBlock,
  groupInlineSelectableMarkdownBlocks,
  LIGHTWEIGHT_PROJECTION_CHAR_LIMIT,
  projectTextToSelectableSegments,
  selectableSegmentsToPlainText,
} from './selectableDocumentProjection';
import { parseRichBlocksCached } from '../bots/richContentCache';
import { buildQuotedMessagePrefix } from '../bots/bot-chat-helpers';

test('sanitizeSelectedText strips object replacement chars, word joiners, and normalizes CRLF', () => {
  assert.equal(sanitizeSelectedText('hello\uFFFC \u2060world\r\nline 2\rline 3'), 'hello world\nline 2\nline 3');
  assert.equal(normalizeSelectedExcerpt('   \uFFFC\u2060\n  '), null);
  assert.equal(normalizeSelectedExcerpt('  picked phrase  '), 'picked phrase');
});

test('buildExcerptSideQuestionPrompt formats multi-line excerpt as markdown blockquote', () => {
  const prompt = buildExcerptSideQuestionPrompt({
    prefix: 'Regarding this selected excerpt:',
    excerpt: 'Line A\nLine B',
    question: 'Explain this',
  });
  assert.equal(prompt, 'Regarding this selected excerpt:\n> Line A\n> Line B\n\nExplain this');
});

test('projectTextToSelectableSegments converts rich markdown without raw syntax or U+FFFC', () => {
  const md = [
    '# Deployment Plan',
    '',
    'Run `pnpm build` and check [README.md](file:///workspace/README.md) with @[DevBot](bot:b1).',
    '',
    '- First item',
    '  - Nested detail',
    '',
    '> Important warning',
    '',
    '| Key | Value |',
    '| --- | --- |',
    '| Env | Prod |',
    '',
    '```bash',
    'echo "hello"',
    '```',
  ].join('\n');

  const segments = projectTextToSelectableSegments(md);
  const plain = selectableSegmentsToPlainText(segments);

  assert.ok(segments.some((s) => s.style === 'heading1' && s.text.includes('Deployment Plan')));
  assert.ok(segments.some((s) => s.style === 'inline_code' && s.text.includes('pnpm build')));
  assert.ok(segments.some((s) => s.style === 'mention' && s.text === '@DevBot'));
  assert.ok(segments.some((s) => s.style === 'quote' && s.text.includes('Important warning')));
  assert.ok(segments.some((s) => s.style === 'code_block' && s.text.includes('echo "hello"')));
  assert.ok(plain.includes('Env  ·  Prod'));
  assert.ok(!plain.includes('\uFFFC'));
  assert.ok(!plain.includes('@[DevBot](bot:b1)'));
});

test('projectTextToSelectableSegments degrades gracefully for huge documents above 24k chars', () => {
  const huge = 'alpha '.repeat(5_000);
  assert.ok(huge.length > LIGHTWEIGHT_PROJECTION_CHAR_LIMIT);
  const segments = projectTextToSelectableSegments(huge);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]?.style, 'body');
});

test('groupInlineSelectableMarkdownBlocks merges consecutive prose/headings/lists and isolates complex blocks', () => {
  const md = [
    '## Summary',
    '',
    'First paragraph with **bold** and `code`.',
    '',
    '- Bullet one',
    '- Bullet two',
    '',
    'Paragraph with [GitHub](https://github.com/FiftySea-Labs/tidehand).',
    '',
    'Closing plain paragraph.',
  ].join('\n');

  const blocks = parseRichBlocksCached(md);
  assert.equal(canUseInlineNativeTextBlock(blocks[0]!), true);
  assert.equal(canUseInlineNativeTextBlock(blocks[1]!), true);
  assert.equal(canUseInlineNativeTextBlock(blocks[2]!), true);
  assert.equal(canUseInlineNativeTextBlock(blocks[3]!), false); // contains link/favicon chip
  assert.equal(canUseInlineNativeTextBlock(blocks[4]!), true);

  const grouped = groupInlineSelectableMarkdownBlocks(blocks, { enabled: true });
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]?.kind, 'inline_native_run');
  if (grouped[0]?.kind === 'inline_native_run') {
    assert.equal(grouped[0].blocks.length, 3);
    const plain = selectableSegmentsToPlainText(grouped[0].segments);
    assert.ok(plain.includes('Summary'));
    assert.ok(plain.includes('First paragraph'));
    assert.ok(plain.includes('Bullet two'));
  }
  assert.equal(grouped[1]?.kind, 'standard_block');
  assert.equal(grouped[2]?.kind, 'inline_native_run');
});

test('buildMobileSelectionActionPlan respects surface and ACL permissions', () => {
  const botFull = buildMobileSelectionActionPlan(
    { surface: 'bot_chat', canChat: true, allowManageV1: true, hasBotAndSession: true },
    'zh-CN',
  );
  assert.deepEqual(botFull.dockActions, ['copy', 'quote', 'side_question', 'share']);
  assert.deepEqual(
    botFull.nativeMenuActions.map((a) => a.id),
    ['quote', 'side_question', 'share'],
  );

  const botReadOnly = buildMobileSelectionActionPlan(
    { surface: 'bot_chat', canChat: false, allowManageV1: false, hasBotAndSession: true },
    'en',
  );
  assert.deepEqual(botReadOnly.dockActions, ['copy', 'share']);

  const groupWritable = buildMobileSelectionActionPlan({ surface: 'group_chat', writable: true }, 'zh-CN');
  assert.deepEqual(groupWritable.dockActions, ['copy', 'quote', 'share']);

  const projectAi = buildMobileSelectionActionPlan({ surface: 'project_file', canAskAi: true }, 'en');
  assert.deepEqual(projectAi.dockActions, ['copy', 'ask_ai', 'share']);

  const diffOnly = buildMobileSelectionActionPlan({ surface: 'diff' }, 'en');
  assert.deepEqual(diffOnly.dockActions, ['copy', 'share']);
});

test('projectTextToSelectableSegments omits raw a2ui JSON blocks and avoids padding inline code spaces', () => {
  const md = [
    'Run `pnpm build` and check `--force`.',
    '',
    '```a2ui',
    '{"surfaceUpdate":{"surfaceId":"s1","components":[]}}',
    '```',
    '',
    'Done.',
  ].join('\n');
  const segments = projectTextToSelectableSegments(md);
  const plain = selectableSegmentsToPlainText(segments);
  assert.equal(plain.includes('surfaceUpdate'), false);
  assert.equal(plain.includes('surfaceId'), false);
  assert.ok(plain.includes('Run pnpm build and check --force.'));
  assert.ok(plain.includes('Done.'));
});

test('buildQuotedMessagePrefix preserves multi-line selected excerpts up to 280 chars', () => {
  const prefix = buildQuotedMessagePrefix(
    { text: 'First selected line\nSecond selected line', isExcerpt: true },
    'Image',
    (s) => s,
  );
  assert.equal(prefix, 'First selected line Second selected line');
});
