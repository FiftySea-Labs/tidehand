import assert from 'node:assert/strict';
import test from 'node:test';
import { stripMarkdownForQuotePreview } from './quote-preview';

test('stripMarkdownForQuotePreview removes bold, italic, inline code, links, headings, and fences', () => {
  assert.equal(
    stripMarkdownForQuotePreview('已完成 **P0 / P1 / P2** 修复，见 `transcript.css` 与 [说明](https://example.com)'),
    '已完成 P0 / P1 / P2 修复，见 transcript.css 与 说明',
  );
  assert.equal(
    stripMarkdownForQuotePreview('## 标题\n> 引用一段 *斜体*、_下划线斜体_ 和 ~~删除线~~\n- 列表项'),
    '标题 引用一段 斜体、下划线斜体 和 删除线 列表项',
  );
  assert.equal(stripMarkdownForQuotePreview('```ts\nconst x = 1;\n```\n完成'), 'const x = 1; 完成');
  assert.equal(stripMarkdownForQuotePreview(''), '');
});

test('stripMarkdownForQuotePreview preserves snake_case identifiers, env vars, and inline hashes', () => {
  assert.equal(
    stripMarkdownForQuotePreview('Check `read_file_sync` and OPENAI_API_KEY in foo_bar_baz.ts'),
    'Check read_file_sync and OPENAI_API_KEY in foo_bar_baz.ts',
  );
  assert.equal(stripMarkdownForQuotePreview('Issue # 42 is fixed'), 'Issue # 42 is fixed');
});
