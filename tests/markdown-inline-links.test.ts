import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { Marked, type Token } from 'marked';
import { classifyInlineLink } from '@tidehand/composer-kit';

function tokensContainImage(tokens: readonly Token[] | undefined): boolean {
  if (!tokens) return false;
  for (const child of tokens) {
    if (child.type === 'image') return true;
    if ('tokens' in child && Array.isArray(child.tokens) && tokensContainImage(child.tokens as readonly Token[])) {
      return true;
    }
  }
  return false;
}

function extractPlainLinkLabel(tokens: readonly Token[] | undefined, fallback: string): string {
  if (!tokens || tokens.length === 0) return fallback;
  const parts: string[] = [];
  for (const child of tokens) {
    if ('tokens' in child && Array.isArray(child.tokens) && child.tokens.length > 0) {
      parts.push(extractPlainLinkLabel(child.tokens as readonly Token[], ''));
    } else if ('text' in child && typeof child.text === 'string') {
      parts.push(child.text);
    } else if ('raw' in child && typeof child.raw === 'string') {
      parts.push(child.raw);
    }
  }
  return parts.join('').trim() || fallback;
}

test('desktop formatted Markdown links unwrap inline syntax and preserve image badges', () => {
  const parser = new Marked({ gfm: true, breaks: true });

  const extractLinkToken = (md: string) => {
    const lexed = parser.lexer(md);
    const para = lexed[0];
    assert.ok(para && 'tokens' in para && Array.isArray(para.tokens));
    const link = para.tokens[0];
    assert.ok(link && link.type === 'link');
    return link;
  };

  // 1. Codespan inside file link: [`tokens.css`](src/renderer/theme/tokens.css)
  const codeLink = extractLinkToken('[`tokens.css`](src/renderer/theme/tokens.css)');
  assert.equal(tokensContainImage(codeLink.tokens), false);
  const codePlain = extractPlainLinkLabel(codeLink.tokens, codeLink.text);
  assert.equal(codePlain, 'tokens.css');
  const codeClassified = classifyInlineLink(codeLink.href, codePlain);
  assert.ok(codeClassified);
  assert.equal(codeClassified.displayText, 'tokens.css');
  assert.equal(codeClassified.displayText.includes('`'), false);

  // 2. Bold label inside GitHub PR link: [**feat: card craft #111**](https://github.com/.../pull/111)
  const boldPr = extractLinkToken('[**feat: card craft #111**](https://github.com/FiftySea-Labs/tidehand/pull/111)');
  assert.equal(tokensContainImage(boldPr.tokens), false);
  const prPlain = extractPlainLinkLabel(boldPr.tokens, boldPr.text);
  assert.equal(prPlain, 'feat: card craft #111');
  const prClassified = classifyInlineLink(boldPr.href, prPlain);
  assert.ok(prClassified);
  assert.equal(prClassified.kind, 'github_pr');
  assert.equal(prClassified.displayText, 'feat: card craft');
  assert.equal(prClassified.suffix, '#111');

  // 3. Image badge link: [![CI](badge.svg)](https://github.com/.../pull/111)
  const badge = extractLinkToken(
    '[![CI](https://img.shields.io/badge.svg)](https://github.com/FiftySea-Labs/tidehand/pull/111)',
  );
  assert.equal(tokensContainImage(badge.tokens), true);
});

test('MarkdownContent.tsx routes ordinary external links via window.open and guards formatted/image links', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/renderer/shared/execution/MarkdownContent.tsx'), 'utf8');
  assert.ok(source.includes('tokensContainImage(token.tokens)'));
  assert.ok(source.includes('extractPlainLinkLabel(token.tokens'));
  assert.ok(source.includes("window.open(safeUrl, '_blank', 'noopener,noreferrer')"));
  assert.equal(
    source.includes("invoke('links.open'"),
    false,
    'MarkdownContent must not route ordinary external links through OAuth-only links.open IPC',
  );
});
