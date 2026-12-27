import assert from 'node:assert/strict';
import test from 'node:test';
import { extractMobileA2uiCardSpec } from '../attention/attentionStore';
import { parseInlineSpans } from './inlineMarkdownSpans';
import {
  insertSoftBreakHintsForLongCode,
  MOBILE_LIST_INDENT,
  resolveBlockquoteTypography,
  resolveBodyTextTypography,
  resolveInlineAttachmentTranslateY,
  resolveInlineChipMetrics,
  resolveInlineChipSurface,
  resolveInlineChipTextLayout,
  resolveInlineCodeBackground,
  resolveInlineLinkIconMetrics,
  resolveInlineMarkdownTextLayout,
  resolveInlineMentionMetrics,
  resolveListItemTypography,
  resolveListMarkerTextLayout,
  resolveMobileProseRhythm,
  resolveTaskCheckboxTopMargin,
  resolveUserBubbleTypography,
} from './inlineTextLayout';
import { sanitizeSelectedText, stripInvisibleTextArtifacts } from '../selection/sanitizeSelectedText';
import { parseMermaidLite } from './mermaidLite';
import { parseRichBlocks } from './richMarkdownBlocks';

test('parseRichBlocks supports H1–H6, nested/task lists, nested blockquotes, images, and visual fences', () => {
  const md = [
    '##### Minor Heading',
    '###### Tiny Heading',
    '',
    '![Snow peak](snow_mountain.png)',
    '[![Badge](https://example.com/b.png)](https://example.com)',
    '',
    '- [x] Completed task',
    '  - Nested child item',
    '- [ ] Pending task',
    '',
    '> > Nested quote line',
    '',
    '```svg title="Peak"',
    '<svg viewBox="0 0 20 20"><path d="M0 20 L10 0 L20 20 Z"/></svg>',
    '```',
    '',
    '~~~html-preview',
    '<div>Hello</div>',
    '~~~',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Start] --> B[End]',
    '```',
    '',
    '```chart',
    '{"type":"bar","data":[{"label":"Q1","value":120}]}',
    '```',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'heading', 'image', 'image', 'list', 'blockquote', 'svg', 'html', 'mermaid', 'chart'],
  );

  assert.equal(blocks[0]!.kind === 'heading' && blocks[0]!.level, 5);
  assert.equal(blocks[1]!.kind === 'heading' && blocks[1]!.level, 6);
  assert.equal(blocks[2]!.kind === 'image' && blocks[2]!.url, 'snow_mountain.png');
  assert.equal(blocks[3]!.kind === 'image' && blocks[3]!.linkHref, 'https://example.com');

  const list = blocks[4]!;
  assert.equal(list.kind, 'list');
  if (list.kind === 'list') {
    assert.equal(list.richItems.length, 3);
    assert.equal(list.richItems[0]!.checked, true);
    assert.equal(list.richItems[1]!.depth, 1);
    assert.equal(list.richItems[2]!.checked, false);
  }

  assert.equal(blocks[5]!.kind === 'blockquote' && blocks[5]!.depth, 2);
  assert.equal(blocks[6]!.kind === 'svg' && blocks[6]!.defaultView, 'preview');
  assert.equal(blocks[7]!.kind === 'html' && blocks[7]!.defaultView, 'preview');
});

test('parseInlineSpans supports underscore emphasis and inline images without corrupting snake_case', () => {
  const spans = parseInlineSpans('Check my_var_name and _italic_ and __bold__ and ***both*** plus ![img](a.png).');
  assert.ok(spans.some((s) => s.kind === 'text' && s.text.includes('my_var_name')));
  assert.ok(spans.some((s) => s.kind === 'italic' && s.text === 'italic'));
  assert.ok(spans.some((s) => s.kind === 'bold' && s.text === 'bold'));
  assert.ok(spans.some((s) => s.kind === 'bold_italic' && s.text === 'both'));
  assert.ok(spans.some((s) => s.kind === 'image' && s.url === 'a.png' && s.alt === 'img'));
});

