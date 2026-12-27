import { createSignal } from 'solid-js';
import { describe, expect, it } from 'vitest';
import {
  applyStepNoteOverlay,
  mergeRemoteRunOverlay,
} from '../../src/renderer/features/bots/page/createRemoteRunOverlay';
import { MarkdownContent } from '../../src/renderer/shared/execution/MarkdownContent';
import { MessageSteps } from '../../src/renderer/shared/execution/MessageSteps';
import {
  formatInlineCodeHtml,
  getMarkdownCacheStats,
  renderInlineCellHtml,
  renderProseHtml,
  resetMarkdownParserCacheStats,
  splitMarkdownSegments,
} from '../../src/renderer/shared/execution/markdown-parser';
import type { Run } from '../../src/shared/host';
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

  it('keeps MarkdownTableBlock mounted across streaming row updates and preserves cross-table reference links', async () => {
    const row1 = '| Domain | Price |\n| --- | --- |\n| filmwits.com | $12.08 |';
    const row2 = `${row1}\n| spotgy.com | $12.08 |`;
    const [text, setText] = createSignal(row1);
    const view = renderWithProviders(() => <MarkdownContent text={text()} streaming />, { language: 'en' });
    try {
      await flushUi();
      const firstCard = view.container.querySelector('.md-table-card');
      expect(firstCard).toBeTruthy();
      setText(row2);
      await flushUi();
      const secondCard = view.container.querySelector('.md-table-card');
      expect(secondCard).toBe(firstCard);
      expect(secondCard?.querySelectorAll('tbody tr').length).toBe(2);
    } finally {
      view.unmount();
    }

    const refDoc = [
      'See [Namecheap][nc] before checking the table:',
      '',
      '| Domain | Price |',
      '| --- | --- |',
      '| filmwits.com | $12.08 |',
      '',
      '[nc]: https://www.namecheap.com',
    ].join('\n');
    const segs = splitMarkdownSegments(refDoc);
    expect(segs.some((s) => s.kind === 'table')).toBe(true);
    const proseSeg = segs.find((s) => s.kind === 'markdown');
    expect(proseSeg && proseSeg.kind === 'markdown').toBe(true);
    if (proseSeg && proseSeg.kind === 'markdown') {
      const html = renderProseHtml(proseSeg.text, false, 'Load');
      expect(html).toContain('https://www.namecheap.com');
    }
  });

  it('renders a non-empty summary label in MessageSteps when only stepNotes are present and merges remote run.stepNote overlay', async () => {
    const notesOnlyRun: Run = {
      id: 'run-notes-only',
      version: 1,
      status: 'running',
      lastSeq: 2,
      createdAt: 1000,
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'check' },
      },
      text: '',
      stepNotes: [{ id: 'note-1', text: '先扫描清单。', createdAt: 1000, afterStepCount: 0 }],
    };

    const view = renderWithProviders(() => <MessageSteps run={notesOnlyRun} />, { language: 'zh-CN' });
    try {
      await flushUi();
      const summary = view.container.querySelector('.message-steps-summary')?.textContent?.trim();
      expect(summary).toContain('1 条进展记录');
    } finally {
      view.unmount();
    }

    // Remote desktop overlay resets pre-tool chatter on run.stepNote instead of concatenating onto stale item.text.
    const staleAuthoritative: Run = {
      ...notesOnlyRun,
      text: '先扫描 12-08 已删除清单。',
      stepNotes: undefined,
    };
    const afterNote = applyStepNoteOverlay(
      { 'run-notes-only': { text: '先扫描 12-08 已删除清单。' } },
      'run-notes-only',
      {
        resetText: true,
        note: { id: 'note-1', text: '先扫描 12-08 已删除清单。', createdAt: 1000, afterStepCount: 0 },
      },
      2,
    );
    const afterFinalDelta = {
      ...afterNote,
      'run-notes-only': {
        ...afterNote['run-notes-only'],
        text: '最终回复：完成。',
      },
    };
    const merged = mergeRemoteRunOverlay(staleAuthoritative, afterFinalDelta['run-notes-only']);
    expect(merged.text).toBe('最终回复：完成。');
    expect(merged.stepNotes?.length).toBe(1);
    expect(merged.stepNotes?.[0]?.text).toBe('先扫描 12-08 已删除清单。');
  });

  it('inserts display-only <wbr> break hints into long inline code tokens without altering short code spans', () => {
    expect(formatInlineCodeHtml('/data')).toBe('/data');
    expect(formatInlineCodeHtml('config.properties')).toBe('config.properties');
    const longPath = '/opt/app/backups/archive-data-backup-20260101-120000.tar.gz';
    const html = formatInlineCodeHtml(longPath);
    expect(html).toContain('/<wbr>');
    expect(html).toContain('-<wbr>');
    expect(html.replace(/<wbr>/g, '')).toBe(longPath);

    const rendered = renderProseHtml(`Backup to \`${longPath}\` and \`worker-daemon.service\``, false, 'Load');
    expect(rendered).toContain('<code>/<wbr>opt/<wbr>app/<wbr>backups/');
    expect(rendered).toContain('<code>worker-<wbr>daemon.service</code>');
  });
});
