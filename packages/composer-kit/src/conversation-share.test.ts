import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConversationShareFilename,
  buildConversationShareHtml,
  buildShareMessageRows,
  renderShareMarkdownHtml,
  type ShareCardMessage,
  type ShareCardThemeColors,
} from './conversation-share';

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
  assert.equal(html.includes('https://evil.example/a.png'), false);
  assert.equal(html.includes('data:image/png;base64,AAAA'), true);
  assert.equal(html.includes('spec.pdf'), true);
  assert.equal(html.includes('class="sh-gap"'), true);
  assert.equal(html.includes('sh-brand-mark'), true);
  assert.equal(html.includes('搭把手'), true);
  assert.equal(html.includes('Q4 Planning'), true);
  assert.equal(html.includes('__tidehandShareExportPng'), true);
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

test('buildConversationShareHtml declares font-family on .sh-stage and wraps foreignObject style in CDATA', () => {
  const html = buildConversationShareHtml({
    selectedMessages: [{ id: 'm1', role: 'assistant', senderName: 'Bot', text: 'Hello' }],
    colors: LIGHT_COLORS,
    width: 420,
  });
  assert.match(html, /\.sh-stage\{[^}]*font-family:/);
  assert.ok(html.includes('<style><![CDATA['));
  assert.ok(html.includes('x="0" y="0"'));
});