test('parseMermaidLite lays out flowchart, sequenceDiagram, stateDiagram, and pie cleanly', () => {
  const flow = parseMermaidLite('flowchart TD\nA[Input] --> B{Valid?}\nB -->|Yes| C([Done])');
  assert.equal(flow?.kind, 'flowchart');
  assert.equal(flow?.nodes.length, 3);
  assert.equal(flow?.edges.length, 2);

  const seq = parseMermaidLite('sequenceDiagram\nClient->>Server: Request\nServer-->>Client: 200 OK');
  assert.equal(seq?.kind, 'sequence');
  assert.equal(seq?.participants.length, 2);
  assert.equal(seq?.messages.length, 2);

  const pie = parseMermaidLite('pie title Share\n"iOS" : 60\n"macOS" : 40');
  assert.equal(pie?.kind, 'pie');
  assert.equal(pie?.slices.length, 2);
  assert.equal(Math.round((pie?.slices[0]?.fraction ?? 0) * 100), 60);

  const unsupported = parseMermaidLite('gitGraph\ncommit');
  assert.equal(unsupported, null);

  // Chained edges must preserve intermediate nodes, trailing semicolons, and quoted labels with parens.
  const chained = parseMermaidLite('flowchart LR\nA[Start] --> B("说明 (v2)") --> C[End];');
  assert.equal(chained?.kind, 'flowchart');
  assert.equal(chained?.nodes.length, 3);
  assert.equal(chained?.edges.length, 2);
  assert.equal(chained?.nodes.find((n) => n.id === 'B')?.label, '说明 (v2)');

  // stateDiagram-v2 start and end [*] must stay distinct nodes without creating a cycle.
  const state = parseMermaidLite('stateDiagram-v2\n[*] --> Idle\nIdle --> Done : finish\nDone --> [*]');
  assert.equal(state?.kind, 'flowchart');
  if (state?.kind === 'flowchart') {
    const start = state.nodes.find((n) => n.id === '__start__');
    const end = state.nodes.find((n) => n.id === '__end__');
    assert.ok(start && end, 'start and end pseudo-states must be distinct');
    assert.ok(start.y < end.y, 'start must lay out above end');
  }
});

test('extractMobileA2uiCardSpec parses Image and Slider components cleanly', () => {
  const spec = extractMobileA2uiCardSpec(
    {
      id: 'b1',
      kind: 'a2ui',
      title: 'Tune',
      messages: [
        {
          updateComponents: {
            surfaceId: 's1',
            components: [
              { id: 'img1', component: 'Image', url: 'https://example.com/preview.png', alt: 'Preview' },
              {
                id: 'sl1',
                component: 'Slider',
                label: 'Quality',
                min: 10,
                max: 100,
                step: 10,
                value: { path: '/fields/quality' },
              },
              { id: 'btn1', component: 'Button', label: 'Apply', action: { name: 'apply' }, primary: true },
            ],
          },
        },
        {
          updateDataModel: {
            surfaceId: 's1',
            value: { fields: { quality: 70 } },
          },
        },
      ],
    },
    'Submit',
  );

  assert.equal(spec.images?.length, 1);
  assert.equal(spec.images?.[0]?.url, 'https://example.com/preview.png');
  assert.equal(spec.fields.length, 1);
  assert.equal(spec.fields[0]?.kind, 'slider');
  assert.equal(spec.fields[0]?.min, 10);
  assert.equal(spec.fields[0]?.max, 100);
  assert.equal(spec.fields[0]?.step, 10);
  assert.equal(spec.initialValues.quality, 70);
});

