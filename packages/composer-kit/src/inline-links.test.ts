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

  // Root-level files with `:line` or `:start-end` must NOT be mistaken for unknown URL schemes.
  const rootCode = classifyInlineLink('tokens.ts:42', 'tokens.ts:42');
  assert.ok(rootCode);
  assert.equal(rootCode.kind, 'code_file');
  assert.equal(rootCode.action, 'copy_path');
  assert.equal(rootCode.displayText, 'tokens.ts');
  assert.equal(rootCode.suffix, ':42');
  assert.equal(rootCode.copyPath, 'tokens.ts:42');

  const rootDoc = classifyInlineLink('README.md:10-20', 'README.md:10-20');
  assert.ok(rootDoc);
  assert.equal(rootDoc.kind, 'doc_file');
  assert.equal(rootDoc.displayText, 'README.md');
  assert.equal(rootDoc.suffix, ':10-20');

  const rootJson = classifyInlineLink('package.json:12', 'package.json:12');
  assert.ok(rootJson);
  assert.equal(rootJson.kind, 'code_file');
  assert.equal(rootJson.displayText, 'package.json');
  assert.equal(rootJson.suffix, ':12');

  // Windows drive paths (forward or backslash) should classify cleanly.
  const winFile = classifyInlineLink('C:/repo/src/a.ts:15', 'C:/repo/src/a.ts:15');
  assert.ok(winFile);
  assert.equal(winFile.kind, 'code_file');
  assert.equal(winFile.displayText, 'a.ts');
  assert.equal(winFile.suffix, ':15');
  assert.equal(winFile.copyPath, 'C:/repo/src/a.ts:15');

  const winBackslash = classifyInlineLink('C:\\repo\\src\\b.md', 'b.md');
  assert.ok(winBackslash);
  assert.equal(winBackslash.kind, 'doc_file');
  assert.equal(winBackslash.copyPath, 'C:/repo/src/b.md');

  // Non-file schemes with numeric or arbitrary tails must remain rejected.
  assert.equal(classifyInlineLink('tel:12345', 'call'), null);
  assert.equal(classifyInlineLink('custom.scheme:foo', 'custom'), null);
  assert.equal(classifyInlineLink('ftp://example.com:21/file.ts', 'ftp'), null);
});

test('classifyInlineLink handles malformed percent-encoding in remote PDF and file URLs without throwing', () => {
  const malformedRemotePdf = classifyInlineLink(
    'https://example.com/100%_report.pdf',
    'https://example.com/100%_report.pdf',
  );
  assert.ok(malformedRemotePdf);
  assert.equal(malformedRemotePdf.kind, 'pdf_file');
  assert.equal(malformedRemotePdf.style, 'chip');
  assert.equal(malformedRemotePdf.action, 'external');
  assert.equal(malformedRemotePdf.displayText, '100%_report.pdf');

  const truncatedPercentPdf = classifyInlineLink('https://example.com/%E0%A4%A.pdf', '');
  assert.ok(truncatedPercentPdf);
  assert.equal(truncatedPercentPdf.kind, 'pdf_file');
  assert.equal(truncatedPercentPdf.displayText, '%E0%A4%A.pdf');

  const malformedFileUri = classifyInlineLink('file:///workspace/100%_notes.md', '100%_notes.md');
  assert.ok(malformedFileUri);
  assert.equal(malformedFileUri.kind, 'doc_file');
  assert.equal(malformedFileUri.copyPath, '/workspace/100%_notes.md');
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

  const flowRun = classifyInlineLink('#/flows/flow-release/runs/run-99', '发版巡检 #99');
  assert.ok(flowRun);
  assert.equal(flowRun.kind, 'flow_entity');
  assert.equal(flowRun.action, 'internal_route');
  assert.equal(flowRun.internalRoute, 'flows/flow-release/runs/run-99');

  const settingsModels = classifyInlineLink('#/settings/models', '模型设置');
  assert.ok(settingsModels);
  assert.equal(settingsModels.kind, 'flow_entity');
  assert.equal(settingsModels.action, 'internal_route');
  assert.equal(settingsModels.internalRoute, 'settings/models');

  assert.equal(classifyInlineLink('#/flows/../secrets', 'escape'), null);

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

test('classifyInlineLink accepts redacted OS home placeholder paths while still rejecting arbitrary angle brackets', () => {
  const redactedFileUri = classifyInlineLink(
    'file:///Users/<user>/Library/Mobile%20Documents/Reports/2026-12-28.md#L8',
    '2026-12-28.md',
  );
  assert.equal(redactedFileUri?.action, 'copy_path');
  assert.equal(redactedFileUri?.copyPath, '/Users/<user>/Library/Mobile Documents/Reports/2026-12-28.md:8');

  const redactedAbs = classifyInlineLink('/Users/<user>/Documents/report.md:12', 'report.md');
  assert.equal(redactedAbs?.action, 'copy_path');
  assert.equal(redactedAbs?.copyPath, '/Users/<user>/Documents/report.md:12');

  const redactedWin = classifyInlineLink('C:\\Users\\<user>\\Docs\\plan.md', 'plan.md');
  assert.equal(redactedWin?.action, 'copy_path');
  assert.equal(redactedWin?.copyPath, 'C:/Users/<user>/Docs/plan.md');

  // Arbitrary angle brackets must remain rejected
  assert.equal(classifyInlineLink('/Users/<evil>/Documents/report.md', 'bad'), null);
  assert.equal(classifyInlineLink('/Users/<user>/Documents/<script>.md', 'bad'), null);
});
