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

test('sanitizeSelectedText strips object replacement chars, paired inline-code padding sentinels, word joiners, list-marker tabs, and preserves standalone U+202F', () => {
  assert.equal(sanitizeSelectedText('hello\uFFFC \u2060world\r\nline 2\rline 3'), 'hello world\nline 2\nline 3');
  assert.equal(sanitizeSelectedText('run \u202F\u2060pnpm test\u2060\u202F now'), 'run pnpm test now');
  assert.equal(
    sanitizeSelectedText('Total: 1\u202F000\u202F€ at 12:30\u202FPM'),
    'Total: 1\u202F000\u202F€ at 12:30\u202FPM',
  );
  assert.equal(
    sanitizeSelectedText('•\tFirst item\n1.\tSecond item\n\tindented code'),
    '• First item\n1. Second item\n\tindented code',
  );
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

  // Links nested inside bold/strikethrough emphasis must also bypass plain UITextView runs so chips render.
  const nestedBoldLinkBlocks = parseRichBlocksCached('Check **important [README.md](README.md)** now.');
  assert.equal(canUseInlineNativeTextBlock(nestedBoldLinkBlocks[0]!), false);
  const nestedProjected = selectableSegmentsToPlainText(
    projectTextToSelectableSegments('Check **important [README.md](README.md)** now.'),
  );
  assert.equal(nestedProjected, 'Check important README.md now.');

  // Mentions nested inside emphasis or inline code must project without leaking raw Markdown delimiters.
  const boldMentionSegs = projectTextToSelectableSegments('**请 @[Chief](bot:bot-1) 核对**');
  assert.equal(selectableSegmentsToPlainText(boldMentionSegs), '请 @Chief 核对');
  assert.ok(boldMentionSegs.some((s) => s.style === 'mention' && s.text === '@Chief'));

  const codeMentionSegs = projectTextToSelectableSegments('`@[Chief](bot:bot-1)`');
  assert.equal(codeMentionSegs.length, 1);
  assert.equal(codeMentionSegs[0]?.style, 'inline_code');
  assert.equal(codeMentionSegs[0]?.text, '@[Chief](bot:bot-1)');

  // Source code mode preserves literal U+202F characters intact.
  const codeModeSegs = projectTextToSelectableSegments('const re = /\u202F/;', { mode: 'code' });
  assert.equal(codeModeSegs[0]?.text, 'const re = /\u202F/;');

  // Nested bold+italic emphasis composes cleanly to bold_italic.
  const boldItalicSegs = projectTextToSelectableSegments('**bold _both_** and _italic **both2**_');
  assert.ok(boldItalicSegs.some((s) => s.style === 'bold_italic' && s.text === 'both'));
  assert.ok(boldItalicSegs.some((s) => s.style === 'bold_italic' && s.text === 'both2'));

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

test('projectTextToSelectableSegments preserves H1-H6, single-newline block spacing, and hanging-indented lists', () => {
  const md = [
    'Intro paragraph.',
    '',
    '#### Section Four',
    '##### Section Five',
    '###### Section Six',
    '',
    '- First bullet',
    '  continuation line',
    '- Second bullet',
    '  - Nested child',
    '',
    '1. Ordered first',
    '2. Ordered second',
  ].join('\n');

  const segments = projectTextToSelectableSegments(md);
  // No double-newline empty separator segments; spacing is driven by paragraphSpacingBefore.
  assert.equal(
    segments.some((s) => s.text.includes('\n\n')),
    false,
  );

  // Full H4-H6 mapping and heading top breathing space (13pt blockGap + 8pt minor heading top = 21pt).
  const h4 = segments.find((s) => s.style === 'heading4');
  const h5 = segments.find((s) => s.style === 'heading5');
  const h6 = segments.find((s) => s.style === 'heading6');
  assert.equal(h4?.text, 'Section Four');
  assert.equal(h4?.paragraphSpacingBefore, 21);
  assert.equal(h5?.text, 'Section Five');
  assert.equal(h5?.paragraphSpacingBefore, 21);
  assert.equal(h6?.text, 'Section Six');
  assert.equal(h6?.paragraphSpacingBefore, 21);

  // List markers use dedicated 'list_marker' style, compact mobile indents (15/20pt, 12pt nested),
  // tight heading-follow binding (8pt after heading), 13pt block gap, and 6pt item gaps.
  const markers = segments.filter((s) => s.style === 'list_marker');
  assert.deepEqual(
    markers.map((m) => ({
      text: m.text,
      indent: m.indent,
      hangingIndent: m.hangingIndent,
      spacing: m.paragraphSpacingBefore,
    })),
    [
      { text: '•\t', indent: undefined, hangingIndent: 15, spacing: 8 },
      { text: '•\t', indent: undefined, hangingIndent: 15, spacing: 6 },
      { text: '◦\t', indent: 12, hangingIndent: 15, spacing: 6 },
      { text: '1.\t', indent: undefined, hangingIndent: 20, spacing: 13 },
      { text: '2.\t', indent: undefined, hangingIndent: 20, spacing: 6 },
    ],
  );

  // Continuation line inside list item aligns under prose start (indent + hangingIndent = 15).
  const cont = segments.find((s) => s.text === 'continuation line');
  assert.equal(cont?.indent, 15);
  assert.equal(cont?.hangingIndent, undefined);

  // Plain-text conversion turns alignment tabs into single spaces for clean clipboard output.
  const plain = selectableSegmentsToPlainText(segments);
  assert.ok(plain.includes('• First bullet\ncontinuation line\n• Second bullet'));
  assert.ok(plain.includes('1. Ordered first\n2. Ordered second'));
  assert.equal(plain.includes('\t'), false);
});

test('projectTextToSelectableSegments preserves tabs in code/plain modes, wide ordered markers, and checked task continuations', () => {
  const codeSegments = projectTextToSelectableSegments('1.\talpha\tbeta\n[x]\tdone', { mode: 'code' });
  assert.deepEqual(codeSegments, [{ text: '1.\talpha\tbeta\n[x]\tdone', style: 'code_block' }]);

  const plainSegments = projectTextToSelectableSegments('1.\tcol1\tcol2', { mode: 'plain' });
  assert.deepEqual(plainSegments, [{ text: '1.\tcol1\tcol2', style: 'body' }]);

  const taskAndWideOrdered = [
    '- [x] Completed task',
    '  continuation of checked task',
    '',
    '100. Hundredth item',
    '1000. Thousandth item',
  ].join('\n');
  const segments = projectTextToSelectableSegments(taskAndWideOrdered);

  // Checked task text & continuation keep full body scale via 'muted_body' (never 19pt 'muted').
  const checkedFirst = segments.find((s) => s.text === 'Completed task');
  const checkedCont = segments.find((s) => s.text === 'continuation of checked task');
  assert.equal(checkedFirst?.style, 'muted_body');
  assert.equal(checkedCont?.style, 'muted_body');
  assert.equal(checkedCont?.indent, 24);

  // Wide 3-digit and 4-digit ordered markers reserve generous hanging indents.
  const marker100 = segments.find((s) => s.style === 'list_marker' && s.text === '100.\t');
  const marker1000 = segments.find((s) => s.style === 'list_marker' && s.text === '1000.\t');
  assert.equal(marker100?.hangingIndent, 26);
  assert.equal(marker1000?.hangingIndent, 32);
});