test('parseRichBlocks merges CommonMark loose lists and preserves root type switches and follow-up blocks', () => {
  const looseUnordered = [
    '### 主要差异',
    '',
    '- 委派机制不同：`coordinate_bots` 改写为 `delegate_to_bot`。',
    '',
    '- 工作区不同：默认绑定各自工作区，需要 `trusted + shell`。',
    '',
    '',
    '- 集成是空的：`mail-service` 和 `iphone-use` 需要配置。',
    '',
    '收尾段落。',
  ].join('\n');

  const blocks = parseRichBlocks(looseUnordered);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'list', 'paragraph'],
  );
  assert.equal(blocks[1]?.kind, 'list');
  if (blocks[1]?.kind === 'list') {
    assert.equal(blocks[1].ordered, false);
    assert.equal(blocks[1].richItems.length, 3);
    assert.equal(blocks[1].items.length, 3);
  }

  const looseOrderedAndSwitch = [
    '1. First step',
    '',
    '2. Second step',
    '  - Nested child',
    '',
    '3. Third step',
    '',
    '- Unordered after ordered',
    '',
    '## Next section',
  ].join('\n');

  const switched = parseRichBlocks(looseOrderedAndSwitch);
  assert.deepEqual(
    switched.map((b) => b.kind),
    ['list', 'list', 'heading'],
  );
  if (switched[0]?.kind === 'list') {
    assert.equal(switched[0].ordered, true);
    assert.equal(switched[0].richItems.length, 4);
    assert.deepEqual(
      switched[0].richItems.map((it) => ({ depth: it.depth, ordered: it.ordered, index: it.index })),
      [
        { depth: 0, ordered: true, index: 1 },
        { depth: 0, ordered: true, index: 2 },
        { depth: 1, ordered: false, index: undefined },
        { depth: 0, ordered: true, index: 3 },
      ],
    );
  }
  if (switched[1]?.kind === 'list') {
    assert.equal(switched[1].ordered, false);
    assert.equal(switched[1].richItems.length, 1);
  }
});

test('parseRichBlocks attaches plain indented continuation lines without swallowing block starters', () => {
  const md = [
    '- First line of item one',
    '  continuation line of item one',
    '- Second item',
    '  > Quoted block breaks out',
    '- Third item',
    '  ## Heading breaks out',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['list', 'blockquote', 'list', 'heading'],
  );
  if (blocks[0]?.kind === 'list') {
    assert.equal(blocks[0].richItems.length, 2);
    assert.equal(blocks[0].richItems[0]?.text, 'First line of item one\ncontinuation line of item one');
    assert.equal(blocks[0].richItems[1]?.text, 'Second item');
  }
});

