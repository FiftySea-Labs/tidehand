import { describe, expect, it } from 'vitest';
import {
  preprocessProjectReadingMarkdown,
  stripMarkdownFrontmatter,
} from '../../src/renderer/features/projects/project-file-utils';
import { renderProseHtml } from '../../src/renderer/shared/execution/markdown-parser';

describe('Projects wiki-links, frontmatter stripping, and markdown-parser XSS guard', () => {
  it('strips standard, BOM-prefixed, and trailing-space YAML frontmatter cleanly', () => {
    const sample = '\uFEFF---  \ntitle: Note\ntags:\n  - a\n---  \n\n# Body\n';
    expect(stripMarkdownFrontmatter(sample)).toBe('\n# Body\n');
    expect(stripMarkdownFrontmatter('# Plain Heading')).toBe('# Plain Heading');
  });

  it('converts wiki-links outside code and preserves code blocks, inline spans, and parens', () => {
    const md = [
      '---',
      'title: Hub',
      '---',
      'See [[02-Thesis/NVDA (2026)|NVDA Note]] and [[PROJECT]].',
      '',
      'Inline code `[[keep-inline]]` must stay raw.',
      '',
      '```python',
      'matrix = [[1, 2], [3, 4]]',
      'df[["col_a", "col_b"]]',
      '```',
      '',
      '~~~json',
      '{"nested": [[10, 20]]}',
      '~~~',
    ].join('\n');

    const processed = preprocessProjectReadingMarkdown(md);
    expect(processed).toContain('[NVDA Note](#project-link:02-Thesis%2FNVDA%20%282026%29)');
    expect(processed).toContain('[PROJECT](#project-link:PROJECT)');
    expect(processed).toContain('`[[keep-inline]]`');
    expect(processed).toContain('matrix = [[1, 2], [3, 4]]');
    expect(processed).toContain('{"nested": [[10, 20]]}');
  });

  it('renders #project-link: as .project-wiki-link and neutralizes attribute/XSS payloads', () => {
    const safeHtml = renderProseHtml('Link: [NVDA Note](#project-link:02-Thesis%2FNVDA-Thesis)', false, 'Load image');
    expect(safeHtml).toContain('class="project-wiki-link"');
    expect(safeHtml).toContain('href="#project-link:02-Thesis%2FNVDA-Thesis"');

    const xssHtml = renderProseHtml(
      '[<script>alert(1)</script>](#project-link:foo" onclick="alert(1))',
      false,
      'Load image',
    );
    expect(xssHtml).not.toContain('<script>');
    expect(xssHtml).not.toContain('onclick="alert(1)"');

    const jsSchemeHtml = renderProseHtml('[click](javascript:alert(1))', false, 'Load image');
    expect(jsSchemeHtml).not.toContain('javascript:');
  });

  it('enables GFM task checkboxes only when interactiveTaskCheckboxes is true', () => {
    const md = '- [x] Done\n- [ ] Todo\n';
    const readonlyHtml = renderProseHtml(md, false, 'Load image', false, false);
    expect(readonlyHtml).toContain('type="checkbox"');
    expect(readonlyHtml).toContain('disabled');

    const interactiveHtml = renderProseHtml(md, false, 'Load image', false, true);
    expect(interactiveHtml).toContain('type="checkbox"');
    expect(interactiveHtml).not.toContain('disabled');
  });
});
