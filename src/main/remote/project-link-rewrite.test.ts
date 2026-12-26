import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink, resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import { projectRemoteResult } from './projector';
import { rewriteProjectLinksInMarkdown } from './project-link-rewrite';

test('rewriteProjectLinksInMarkdown rewrites in-project file:// links to safe relative paths before remote path redaction', () => {
  const root = '/private/var/folders/qq/demo/硬件设计工坊';
  const input = [
    '- [参数段落](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/%E6%94%AF%E6%9E%B6%E8%AE%BE%E8%AE%A1/README.md#L18-L24)',
    '- [折扣清单](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/%E6%94%AF%E6%9E%B6%E8%AE%BE%E8%AE%A1/50%2520off.md)',
    '- [含空格文件](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5)',
    '- [v1.0目录](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/releases/v1.0)',
    '- [私有目录](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/Private/tax.md)',
    '- [外部环境](file:///tmp/bot-sandbox/.venv/bin/python)',
  ].join('\n');

  const rewritten = rewriteProjectLinksInMarkdown(input, {
    projectRootPath: root,
    excludedSubdirs: ['Private'],
  });
  const projected = projectRemoteResult('conversations.page', { items: [{ id: 'm1', text: rewritten }] }) as {
    items: Array<{ text: string }>;
  };
  const out = projected.items[0]!.text;

  // In-project links survive remote projection cleanly with zero host root leakage!
  assert.ok(!out.includes('/var/folders'), 'host path must not leak');
  assert.ok(out.includes('](方案/支架设计/README.md#L18-L24)'), `got: ${out}`);
  assert.ok(out.includes('](方案/支架设计/50%20off.md)'), `got: ${out}`);
  assert.ok(out.includes('](file:///__tidehand_project__/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5)'), `got: ${out}`);
  assert.ok(out.includes('](releases/v1.0)'), `got: ${out}`);

  // Excluded subdir & external paths remain redacted to `<host>/...`
  assert.ok(out.includes('<host>/tax.md'), `excludedSubdir must stay redacted: ${out}`);
  assert.ok(out.includes('<host>/python'), `external path must stay redacted: ${out}`);

  // Verify spaced `file:///./...` round-trips cleanly through classifyInlineLink -> resolveProjectFileLinkCandidate
  const spacedClassified = classifyInlineLink(
    'file:///__tidehand_project__/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5',
    '含空格文件',
  );
  assert.equal(spacedClassified?.action, 'copy_path');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: spacedClassified!.copyPath! }), {
    relPath: '方案/my spec v2.md',
    isExplicitDir: false,
    lineNumber: 5,
  });
});