test('inlineTextLayout normalizes Android text measurement props and integer-dp list typography', () => {
  const androidBody = resolveInlineMarkdownTextLayout({
    platform: 'android',
    fontSize: 15,
    lineHeight: 24,
  });
  assert.equal(androidBody.textBreakStrategy, 'simple');
  assert.equal(androidBody.style.fontWeight, '400');
  assert.equal(androidBody.style.includeFontPadding, false);
  assert.equal(androidBody.inlineCodeFontSize, 13);
  assert.equal(Number.isInteger(androidBody.inlineCodeFontSize), true);

  const androidHeading = resolveInlineMarkdownTextLayout({
    platform: 'android',
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '700',
    tabularNums: true,
  });
  assert.equal(androidHeading.style.fontWeight, '700');
  assert.deepEqual(androidHeading.style.fontVariant, ['tabular-nums']);
  assert.equal(androidHeading.inlineCodeFontSize, 13);

  const iosBody = resolveInlineMarkdownTextLayout({
    platform: 'ios',
    fontSize: 15,
    lineHeight: 24,
  });
  assert.equal(iosBody.textBreakStrategy, undefined);
  assert.equal(iosBody.style.includeFontPadding, undefined);
  assert.equal(iosBody.style.fontWeight, '400');
  assert.equal(iosBody.inlineCodeFontSize, 13);

  for (const base of [13, 14, 15, 16]) {
    const typo = resolveListItemTypography(base);
    assert.equal(Number.isInteger(typo.fontSize), true);
    assert.equal(Number.isInteger(typo.lineHeight), true);
    assert.equal(typo.fontSize, base + 1);
    assert.ok(typo.lineHeight >= 23);
  }

  assert.deepEqual(resolveListMarkerTextLayout('android', 24), { lineHeight: 24, includeFontPadding: false });
  assert.deepEqual(resolveListMarkerTextLayout('ios', 24), { lineHeight: 24 });

  // Body paragraphs and list items share identical typography across all 4 font-size presets,
  // tightening leading ratios gently at larger presets while keeping integer-dp metrics.
  for (const base of [13, 14, 15, 16]) {
    assert.deepEqual(resolveBodyTextTypography(base), resolveListItemTypography(base));
  }
  assert.deepEqual(resolveBodyTextTypography(13), { fontSize: 14, lineHeight: 23 });
  assert.deepEqual(resolveBodyTextTypography(14), { fontSize: 15, lineHeight: 25 });
  assert.deepEqual(resolveBodyTextTypography(15), { fontSize: 16, lineHeight: 26 });
  assert.deepEqual(resolveBodyTextTypography(16), { fontSize: 17, lineHeight: 27 });
  assert.deepEqual(resolveBodyTextTypography(14, 'compact'), { fontSize: 15, lineHeight: 24 });
  assert.deepEqual(resolveBodyTextTypography(14, 'spacious'), { fontSize: 15, lineHeight: 26 });

  // Density rhythm keeps clear separation between list items, paragraphs, and headings.
  const stdRhythm = resolveMobileProseRhythm('standard');
  assert.ok(stdRhythm.listGap < stdRhythm.blockGap);
  assert.ok(stdRhythm.headingTopMajor > stdRhythm.headingTopMinor);
  assert.ok(stdRhythm.headingBottomPull < 0);
  assert.ok(resolveMobileProseRhythm('compact').blockGap < stdRhythm.blockGap);
  assert.ok(resolveMobileProseRhythm('spacious').blockGap > stdRhythm.blockGap);
  assert.equal(MOBILE_LIST_INDENT.unordered, 15);
  assert.equal(MOBILE_LIST_INDENT.nestedStep, 12);

  // Long inline code paths/flags get display-only ZWSP break hints that sanitizeSelectedText strips cleanly.
  const longPath = '/opt/tidehand-relay/relay-data-backup-20261227-105840.tar.gz';
  const hinted = insertSoftBreakHintsForLongCode(longPath);
  assert.ok(hinted.includes('/\u200B'));
  assert.ok(hinted.includes('-\u200B'));
  assert.equal(stripInvisibleTextArtifacts(hinted), longPath);
  assert.equal(sanitizeSelectedText(hinted), longPath);
  assert.equal(insertSoftBreakHintsForLongCode('/data'), '/data');

  // Inline link chip <Text> nodes get Android includeFontPadding: false and scaled lineHeight.
  assert.deepEqual(resolveInlineChipTextLayout('android', 13), {
    fontSize: 13,
    lineHeight: 16,
    includeFontPadding: false,
  });
  assert.deepEqual(resolveInlineChipTextLayout('android', 15), {
    fontSize: 15,
    lineHeight: 18,
    includeFontPadding: false,
  });
  assert.deepEqual(resolveInlineChipTextLayout('ios', 15), {
    fontSize: 15,
    lineHeight: 18,
  });
});

