import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureLinkFaviconListeners,
  isFaviconOriginFailed,
  isFaviconOriginLoaded,
  resetLinkFaviconRuntimeForTests,
} from '../../src/renderer/shared/execution/link-favicon-runtime';
import { annotateStreamingTailHtml } from '../../src/renderer/shared/execution/markdown-blocks';
import {
  createMarkdownParser,
  getMarkdownCacheStats,
  renderInlineCellHtml,
  renderProseHtml,
  resetMarkdownParserCacheStats,
} from '../../src/renderer/shared/execution/markdown-parser';

afterEach(() => {
  resetLinkFaviconRuntimeForTests();
  document.body.innerHTML = '';
});

describe('Desktop inline link website favicons', () => {
  it('emits CSP-safe favicon overlays for public https links in prose, chips, and tables without pre-writing is-favicon-loaded', () => {
    const proseHtml = renderProseHtml(
      'See [Notion Docs](https://www.notion.so/team/Spec), https://example.com/guide, and https://github.com/FiftySea-Labs/tidehand',
      false,
      'Load image',
    );
    expect(proseHtml).toContain('class="md-link-icon-wrap"');
    expect(proseHtml).not.toContain('is-favicon-loaded');
    expect(proseHtml).toContain('src="https://www.notion.so/favicon.ico"');
    expect(proseHtml).toContain('src="https://example.com/favicon.ico"');
    expect(proseHtml).toContain('src="https://github.com/favicon.ico"');
    expect(proseHtml).toContain('referrerpolicy="no-referrer"');
    expect(proseHtml).toContain('md-link-icon-fallback');
    expect(proseHtml).not.toMatch(/on(?:load|error)=/i);

    const cellHtml = renderInlineCellHtml('[Docs](https://docs.example.org/ref)', false, 'Load image');
    expect(cellHtml).toContain('src="https://docs.example.org/favicon.ico"');
    expect(cellHtml).not.toMatch(/on(?:load|error)=/i);
  });

  it('defaults createMarkdownParser to enableLinkFavicons=false so standalone HTML exports and rich-text copies stay zero-egress', () => {
    const exportParser = createMarkdownParser(false);
    const html = String(
      exportParser.parse('Check [Notion](https://www.notion.so/team/Spec) and https://example.com/guide'),
    );
    expect(html).not.toContain('md-link-favicon');
    expect(html).not.toContain('/favicon.ico');
    expect(html).toContain('md-link-icon');
  });

  it('defers favicons when enableLinkFavicons=false (active streaming tail blocks)', () => {
    const tailHtml = renderProseHtml('Reading https://github.co', false, 'Load image', false, false, false);
    expect(tailHtml).not.toContain('md-link-favicon');
    expect(tailHtml).not.toContain('/favicon.ico');

    const tailCellHtml = renderInlineCellHtml('[WIP](https://example.com/wip)', false, 'Load image', false, false);
    expect(tailCellHtml).not.toContain('md-link-favicon');
  });

  it('keeps local semantic icons without favicon img tags for GitHub subtypes, files, non-443 ports, and private hosts', () => {
    const html = renderProseHtml(
      [
        '[PR #42](https://github.com/org/repo/pull/42)',
        '[Issue #7](https://github.com/org/repo/issues/7)',
        '[Commit](https://github.com/org/repo/commit/a1b2c3d4)',
        '[PDF](https://example.com/report.pdf)',
        '[Code](src/renderer/theme/tokens.css:12)',
        '[Mail](mailto:hi@example.com)',
        '[Flow](#/flows/daily)',
        '[HTTP](http://example.com/insecure)',
        '[Port](https://example.com:8443/app)',
        '[Local](https://localhost:3000/app)',
        '[LAN](https://192.168.1.20/admin)',
        '[Reserved](https://portal.corp/home)',
      ].join(' '),
      false,
      'Load image',
    );
    expect(html).not.toContain('md-link-favicon');
    expect(html).not.toContain('/favicon.ico');
  });

  it('handles document capture-phase load/0x0/error events and selectively evicts only affected prose cache entries', () => {
    ensureLinkFaviconListeners();
    resetMarkdownParserCacheStats();

    const unrelatedMd = 'Unrelated paragraph with no broken host: [Good](https://good.example.com/a)';
    renderProseHtml(unrelatedMd, false, 'Load image');

    const container = document.createElement('div');
    const md =
      'Visit [OK](https://ok.example.com/a), [Empty](https://empty.example.com/e), and [Dead](https://dead.example.com/b)';
    container.innerHTML = renderProseHtml(md, false, 'Load image');
    document.body.appendChild(container);

    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img.md-link-favicon'));
    expect(imgs).toHaveLength(3);

    const okImg = imgs[0]!;
    Object.defineProperty(okImg, 'naturalWidth', { value: 32, configurable: true });
    Object.defineProperty(okImg, 'naturalHeight', { value: 32, configurable: true });
    okImg.dispatchEvent(new Event('load'));
    expect(okImg.closest('.md-link-icon-wrap')?.classList.contains('is-favicon-loaded')).toBe(true);
    expect(isFaviconOriginLoaded('https://ok.example.com')).toBe(true);

    // 0×0 response should remove the broken <img> and record negative cache.
    const emptyImg = imgs[1]!;
    Object.defineProperty(emptyImg, 'naturalWidth', { value: 0, configurable: true });
    Object.defineProperty(emptyImg, 'naturalHeight', { value: 0, configurable: true });
    emptyImg.dispatchEvent(new Event('load'));
    expect(container.querySelector('img[src="https://empty.example.com/favicon.ico"]')).toBeNull();
    expect(isFaviconOriginFailed('https://empty.example.com')).toBe(true);

    // Network error removes <img> and selectively evicts cached HTML containing dead origin.
    const deadImg = imgs[2]!;
    deadImg.dispatchEvent(new Event('error'));
    expect(container.querySelector('img[src="https://dead.example.com/favicon.ico"]')).toBeNull();
    expect(isFaviconOriginFailed('https://dead.example.com')).toBe(true);

    // Unrelated cached entry must remain a cache hit (no coarse clear).
    const beforeStats = getMarkdownCacheStats();
    renderProseHtml(unrelatedMd, false, 'Load image');
    const afterStats = getMarkdownCacheStats();
    expect(afterStats.hits).toBe(beforeStats.hits + 1);

    // Re-rendering the affected Markdown omits failed origins while keeping valid ones
    // (and never pre-writes `is-favicon-loaded` in static HTML).
    const nextHtml = renderProseHtml(md, false, 'Load image');
    expect(nextHtml).toContain('class="md-link-icon-wrap"');
    expect(nextHtml).not.toContain('is-favicon-loaded');
    expect(nextHtml).toContain('src="https://ok.example.com/favicon.ico"');
    expect(nextHtml).not.toContain('src="https://empty.example.com/favicon.ico"');
    expect(nextHtml).not.toContain('src="https://dead.example.com/favicon.ico"');
  });

  it('keeps md-link-icon-wrap free of th-stream-chunk while fading trailing text during streaming', () => {
    const html = renderProseHtml('Check [Docs](https://example.com/docs) right now', false, 'Load image');
    const annotated = annotateStreamingTailHtml(html, [{ id: 1, length: 9, revealedAt: 100 }], 110, {
      fadeMs: 220,
      dotState: 'live',
    });

    const container = document.createElement('div');
    container.innerHTML = annotated;
    const iconWrap = container.querySelector('.md-link-icon-wrap');
    expect(iconWrap).not.toBeNull();
    expect(iconWrap?.querySelector('img.md-link-favicon')?.getAttribute('src')).toBe('https://example.com/favicon.ico');
    // The real streaming word-fade span class is `th-stream-chunk`; verify it never enters `.md-link-icon-wrap`
    // while genuinely animating the trailing text outside the link icon.
    expect(iconWrap?.querySelector('.th-stream-chunk')).toBeNull();
    const chunks = Array.from(container.querySelectorAll('.th-stream-chunk')).map((el) => el.textContent);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.join('')).toContain('right now');
  });
});
