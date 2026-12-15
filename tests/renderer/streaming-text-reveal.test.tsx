import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownContent } from '../../src/renderer/shared/execution/MarkdownContent';
import {
  annotateStreamingTailHtml,
  reconcileProseBlocks,
  splitProseBlocks,
} from '../../src/renderer/shared/execution/markdown-blocks';
import { flushUi, renderWithProviders } from './render-helper';

describe('Desktop streaming text reveal & incremental block stability', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('splits prose into stable blocks and preserves DOM node identity of completed paragraphs while tail streams', async () => {
    vi.useFakeTimers();
    const [text, setText] = createSignal('First completed paragraph.\n\nSecond paragraph starts');
    const [streaming, setStreaming] = createSignal(true);
    const view = renderWithProviders(() => <MarkdownContent text={text()} streaming={streaming()} />, {
      language: 'en',
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      const blocksBefore = view.container.querySelectorAll('.md-prose-block');
      expect(blocksBefore.length).toBe(2);
      const firstBlockEl = blocksBefore[0];
      const firstParagraphEl = firstBlockEl?.querySelector('p');
      expect(firstBlockEl).toBeTruthy();
      expect(firstParagraphEl?.textContent).toBe('First completed paragraph.');
      expect(view.container.querySelector('.th-stream-tail-dot')).toBeTruthy();

      // Stream additional content into the second paragraph and append a third paragraph.
      setText('First completed paragraph.\n\nSecond paragraph starts growing.\n\nThird paragraph arrives.');
      await vi.advanceTimersByTimeAsync(240);

      const blocksAfter = view.container.querySelectorAll('.md-prose-block');
      expect(blocksAfter.length).toBe(3);
      // Completed first block and its inner `<p>` node are strictly untouched (`===`), preserving selection.
      expect(blocksAfter[0]).toBe(firstBlockEl);
      expect(blocksAfter[0]?.querySelector('p')).toBe(firstParagraphEl);

      // Settle stream: all `.th-stream-chunk` spans collapse cleanly after end-drain + dot exit.
      setStreaming(false);
      await vi.advanceTimersByTimeAsync(450);

      expect(view.container.querySelector('.th-stream-chunk')).toBeNull();
      expect(view.container.querySelector('.th-stream-tail-dot')).toBeNull();
      expect(view.container.querySelectorAll('.md-prose-block')[0]).toBe(firstBlockEl);
    } finally {
      view.unmount();
    }
  });

  it('mounts historical (non-streaming) messages without reveal spans, entrance classes, or tail dots', async () => {
    const view = renderWithProviders(() => <MarkdownContent text={'Paragraph one.\n\nParagraph two.'} />, {
      language: 'en',
    });
    try {
      await flushUi();
      expect(view.container.querySelector('.th-stream-chunk')).toBeNull();
      expect(view.container.querySelector('.is-stream-entering')).toBeNull();
      expect(view.container.querySelector('.th-stream-tail-dot')).toBeNull();
      expect(view.container.querySelectorAll('.md-prose-block').length).toBe(2);
    } finally {
      view.unmount();
    }
  });

  it('bypasses pacing and reveal spans under Reduce Motion (`data-motion="reduce"`)', async () => {
    document.documentElement.dataset.motion = 'reduce';
    const [text, setText] = createSignal('Hello');
    const view = renderWithProviders(() => <MarkdownContent text={text()} streaming />, { language: 'en' });
    try {
      await flushUi();
      setText('Hello reduced motion immediate full update');
      await flushUi();
      expect(view.container.textContent).toContain('Hello reduced motion immediate full update');
      expect(view.container.querySelector('.th-stream-chunk')).toBeNull();
    } finally {
      delete document.documentElement.dataset.motion;
      view.unmount();
    }
  });

  it('annotateStreamingTailHtml preserves HTML entities, skips katex/chips, and injects inline dot', () => {
    const html = '<p>Compare A &amp; B with <span class="katex">x^2</span> and world</p>';
    const annotated = annotateStreamingTailHtml(html, [{ id: 1, length: 5, revealedAt: 100 }], 140, {
      fadeMs: 220,
      dotState: 'live',
    });
    expect(annotated).toContain('Compare A &amp; B with <span class="katex">x^2</span> and ');
    expect(annotated).toContain('<span class="th-stream-chunk" style="animation-delay:-40ms">world</span>');
    expect(annotated).toContain('<span class="th-stream-tail-dot" aria-hidden="true"></span></p>');
  });

  it('reconcileProseBlocks keeps leading block references identical across appends', () => {
    const first = splitProseBlocks('One\n\nTwo', '0:markdown');
    const second = reconcileProseBlocks(first, splitProseBlocks('One\n\nTwo plus\n\nThree', '0:markdown'));
    expect(second.length).toBe(3);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
  });
});