test('parseRichBlocks handles indented fences, non-math $$/\\[ continuations, loose tasks, and paren ordered lists', () => {
  // 1. Indented code fence inside list must parse cleanly as a code block (not heading/list).
  const indentedFence = ['- Step 1', '  ```bash', '  # install deps', '  - flag', '  ```', '- Step 2'].join('\n');
  const fenceBlocks = parseRichBlocks(indentedFence);
  assert.deepEqual(
    fenceBlocks.map((b) => b.kind),
    ['list', 'code', 'list'],
  );
  if (fenceBlocks[1]?.kind === 'code') {
    assert.equal(fenceBlocks[1].language, 'bash');
    assert.ok(fenceBlocks[1].code.includes('# install deps'));
    assert.ok(fenceBlocks[1].code.includes('- flag'));
  }

  // 2. Inline triple-backtick code span and non-display-math $$/\[ continuations stay attached (never dropped).
  const safeContinuations = [
    '- Example:',
    '  ```foo``` bar',
    '- Price:',
    '  $$100 or $200',
    '- Brackets:',
    '  \\[foo\\] bar',
    '',
    '- Next after blank',
  ].join('\n');
  const contBlocks = parseRichBlocks(safeContinuations);
  assert.equal(contBlocks.length, 1);
  assert.equal(contBlocks[0]?.kind, 'list');
  if (contBlocks[0]?.kind === 'list') {
    assert.deepEqual(contBlocks[0].items, [
      'Example:\n```foo``` bar',
      'Price:\n$$100 or $200',
      'Brackets:\n\\[foo\\] bar',
      'Next after blank',
    ]);
  }

  // 3. Indented display math, table, horizontal rule, and standalone image break out cleanly.
  const indentedBlocks = [
    '- Math follows:',
    '  $$',
    '  x^2 + y^2',
    '  $$',
    '- Table follows:',
    '  | A | B |',
    '  | --- | --- |',
    '  | 1 | 2 |',
    '- Rule follows:',
    '  ---',
    '- Image follows:',
    '  ![Plot](plot.png)',
  ].join('\n');
  assert.deepEqual(
    parseRichBlocks(indentedBlocks).map((b) => b.kind),
    ['list', 'math', 'list', 'table', 'list', 'hr', 'list', 'image'],
  );

  // 4. Loose task lists and 1) loose ordered lists merge into single list blocks.
  const looseTasks = ['- [x] Done task', '', '- [ ] Pending task'].join('\n');
  const taskBlocks = parseRichBlocks(looseTasks);
  assert.equal(taskBlocks.length, 1);
  if (taskBlocks[0]?.kind === 'list') {
    assert.deepEqual(
      taskBlocks[0].richItems.map((it) => ({ text: it.text, checked: it.checked })),
      [
        { text: 'Done task', checked: true },
        { text: 'Pending task', checked: false },
      ],
    );
  }

  const parenOrdered = ['1) First item', '  continuation', '', '2) Second item'].join('\n');
  const parenBlocks = parseRichBlocks(parenOrdered);
  assert.equal(parenBlocks.length, 1);
  if (parenBlocks[0]?.kind === 'list') {
    assert.equal(parenBlocks[0].ordered, true);
    assert.deepEqual(parenBlocks[0].items, ['First item\ncontinuation', 'Second item']);
    assert.deepEqual(
      parenBlocks[0].richItems.map((it) => it.index),
      [1, 2],
    );
  }
});

