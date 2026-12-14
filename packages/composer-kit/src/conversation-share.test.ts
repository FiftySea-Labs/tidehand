import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConversationShareFilename,
  buildConversationShareHtml,
  buildShareMessageRows,
  computeShareExportMetrics,
  renderShareMarkdownHtml,
  SHARE_EXPORT_MAX_OUTPUT_PIXELS,
  SHARE_EXPORT_MAX_SOURCE_PIXELS,
  type ShareCardMessage,
  type ShareCardThemeColors,
} from './conversation-share';
import {
  buildConversationShareSvgLayout,
  parseEmbeddedImageDimensions,
  wrapSvgTextLines,
} from './conversation-share-svg-layout';

const LIGHT_COLORS: ShareCardThemeColors = {
  background: '#FFFFFF',
  surfaceL2: '#F6F4F0',
  userBubbleBg: '#F1EFEA',
  userBubbleBorder: '#E5E1D9',
  border: '#E5E1D9',
  text: '#1C1B1A',
  textSecondary: '#57534E',
  muted: '#78716C',
  accent: '#E35A42',
  codeBg: '#F5F3EF',
  codeText: '#292524',
  isDark: false,
};

test('buildShareMessageRows sorts selected messages by transcript order and marks non-contiguous gaps', () => {
  const m1: ShareCardMessage = { id: 'm1', role: 'user', senderName: 'You', text: 'First' };
  const m3: ShareCardMessage = { id: 'm3', role: 'assistant', senderName: 'Scout', text: 'Third' };
  const m4: ShareCardMessage = { id: 'm4', role: 'user', senderName: 'You', text: 'Fourth' };

  const rows = buildShareMessageRows([m4, m1, m3], ['m1', 'm2', 'm3', 'm4']);
  assert.deepEqual(
    rows.map((r) => ({ id: r.message.id, gap: r.hasGapBefore })),
    [
      { id: 'm1', gap: false },
      { id: 'm3', gap: true },
      { id: 'm4', gap: false },
    ],
  );
});

test('renderShareMarkdownHtml escapes raw HTML while rendering headings, lists, code, tables, and mentions', () => {
  const md = [
    '# Weekly Summary',
    '',
    'Hello @[Alex](bot:b1) with <script>alert(1)</script> and **bold** `code`.',
    '',
    '> Key insight',
    '',
    '- [x] Completed item',
    '- [ ] Pending item',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    '| Latency | 42ms |',
    '',
    '```ts',
    'const x = 1 < 2;',
    '```',
  ].join('\n');

  const html = renderShareMarkdownHtml(md);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  assert.equal(html.includes('Hello @Alex'), true);
  assert.equal(html.includes('<h1 class="sh-h sh-h1">Weekly Summary</h1>'), true);
  assert.equal(html.includes('<strong>bold</strong>'), true);
  assert.equal(html.includes('<code class="sh-inline-code">code</code>'), true);
  assert.equal(html.includes('sh-task-box is-checked'), true);
  assert.equal(html.includes('<table class="sh-table">'), true);
  assert.equal(html.includes('const x = 1 &lt; 2;'), true);
});

test('buildConversationShareHtml enforces zero-egress CSP, Clasp Tide footer, gap separator, and data-only images', () => {
  const html = buildConversationShareHtml({
    selectedMessages: [
      {
        id: 'u1',
        role: 'user',
        senderName: 'You',
        text: 'Summarize the Q4 plan',
        attachments: [
          { kind: 'image', name: 'chart.png', dataUri: 'data:image/png;base64,AAAA' },
          { kind: 'image', name: 'remote.png', dataUri: 'https://evil.example/a.png' },
          { kind: 'file', name: 'spec.pdf' },
        ],
      },
      {
        id: 'a2',
        role: 'assistant',
        senderName: 'Planner',
        text: 'Here are the 3 milestones.',
      },
    ],
    allShareableIds: ['u1', 'a1', 'a2'],
    colors: LIGHT_COLORS,
    width: 480,
    brandName: '搭把手',
    conversationTitle: 'Q4 Planning',
    generatedAtLabel: '2026-12-14',
  });

  assert.equal(html.includes("default-src 'none'; img-src data:;"), true);
  assert.equal(html.includes('script-src'), false);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('https://evil.example/a.png'), false);
  assert.equal(html.includes('data:image/png;base64,AAAA'), true);
  assert.equal(html.includes('spec.pdf'), true);
  assert.equal(html.includes('class="sh-gap"'), true);
  assert.equal(html.includes('sh-brand-mark'), true);
  assert.equal(html.includes('搭把手'), true);
  assert.equal(html.includes('Q4 Planning'), true);
});

