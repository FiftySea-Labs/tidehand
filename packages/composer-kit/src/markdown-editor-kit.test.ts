import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeMarkdownDocumentStats,
  convertHtmlToMarkdown,
  extractDocumentOutline,
  findOutlineHeadingByAnchor,
  hasMeaningfulRichHtml,
  insertCodeBlock,
  insertMarkdownLink,
  insertMathBlock,
  parseGfmTable,
  pasteUrlOverSelection,
  resolveProjectRelativeHref,
  serializeGfmTable,
  slugifyMarkdownHeading,
  splitLinkTargetAndAnchor,
  toggleHeading,
  toggleInlineFormat,
  toggleLineListPrefix,
  toggleMarkdownTaskCheckboxAt,
} from './index';

test('resolveProjectRelativeHref normalizes nested relative paths and blocks escapes/sensitive dirs', () => {
  assert.equal(resolveProjectRelativeHref('notes/q1.md', 'assets/chart.png'), 'notes/assets/chart.png');
  assert.equal(resolveProjectRelativeHref('notes/q1.md', '../assets/chart%201.png'), 'assets/chart 1.png');
  assert.equal(resolveProjectRelativeHref('notes/sub/q1.md', '/assets/logo.webp'), 'assets/logo.webp');
  assert.equal(resolveProjectRelativeHref('notes/q1.md', '<./assets/a b.png>'), 'notes/assets/a b.png');
  assert.equal(resolveProjectRelativeHref('notes/q1.md', '../../etc/passwd'), null);
  assert.equal(resolveProjectRelativeHref('notes/q1.md', '../.tidehand/secret.png'), null);
  assert.equal(resolveProjectRelativeHref('notes/q1.md', '.git/config'), null);
  assert.equal(resolveProjectRelativeHref('notes/q1.md', 'https://example.com/a.png'), null);
  assert.equal(resolveProjectRelativeHref('notes/q1.md', 'C:\\Windows\\img.png'), null);

  assert.deepEqual(splitLinkTargetAndAnchor('docs/spec.md#Architecture'), {
    path: 'docs/spec.md',
    anchor: 'Architecture',
  });
  assert.deepEqual(splitLinkTargetAndAnchor('#Local Heading'), { path: '', anchor: 'Local Heading' });
});

test('toggleInlineFormat wraps and cleanly unwraps bold, italic, strike, code, and highlight without stacking', () => {
  // Wrap plain selection
  const wrapped = toggleInlineFormat('hello world', 6, 11, '**');
  assert.equal(wrapped.text, 'hello **world**');
  assert.equal(wrapped.selectionStart, 8);
  assert.equal(wrapped.selectionEnd, 13);

  // Toggle again on inner selection -> unwraps outer markers
  const unwrapped = toggleInlineFormat(wrapped.text, wrapped.selectionStart, wrapped.selectionEnd, '**');
  assert.equal(unwrapped.text, 'hello world');
  assert.equal(unwrapped.selectionStart, 6);
  assert.equal(unwrapped.selectionEnd, 11);

  // Toggle on selection including markers
  const unwrappedFull = toggleInlineFormat('hello **world**', 6, 15, '**');
  assert.equal(unwrappedFull.text, 'hello world');

  // Italic does not accidentally unwrap bold `**word**`
  const boldAndItalic = toggleInlineFormat('hello **world**', 8, 13, '*');
  assert.equal(boldAndItalic.text, 'hello ***world***');
  const backToBold = toggleInlineFormat(
    boldAndItalic.text,
    boldAndItalic.selectionStart,
    boldAndItalic.selectionEnd,
    '*',
  );
  assert.equal(backToBold.text, 'hello **world**');

  // Caret inside existing span unwraps it
  const caretUnwrap = toggleInlineFormat('use `pnpm test` now', 8, 8, '`');
  assert.equal(caretUnwrap.text, 'use pnpm test now');
});

test('toggleHeading replaces heading levels and toggles off when already matching', () => {
  const h2 = toggleHeading('Title', 0, 5, 2);
  assert.equal(h2.text, '## Title');

  // Switch H2 -> H3 without stacking `### ## Title`
  const h3 = toggleHeading(h2.text, 0, h2.text.length, 3);
  assert.equal(h3.text, '### Title');

  // Toggle H3 off
  const plain = toggleHeading(h3.text, 0, h3.text.length, 3);
  assert.equal(plain.text, 'Title');

  // Supports H5/H6
  const h6 = toggleHeading('Deep', 0, 4, 6);
  assert.equal(h6.text, '###### Deep');
});

test('toggleLineListPrefix handles multi-line bullet, ordered, task, and quote toggles cleanly', () => {
  const src = 'alpha\nbeta\ngamma';
  const bullets = toggleLineListPrefix(src, 0, src.length, 'bullet');
  assert.equal(bullets.text, '- alpha\n- beta\n- gamma');

  // Convert bullet list cleanly into task list (mutually exclusive)
  const tasks = toggleLineListPrefix(bullets.text, 0, bullets.text.length, 'task');
  assert.equal(tasks.text, '- [ ] alpha\n- [ ] beta\n- [ ] gamma');

  // Convert task list into ordered list
  const ordered = toggleLineListPrefix(tasks.text, 0, tasks.text.length, 'ordered');
  assert.equal(ordered.text, '1. alpha\n2. beta\n3. gamma');

  // Toggle ordered list off
  const back = toggleLineListPrefix(ordered.text, 0, ordered.text.length, 'ordered');
  assert.equal(back.text, src);

  // Quote toggle
  const quoted = toggleLineListPrefix(src, 0, src.length, 'quote');
  assert.equal(quoted.text, '> alpha\n> beta\n> gamma');
  assert.equal(toggleLineListPrefix(quoted.text, 0, quoted.text.length, 'quote').text, src);
});

