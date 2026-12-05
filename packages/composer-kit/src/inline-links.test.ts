import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink, trimBareUrlPunctuation } from './inline-links';

test('classifyInlineLink rejects unsafe protocols and empty inputs', () => {
  assert.equal(classifyInlineLink('javascript:alert(1)', 'click'), null);
  assert.equal(classifyInlineLink('DATA:text/html,<b>hi</b>', 'html'), null);
  assert.equal(classifyInlineLink('vbscript:msgbox(1)', 'vb'), null);
  assert.equal(classifyInlineLink('blob:https://example.com/123', 'blob'), null);
  assert.equal(classifyInlineLink('', 'empty'), null);
  assert.equal(classifyInlineLink(undefined, 'none'), null);
});

test('classifyInlineLink applies Style A hybrid routing for prose vs bare web links', () => {
  const prose = classifyInlineLink(
    'https://developer.apple.com/design/human-interface-guidelines/',
    'Apple HIG 排版指南',
  );
  assert.ok(prose);
  assert.equal(prose.kind, 'web');
  assert.equal(prose.style, 'prose');
  assert.equal(prose.action, 'external');
  assert.equal(prose.displayText, 'Apple HIG 排版指南');
  assert.equal(prose.host, 'developer.apple.com');
  assert.equal(prose.isBareUrl, false);

  const bare = classifyInlineLink(
    'https://www.developer.apple.com/design/human-interface-guidelines/typography',
    'https://www.developer.apple.com/design/human-interface-guidelines/typography',
  );
  assert.ok(bare);
  assert.equal(bare.kind, 'web');
  assert.equal(bare.style, 'chip');
  assert.equal(bare.isBareUrl, true);
  assert.ok(bare.displayText.startsWith('developer.apple.com/'));
  assert.ok(bare.displayText.length <= 40);
});

test('classifyInlineLink classifies GitHub PR and Issue URLs with #num suffix', () => {
  const barePr = classifyInlineLink(
    'https://github.com/FiftySea-Labs/tidehand/pull/111',
    'https://github.com/FiftySea-Labs/tidehand/pull/111',
  );
  assert.ok(barePr);
  assert.equal(barePr.kind, 'github_pr');
  assert.equal(barePr.style, 'chip');
  assert.equal(barePr.displayText, 'tidehand');
  assert.equal(barePr.suffix, '#111');

  const labeledPr = classifyInlineLink('https://github.com/FiftySea-Labs/tidehand/pull/111', 'feat: card craft #111');
  assert.ok(labeledPr);
  assert.equal(labeledPr.kind, 'github_pr');
  assert.equal(labeledPr.displayText, 'feat: card craft');
  assert.equal(labeledPr.suffix, '#111');

  const issue = classifyInlineLink(
    'https://github.com/FiftySea-Labs/tidehand/issues/42',
    'https://github.com/FiftySea-Labs/tidehand/issues/42',
  );
  assert.ok(issue);
  assert.equal(issue.kind, 'github_issue');
  assert.equal(issue.style, 'chip');
  assert.equal(issue.displayText, 'tidehand');
  assert.equal(issue.suffix, '#42');
});

test('classifyInlineLink classifies local files, docs, PDFs, folders, and line numbers', () => {
  const code = classifyInlineLink('file:///workspace/src/renderer/theme/tokens.css#L42-L58', 'tokens.css');
  assert.ok(code);
  assert.equal(code.kind, 'code_file');
  assert.equal(code.style, 'chip');
  assert.equal(code.action, 'copy_path');
  assert.equal(code.displayText, 'tokens.css');
  assert.equal(code.suffix, ':42-58');
  assert.equal(code.copyPath, '/workspace/src/renderer/theme/tokens.css:42-58');

  const relCode = classifyInlineLink('apps/mobile/src/theme/tokens.ts:360', 'apps/mobile/src/theme/tokens.ts:360');
  assert.ok(relCode);
  assert.equal(relCode.kind, 'code_file');
  assert.equal(relCode.displayText, 'tokens.ts');
  assert.equal(relCode.suffix, ':360');

  const doc = classifyInlineLink('docs/architecture.md', 'architecture.md');
  assert.ok(doc);
  assert.equal(doc.kind, 'doc_file');
  assert.equal(doc.style, 'chip');

  const localPdf = classifyInlineLink('reports/q4-review.pdf', 'q4-review.pdf');
  assert.ok(localPdf);
  assert.equal(localPdf.kind, 'pdf_file');
  assert.equal(localPdf.action, 'copy_path');

  const remotePdf = classifyInlineLink('https://example.com/files/design-spec.pdf', 'design-spec.pdf');
  assert.ok(remotePdf);
  assert.equal(remotePdf.kind, 'pdf_file');
  assert.equal(remotePdf.action, 'external');
  assert.equal(remotePdf.style, 'chip');

  const folder = classifyInlineLink('src/renderer/shared/execution/', 'src/renderer/shared/execution/');
  assert.ok(folder);
  assert.equal(folder.kind, 'folder');
  assert.equal(folder.displayText, 'shared/execution/');
});

test('classifyInlineLink handles internal entity routes and mailto links', () => {
  const flow = classifyInlineLink('#/flows/flow-release-guard', '双端发版前自动巡检');
  assert.ok(flow);
  assert.equal(flow.kind, 'flow_entity');
  assert.equal(flow.style, 'chip');
  assert.equal(flow.action, 'internal_route');
  assert.equal(flow.internalRoute, 'flows/flow-release-guard');
  assert.equal(flow.displayText, '双端发版前自动巡检');

  const deepFlow = classifyInlineLink('tidehand://runs/run-2026-01', 'tidehand://runs/run-2026-01');
  assert.ok(deepFlow);
  assert.equal(deepFlow.kind, 'flow_entity');
  assert.equal(deepFlow.internalRoute, 'runs/run-2026-01');
  assert.equal(deepFlow.displayText, 'runs/run-2026-01');

  const mail = classifyInlineLink('mailto:hello@tidehand.app', 'hello@tidehand.app');
  assert.ok(mail);
  assert.equal(mail.kind, 'mail');
  assert.equal(mail.style, 'prose');
  assert.equal(mail.action, 'external');
  assert.equal(mail.displayText, 'hello@tidehand.app');
});

test('trimBareUrlPunctuation strips trailing CJK/Latin punctuation while preserving balanced parens', () => {
  assert.deepEqual(trimBareUrlPunctuation('https://example.com/docs。'), {
    url: 'https://example.com/docs',
    trailing: '。',
  });
  assert.deepEqual(trimBareUrlPunctuation('https://en.wikipedia.org/wiki/Rust_(programming_language)).'), {
    url: 'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    trailing: ').',
  });
});