test('buildConversationShareFilename formats clean timestamped PNG names', () => {
  const name = buildConversationShareFilename('My BOT!!', new Date(2026, 11, 14, 9, 5));
  assert.equal(name, 'my-bot-20261214-0905.png');
});

test('renderShareMarkdownHtml strips XML illegal control chars, handles markdown images, and respects closing fences', () => {
  const html = renderShareMarkdownHtml(
    [
      'ANSI \u001b[31mred\u001b[0m and ![diagram](https://example.com/a.png)',
      '```markdown',
      '```ts nested info line should not close outer fence',
      'const ok = true;',
      '```',
    ].join('\n'),
  );
  assert.equal(html.includes('\u001b'), false);
  assert.equal(html.includes('!<span'), false);
  assert.equal(html.includes('https://example.com/a.png'), false);
  assert.ok(html.includes('diagram'));
  assert.ok(html.includes('const ok = true;'));
});

test('buildConversationShareHtml declares font-family on .sh-stage with static zero-script markup', () => {
  const html = buildConversationShareHtml({
    selectedMessages: [{ id: 'm1', role: 'assistant', senderName: 'Bot', text: 'Hello' }],
    colors: LIGHT_COLORS,
    width: 420,
  });
  assert.match(html, /\.sh-stage\{[^}]*font-family:/);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('id="th-share-stage"'), true);
});

test('computeShareExportMetrics scales normal cards to 2x, caps output pixels, and rejects oversized sources', () => {
  const normal = computeShareExportMetrics(560, 1200, 2);
  assert.equal(normal.sourceTooLarge, false);
  assert.equal(normal.effectiveScale, 2);
  assert.equal(normal.outWidth, 1120);
  assert.equal(normal.outHeight, 2400);

  // 560 * 12000 = 6.72M source pixels -> 2x would exceed 12M output pixels, so effectiveScale downscales
  const tall = computeShareExportMetrics(560, 12_000, 2);
  assert.equal(tall.sourceTooLarge, false);
  assert.ok(tall.effectiveScale < 2 && tall.effectiveScale > 1);
  assert.ok(tall.outWidth * tall.outHeight <= SHARE_EXPORT_MAX_OUTPUT_PIXELS + tall.outWidth + tall.outHeight);

  // Source > 12M pixels is rejected cleanly
  const huge = computeShareExportMetrics(560, Math.ceil(SHARE_EXPORT_MAX_SOURCE_PIXELS / 560) + 100, 2);
  assert.equal(huge.sourceTooLarge, true);
});

test('buildConversationShareSvgLayout renders rich Markdown, CJK wrapping, embedded images, gaps, and Clasp Tide footer', () => {
  const layout = buildConversationShareSvgLayout({
    selectedMessages: [
      {
        id: 'u1',
        role: 'user',
        senderName: 'You',
        text: '请总结一下这份技术方案，包含代码块、表格与图片附件。',
        attachments: [
          { kind: 'image', name: 'snap.png', dataUri: 'data:image/png;base64,AAAA' },
          { kind: 'image', name: 'remote.png', dataUri: 'https://example.com/nope.png' },
          { kind: 'file', name: 'notes.md' },
        ],
      },
      {
        id: 'a3',
        role: 'assistant',
        senderName: 'Planner',
        text: [
          '# 概览',
          '',
          '这是包含 **加粗**、`inline` 和 @[Alex](bot:b1) 的段落。',
          '',
          '> 引用一段关键结论',
          '',
          '- [x] 完成排查',
          '- [ ] 回归测试',
          '',
          '| 平台 | 方案 |',
          '| --- | --- |',
          '| Desktop | 主进程截图 |',
          '| Mobile | 原生分块 + SVG |',
          '',
          '```ts',
          'export const ok = true;',
          '```',
          '',
          '$$',
          'E = mc^2',
          '$$',
        ].join('\n'),
      },
    ],
    allShareableIds: ['u1', 'a2', 'a3'],
    colors: LIGHT_COLORS,
    width: 390,
    brandName: '搭把手',
    conversationTitle: '架构评审',
    generatedAtLabel: '2026-12-14',
    scale: 2,
  });

  assert.equal(layout.sourceTooLarge, false);
  assert.equal(layout.width, 390);
  assert.equal(layout.renderWidth, 780);
  assert.equal(layout.scale, 2);
  assert.ok(layout.height > 400);
  // Only the data:image/* attachment becomes an SVG image; remote URL degrades to file chip
  assert.equal(layout.images.length, 1);
  assert.equal(layout.images[0]?.href, 'data:image/png;base64,AAAA');
  // Gap separator draws 3 circles
  assert.equal(layout.circles.length, 3);
  // Brand footer + header + resolved mention present
  assert.ok(layout.texts.some((t) => t.text === '搭把手'));
  assert.ok(layout.texts.some((t) => t.text === '架构评审'));
  assert.ok(layout.texts.some((t) => t.text.includes('@Alex')));
  assert.ok(layout.texts.some((t) => t.text.includes('export const ok = true;')));
  assert.ok(layout.texts.some((t) => t.text.includes('E = mc^2')));
  assert.equal(layout.brandMark.accentColor, LIGHT_COLORS.accent);
});