test('pasteUrlOverSelection, insertMarkdownLink, insertCodeBlock, and insertMathBlock behave accurately', () => {
  const pasted = pasteUrlOverSelection('check TideHand docs', 6, 14, 'https://tidehand.app');
  assert.ok(pasted);
  assert.equal(pasted.text, 'check [TideHand](https://tidehand.app) docs');
  assert.equal(pasteUrlOverSelection('https://a.com', 0, 13, 'https://b.com'), null);
  assert.equal(pasteUrlOverSelection('hello', 2, 2, 'https://b.com'), null);

  const link = insertMarkdownLink('click here', 6, 10);
  assert.equal(link.text, 'click [here](https://)');
  assert.equal(link.text.slice(link.selectionStart, link.selectionEnd), 'https://');

  const code = insertCodeBlock('const x = 1;', 0, 12, 'ts');
  assert.equal(code.text, '```ts\nconst x = 1;\n```');

  const math = insertMathBlock('E = mc^2', 0, 8);
  assert.equal(math.text, '$$\nE = mc^2\n$$');
});

test('GFM table parsing and serialization round-trip with escaped pipes and alignments', () => {
  const raw = '| Metric | Value | Notes |\n| :--- | :---: | ---: |\n| P/E | 24.5 | a \\| b |\n| Margin | 42% | ok |';
  const parsed = parseGfmTable(raw);
  assert.ok(parsed);
  assert.deepEqual(parsed.headers, ['Metric', 'Value', 'Notes']);
  assert.deepEqual(parsed.alignments, ['left', 'center', 'right']);
  assert.deepEqual(parsed.rows, [
    ['P/E', '24.5', 'a | b'],
    ['Margin', '42%', 'ok'],
  ]);

  const serialized = serializeGfmTable(parsed);
  assert.equal(serialized, raw);
});

test('extractMarkdownOutline, anchor matching, checkbox toggling, and stats skip frontmatter and fences', () => {
  const doc = [
    '---',
    'title: Spec',
    '---',
    '# 概述 Overview',
    '',
    '```md',
    '# Not a heading',
    '- [ ] Not a checkbox',
    '```',
    '',
    '##### Deep Section',
    'Setext Title',
    '---',
    '- [ ] First real task',
    '- [x] Second real task',
  ].join('\n');

  const outline = extractDocumentOutline(doc);
  assert.deepEqual(
    outline.map((h) => ({ level: h.level, text: h.text, line: h.line })),
    [
      { level: 1, text: '概述 Overview', line: 4 },
      { level: 5, text: 'Deep Section', line: 11 },
      { level: 2, text: 'Setext Title', line: 12 },
    ],
  );
  assert.equal(slugifyMarkdownHeading('概述 Overview'), '概述-overview');
  assert.equal(findOutlineHeadingByAnchor(outline, 'Deep Section')?.line, 11);
  assert.equal(findOutlineHeadingByAnchor(outline, '概述-overview')?.line, 4);

  const toggled = toggleMarkdownTaskCheckboxAt(doc, 0);
  assert.ok(toggled);
  assert.ok(toggled.includes('- [ ] Not a checkbox'));
  assert.ok(toggled.includes('- [x] First real task'));

  // Mixed ordered + unordered + blockquote task lists keep exact 0-based index alignment
  const mixed = '1. [ ] Ordered task\n> - [ ] Quoted task\n- [ ] Bullet task';
  assert.equal(toggleMarkdownTaskCheckboxAt(mixed, 0), '1. [x] Ordered task\n> - [ ] Quoted task\n- [ ] Bullet task');
  assert.equal(toggleMarkdownTaskCheckboxAt(mixed, 1), '1. [ ] Ordered task\n> - [x] Quoted task\n- [ ] Bullet task');
  assert.equal(toggleMarkdownTaskCheckboxAt(mixed, 2), '1. [ ] Ordered task\n> - [ ] Quoted task\n- [x] Bullet task');

  const stats = computeMarkdownDocumentStats('---\ntitle: ignore\n---\n你好世界 hello world');
  assert.equal(stats.words, 6);
  assert.equal(stats.readingMinutes, 1);
});

test('convertHtmlToMarkdown converts rich clipboard HTML cleanly, strips unsafe tags, and survives invalid entities', () => {
  const html =
    '<h2>Report</h2><p>Visit <a href="https://tidehand.app"><strong>TideHand</strong></a> &#99999999; &#x9999999;</p><script>alert(1)</script><ul><li>Item 1</li><li>Item 2</li></ul>';
  assert.equal(hasMeaningfulRichHtml(html), true);
  const md = convertHtmlToMarkdown(html);
  assert.ok(md.includes('## Report'));
  assert.ok(md.includes('[**TideHand**](https://tidehand.app)'));
  assert.ok(md.includes('- Item 1'));
  assert.ok(!md.includes('alert(1)'));
});
