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

  it('annotateStreamingTailHtml never splits UTF-16 surrogate pairs and places tail dot outside inline links', () => {
    const emojiHtml = '<p>Hi 🚀</p>';
    const annotatedEmoji = annotateStreamingTailHtml(emojiHtml, [{ id: 1, length: 1, revealedAt: 100 }], 100, {
      fadeMs: 220,
      dotState: 'live',
    });
    expect(annotatedEmoji).toContain('<span class="th-stream-chunk" style="animation-delay:0ms">🚀</span>');
    // Ensure zero lone UTF-16 surrogates exist anywhere in the output.
    const hasLoneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      annotatedEmoji,
    );
    expect(hasLoneSurrogate).toBe(false);

    const linkHtml = '<p>See <a href="https://example.com/guide">Docs</a></p>';
    const annotatedLink = annotateStreamingTailHtml(linkHtml, [{ id: 1, length: 4, revealedAt: 100 }], 100, {
      fadeMs: 220,
      dotState: 'live',
    });
    expect(annotatedLink).toContain('</a><span class="th-stream-tail-dot" aria-hidden="true"></span></p>');
  });

  it('does not re-fade already settled prose when a long markdown link finishes streaming', async () => {
    vi.useFakeTimers();
    const settledPrefix = 'Already settled sentence from 3s ago. ';
    const [text, setText] = createSignal(settledPrefix);
    const view = renderWithProviders(() => <MarkdownContent text={text()} streaming />, { language: 'en' });
    try {
      await vi.advanceTimersByTimeAsync(400);
      // Append a long-URL link whose raw Markdown length (53) exceeds visible text length (4).
      setText(`${settledPrefix}[Docs](https://very-long-url.example.com/guide/intro)`);
      await vi.advanceTimersByTimeAsync(350);

      const chunks = Array.from(view.container.querySelectorAll('.th-stream-chunk')).map((el) => el.textContent ?? '');
      // Already settled prefix must never be re-wrapped in `.th-stream-chunk`.
      expect(chunks.join('')).not.toContain('Already settled');
      // Tail dot must sit outside `<a>`.
      const linkEl = view.container.querySelector('a');
      expect(linkEl?.querySelector('.th-stream-tail-dot')).toBeNull();
      expect(view.container.querySelector('.th-stream-tail-dot')).toBeTruthy();
    } finally {
      view.unmount();
    }
  });

  it('does not replay entrance animations when mounting into an existing long active stream (>240 chars)', async () => {
    const longExisting = `${'Existing streamed content already visible before switching sessions. '.repeat(5)}\n\nSecond paragraph.`;
    const view = renderWithProviders(() => <MarkdownContent text={longExisting} streaming />, { language: 'en' });
    try {
      await flushUi();
      expect(view.container.querySelector('.is-stream-entering')).toBeNull();
    } finally {
      view.unmount();
    }
  });
});