test('wrapSvgTextLines wraps long CJK strings cleanly within max width', () => {
  const lines = wrapSvgTextLines('这是一段非常长的中文测试文本用于验证无空格字符也能在指定宽度内自动换行', 140, 14);
  assert.ok(lines.length >= 3);
  assert.ok(lines.every((l) => l.length > 0));
});

test('buildConversationShareHtml hides scrollbars on html/body so tall captures never include scrollbars', () => {
  const html = buildConversationShareHtml({
    selectedMessages: [{ id: 'm1', role: 'assistant', senderName: 'Bot', text: 'Tall content' }],
    colors: LIGHT_COLORS,
    width: 560,
  });
  assert.ok(html.includes('scrollbar-width:none'));
  assert.ok(html.includes('::-webkit-scrollbar'));
});

test('buildConversationShareSvgLayout handles wide tables, 3-digit ordered lists, single-line math, and PNG aspect ratio', () => {
  // 10-column table (colW < 56 on 390px card) -> stacked rows, never overlapping
  const headers = Array.from({ length: 10 }, (_, idx) => `C${idx + 1}`).join(' | ');
  const sep = Array.from({ length: 10 }, () => '---').join(' | ');
  const vals = Array.from({ length: 10 }, (_, idx) => `V${idx + 1}`).join(' | ');

  // Valid PNG header with width=200, height=400 (portrait 1:2)
  const pngHeader = Buffer.alloc(24);
  pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  pngHeader.writeUInt32BE(200, 16);
  pngHeader.writeUInt32BE(400, 20);
  const portraitDataUri = `data:image/png;base64,${pngHeader.toString('base64')}`;

  assert.deepEqual(parseEmbeddedImageDimensions(portraitDataUri), { width: 200, height: 400 });

  const layout = buildConversationShareSvgLayout({
    selectedMessages: [
      {
        id: 'a1',
        role: 'assistant',
        senderName: 'Bot',
        text: [
          `100. Ordered item with wide marker`,
          '',
          `$$E = mc^2$$`,
          '',
          `\\[a^2 + b^2 = c^2\\]`,
          '',
          `| ${headers} |`,
          `| ${sep} |`,
          `| ${vals} |`,
        ].join('\n'),
        attachments: [{ kind: 'image', name: 'portrait.png', dataUri: portraitDataUri }],
      },
    ],
    colors: LIGHT_COLORS,
    width: 390,
  });

  // 3-digit ordered list text must start well after "100." marker
  const markerText = layout.texts.find((t) => t.text === '100.');
  const itemText = layout.texts.find((t) => t.text.includes('Ordered item'));
  assert.ok(markerText && itemText);
  assert.ok(itemText.x >= markerText.x + 32);

  // Single-line display math renders centered without raw $$ or \[ delimiters
  assert.ok(layout.texts.some((t) => t.text === 'E = mc^2' && t.textAnchor === 'middle'));
  assert.ok(layout.texts.some((t) => t.text === 'a^2 + b^2 = c^2' && t.textAnchor === 'middle'));
  assert.equal(
    layout.texts.some((t) => t.text.includes('$$') || t.text.includes('\\[')),
    false,
  );

  // Wide 10-column table stacks into key-value lines anchored at left content padding
  assert.ok(layout.texts.some((t) => t.text.includes('C1: V1')));
  assert.ok(layout.texts.some((t) => t.text.includes('C10: V10')));

  // Portrait 1:2 PNG preserves portrait aspect ratio (height > width, bounded <= 320)
  assert.equal(layout.images.length, 1);
  assert.ok(layout.images[0]!.height > layout.images[0]!.width);
  assert.ok(layout.images[0]!.height <= 320);
});