test('inlineTextLayout computes platform-calibrated inline chip, mention, and link icon offsets across presets', () => {
  // iOS body prose chip alignment matches empirical Fabric calibration (~6.5-7pt for default..xlarge).
  const iosDefaultChip = resolveInlineChipMetrics({ platform: 'ios', fontSize: 15, lineHeight: 25 });
  assert.equal(iosDefaultChip.translateY, 6.5);
  assert.equal(iosDefaultChip.textLayout.fontSize, 13);
  assert.equal(iosDefaultChip.textLayout.lineHeight, 16);

  const iosXlargeChip = resolveInlineChipMetrics({ platform: 'ios', fontSize: 17, lineHeight: 27 });
  assert.equal(iosXlargeChip.translateY, 7);

  // Android uses baseline-to-visual-center math without iOS NSBaselineOffset bias.
  const androidDefaultChip = resolveInlineChipMetrics({ platform: 'android', fontSize: 15, lineHeight: 25 });
  assert.equal(androidDefaultChip.translateY, 4.5);
  assert.equal(androidDefaultChip.textLayout.includeFontPadding, false);

  // Mention pills scale avatar and offset cleanly across user bubble typography presets.
  for (const base of [13, 14, 15, 16]) {
    const userTypo = resolveUserBubbleTypography(base);
    assert.deepEqual(userTypo, resolveBodyTextTypography(base));
    const mention = resolveInlineMentionMetrics({
      platform: 'ios',
      fontSize: userTypo.fontSize,
      lineHeight: userTypo.lineHeight,
    });
    assert.ok(mention.translateY >= 6 && mention.translateY <= 8);
    assert.ok(mention.avatarSize >= 14 && mention.avatarSize <= 18);

    const quoteTypo = resolveBlockquoteTypography(base);
    assert.ok(quoteTypo.lineHeight >= quoteTypo.fontSize + 8);
  }

  // Link favicon/globe slot scales with outer fontSize and centers vertically against CJK/Latin text.
  const iosBodyIcon = resolveInlineLinkIconMetrics({ platform: 'ios', fontSize: 15, lineHeight: 25 });
  assert.equal(iosBodyIcon.iconSize, 12);
  assert.equal(iosBodyIcon.boxSize, 13);
  assert.equal(iosBodyIcon.translateY, 1.5);

  const androidBodyIcon = resolveInlineLinkIconMetrics({ platform: 'android', fontSize: 15, lineHeight: 25 });
  assert.equal(androidBodyIcon.translateY, 1);

  // Standalone chip-only `<Text>` (e.g. a table cell containing only a file link chip) keeps translateY at 0.
  assert.equal(
    resolveInlineChipMetrics({ platform: 'ios', fontSize: 13, lineHeight: 20, standalone: true }).translateY,
    0,
  );
  assert.equal(
    resolveInlineMentionMetrics({ platform: 'ios', fontSize: 15, lineHeight: 25, standalone: true }).translateY,
    0,
  );

  // Small inline streaming dot centers optically on text midline instead of hugging baseline.
  assert.equal(
    resolveInlineAttachmentTranslateY({ platform: 'ios', fontSize: 15, lineHeight: 25, boxHeight: 4.5 }),
    -2.5,
  );

  // Task checkbox vertical centering adapts smoothly to lineHeight.
  assert.equal(resolveTaskCheckboxTopMargin(24), 5);
  assert.equal(resolveTaskCheckboxTopMargin(25), 5);
  assert.equal(resolveTaskCheckboxTopMargin(27), 6);

  // Invalid inputs clamp safely without returning NaN.
  assert.equal(
    Number.isFinite(
      resolveInlineAttachmentTranslateY({ platform: 'ios', fontSize: Number.NaN, lineHeight: -5, boxHeight: -10 }),
    ),
    true,
  );

  // Light/dark theme surface helpers keep inline code and chips legible in both modes.
  assert.equal(
    resolveInlineCodeBackground({ scheme: 'light', colors: { quiet: '#f2f0ec', selected: '#ebe8e3' } }),
    '#ebe8e3',
  );
  assert.equal(
    resolveInlineCodeBackground({ scheme: 'dark', colors: { quiet: '#262422', selected: '#2d2a27' } }),
    '#262422',
  );
  assert.deepEqual(
    resolveInlineChipSurface({
      scheme: 'dark',
      colors: { surfaceL2: '#1e1d1b', raised: '#22201f', border: '#2f2c29', fieldBorder: '#3b3733' },
    }),
    { backgroundColor: '#22201f', borderColor: '#3b3733' },
  );
});

test('parseInlineSpans parses links, inline code, and structured mentions nested inside emphasis spans', () => {
  const spans = parseInlineSpans(
    '请看 **加粗含 [README.md](README.md) 与 `config.ts`**、~~旧方案 [old.ts](old.ts)~~ 和 @[Chief](bot:bot-1)。',
  );
  const bold = spans.find((s) => s.kind === 'bold');
  assert.ok(bold && bold.kind === 'bold' && bold.children && bold.children.length >= 4);
  assert.ok(bold.children.some((c) => c.kind === 'link' && c.label === 'README.md' && c.url === 'README.md'));
  assert.ok(bold.children.some((c) => c.kind === 'code' && c.text === 'config.ts'));

  const strike = spans.find((s) => s.kind === 'strike');
  assert.ok(strike && strike.kind === 'strike' && strike.children);
  assert.ok(strike.children.some((c) => c.kind === 'link' && c.label === 'old.ts'));

  const mention = spans.find((s) => s.kind === 'mention');
  assert.ok(mention && mention.kind === 'mention');
  assert.equal(mention.mentionKind, 'bot');
  assert.equal(mention.id, 'bot-1');
  assert.equal(mention.text, '@Chief');
});
