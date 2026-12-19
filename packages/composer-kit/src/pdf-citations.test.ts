import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePdfPageCitations } from './pdf-citations';

test('parsePdfPageCitations matches single page, page ranges, and file-qualified citations', () => {
  const input =
    'Revenue rose 24% YoY [p.14], margin guidance is detailed in [p.14-16], and segment mix appears in [NVDA-Q3.pdf p.22] and [2025年Q3财报.pdf, p.8–10].';
  const res = parsePdfPageCitations(input);
  assert.equal(res.length, 4);

  assert.deepEqual(
    res.map((m) => ({
      raw: m.raw,
      page: m.page,
      endPage: m.endPage,
      fileName: m.fileName,
      label: m.label,
      slice: input.slice(m.start, m.end),
    })),
    [
      { raw: '[p.14]', page: 14, endPage: undefined, fileName: undefined, label: 'p.14', slice: '[p.14]' },
      { raw: '[p.14-16]', page: 14, endPage: 16, fileName: undefined, label: 'p.14-16', slice: '[p.14-16]' },
      {
        raw: '[NVDA-Q3.pdf p.22]',
        page: 22,
        endPage: undefined,
        fileName: 'NVDA-Q3.pdf',
        label: 'NVDA-Q3.pdf p.22',
        slice: '[NVDA-Q3.pdf p.22]',
      },
      {
        raw: '[2025年Q3财报.pdf, p.8–10]',
        page: 8,
        endPage: 10,
        fileName: '2025年Q3财报.pdf',
        label: '2025年Q3财报.pdf p.8-10',
        slice: '[2025年Q3财报.pdf, p.8–10]',
      },
    ],
  );
});

test('parsePdfPageCitations strictly skips fenced code blocks, inline code, math, and Markdown links', () => {
  const input = [
    'Before [p.1]',
    '```md',
    'Ignored inside fence [p.2] and [NVDA.pdf p.3]',
    '```',
    'Inline code `[p.4]` and ``[NVDA.pdf p.5]`` must be skipped.',
    'Inline math $x + [p.6] = y$ and \\(a + [p.7]\\) must be skipped.',
    '$$',
    'y = [p.8]',
    '$$',
    'Markdown link [p.9](https://example.com) and mention @[p.10](file:a.pdf) skipped.',
    'Currency $12.08 does not swallow [p.11].',
    'After [Q3 Report (Final).pdf p.12].',
  ].join('\n');

  const res = parsePdfPageCitations(input);
  assert.deepEqual(
    res.map((m) => ({ page: m.page, fileName: m.fileName })),
    [
      { page: 1, fileName: undefined },
      { page: 11, fileName: undefined },
      { page: 12, fileName: 'Q3 Report (Final).pdf' },
    ],
  );
});

test('parsePdfPageCitations rejects invalid page numbers and inverted ranges', () => {
  const input = 'Bad: [p.0] [p.16-14] [p.10000] [doc.txt p.4] [p.abc] — Good: [P. 3]';
  const res = parsePdfPageCitations(input);
  assert.equal(res.length, 1);
  assert.equal(res[0]!.page, 3);
  assert.equal(res[0]!.label, 'p.3');
});
