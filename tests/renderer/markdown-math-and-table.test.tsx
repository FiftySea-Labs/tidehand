import { describe, expect, it } from 'vitest';
import { MarkdownContent } from '../../src/renderer/shared/execution/MarkdownContent';
import {
  getMarkdownCacheStats,
  renderInlineCellHtml,
  renderProseHtml,
  resetMarkdownParserCacheStats,
  splitMarkdownSegments,
} from '../../src/renderer/shared/execution/markdown-parser';
import { flushUi, renderWithProviders } from './render-helper';

describe('MarkdownContent math currency guard, remend streaming, and interactive wide tables', () => {
  it('never misparses CJK parenthesized dollar amounts as KaTeX math', () => {
    const prose =
      'Namecheap 价格已取到（filmwits.com $12.08 首年 / $15.98 续费，无溢价标记）。批量核其余候选价格 + 历史存档内容。价格全部确认一致（$12.08 首年 / $15.98 续费，无溢价标记）。';
    const html = renderProseHtml(prose, false, 'Load');
    expect(html).not.toContain('katex');
    expect(html.match(/\$12\.08/g)?.length).toBe(2);
    expect(html.match(/\$15\.98/g)?.length).toBe(2);

    const cellHtml = renderInlineCellHtml('$12.08 / $15.98', false, 'Load');
    expect(cellHtml).not.toContain('katex');
    expect(cellHtml).toContain('$12.08 / $15.98');

    // Mentions with multiple `$` path segments stay atomic chips and LRU prose cache hits on repeat renders.
    resetMarkdownParserCacheStats();
    const mentionDoc =
      '检查 @[route](file:src/routes/$org/$id.tsx) 和 [![CI](https://img.shields.io/badge.svg)](https://github.com/FiftySea-Labs/tidehand/pull/111)';
    const first = renderProseHtml(mentionDoc, true, 'Load');
    const second = renderProseHtml(mentionDoc, true, 'Load');
    expect(first).toBe(second);
    expect(first).toContain('mention-chip');
    expect(first).toContain('<img ');
    expect(first).not.toContain('katex');
    expect(getMarkdownCacheStats().hits).toBeGreaterThanOrEqual(1);
  });

  it('renders valid inline, bracket, and block LaTeX and falls back cleanly on invalid expressions', () => {
    const mathDoc = [
      '公式 $E = mc^2$ 与 \\(a^2 + b^2 = c^2\\)，行内代码 `$12.08` 不变。',
      '',
      '$$',
      '\\frac{1}{2} + \\sqrt{x}',
      '$$',
      '',
      '\\[',
      '\\sum_{i=1}^{n} i',
      '\\]',
      '',
      '非法表达式 $\\unknowncommand{1}$ 回退原文。',
    ].join('\n');

    const html = renderProseHtml(mathDoc, false, 'Load');
    expect(html).toContain('katex');
    expect(html).toContain('md-math-block');
    expect(html).toContain('<code>$12.08</code>');
    expect(html).toContain('$\\unknowncommand{1}$');
    expect(html).not.toContain('katex-error');
  });

  it('self-heals unfinished streaming Markdown via remend without misinterpreting currency', async () => {
    const view = renderWithProviders(
      () => <MarkdownContent text="当前进度：**正在核查 $12.08 / $15.98 与 `filmwits.com" streaming />,
      { language: 'zh-CN' },
    );
    try {
      await flushUi();
      expect(view.container.querySelector('strong')).toBeTruthy();
      expect(view.container.querySelector('code')?.textContent).toBe('filmwits.com');
      expect(view.container.querySelector('.katex')).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it('renders multi-column GFM tables in MarkdownTableBlock with toolbar, colgroup widths, and fullscreen modal', async () => {
    const doc = [
      '### 本轮候选（2 个）',
      '',
      '| 域名 | 构词 | 用途 | 掉落日期口径 | 历史风险 | 首年 / 续费 | 溢价 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| **filmwits.com** (8) | film + wits，双拼巧思 | 影像 / 创作作品集 | NameDry 2026-12-07 | Wayback 2025-02 仅默认页 → 低 | $12.08 / $15.98 | 未见标记 |',
      '| **spotgy.com** (6) | coined short | 个人主页 / 工作室 | HumbleWorth 12-07 | Wayback 2021-12 停放页 → 低 | $12.08 / $15.98 | 未见标记 |',
    ].join('\n');

    const segs = splitMarkdownSegments(doc);
    expect(segs.map((s) => s.kind)).toEqual(['markdown', 'table']);

    const view = renderWithProviders(() => <MarkdownContent text={doc} />, { language: 'zh-CN' });
    try {
      await flushUi();
      const card = view.container.querySelector('.md-table-card');
      expect(card).toBeTruthy();
      expect(card?.querySelector('.md-table-meta')?.textContent).toContain('2');
      expect(card?.querySelector('.md-table-meta')?.textContent).toContain('7');
      const cols = card?.querySelectorAll('colgroup col') ?? [];
      expect(cols.length).toBe(7);
      const table = card?.querySelector('table.md-table') as HTMLTableElement | null;
      expect(table).toBeTruthy();
      expect(Number.parseInt(table!.style.minWidth, 10)).toBeGreaterThan(760);
      expect(card?.querySelector('.katex')).toBeNull();

      // Open fullscreen modal via expand button.
      const expandBtn = card?.querySelector('button[aria-label="全屏查看表格"]') as HTMLButtonElement | null;
      expect(expandBtn).toBeTruthy();
      expandBtn!.click();
      await flushUi();
      const modalTable = document.body.querySelector('.modal-table-fullscreen table.md-table.is-sticky-head');
      expect(modalTable).toBeTruthy();
    } finally {
      view.unmount();
    }
  });
});
