import assert from 'node:assert/strict';
import test from 'node:test';
import { markdownTransferTargets, planMarkdownTransfer, resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { inspectMarkdownSelection } from './markdown-selection';

const source = '访谈/记录.md';
const target = '周报/摘要.md';

function transfer(doc: string, from = 0, to = doc.length) {
  const selection = inspectMarkdownSelection(doc, from, to);
  const paths = markdownTransferTargets(source, selection);
  return planMarkdownTransfer(source, target, selection, { readablePaths: new Set(paths) });
}

test('rebases only destinations, preserving titles, UTF-16 positions, escapes, line endings and encoded segments', () => {
  const doc = [
    '🙂 [![图](<./附件/图 (1).png?size=1#图> "图")](记录.md#节)',
    '[来源](./资料/图%20\\(A\\).pdf?x=1&y=2#p.1)',
    '[引用][A]',
    '',
    '[a]: <%E5%9B%BE 1.png> "题注"',
    '',
  ].join('\r\n');
  const result = transfer(doc);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.rewritten, 4);
  assert.equal(
    result.body,
    doc.replaceAll('./', '../访谈/').replace('(记录.md', '(../访谈/记录.md').replace('<%', '<../访谈/%'),
  );
  for (const { from, to, insert } of result.changes) {
    assert.equal(resolveProjectRelativeHref(target, insert), resolveProjectRelativeHref(source, doc.slice(from, to)));
  }
});

test('same-directory copies preserve spelling and cross-directory copies preserve the original resource', () => {
  const selection = inspectMarkdownSelection('![图](./附件/图.png)');
  const context = { readablePaths: new Set(['访谈/附件/图.png', '周报/附件/图.png']) };
  assert.equal(planMarkdownTransfer(source, '访谈/摘要.md', selection, context).body, selection.text);
  assert.equal(planMarkdownTransfer(source, target, selection, context).body, '![图](../访谈/附件/图.png)');
  assert.equal(planMarkdownTransfer(source, '摘要.md', selection, context).body, '![图](./访谈/附件/图.png)');
  assert.equal(
    planMarkdownTransfer(source, '周报/月末/摘要.md', selection, context).body,
    '![图](../../访谈/附件/图.png)',
  );
  const special = planMarkdownTransfer('采访 (前期)#/记录.md', target, selection, {
    readablePaths: new Set(['采访 (前期)#/附件/图.png']),
  });
  assert.equal(special.body, '![图](../采访%20%28前期%29%23/附件/图.png)');
});

test('source context protects YAML, escaped text, inline and block code, math, URLs, wiki paths and root-relative links', () => {
  const doc = [
    '---',
    'title: "[yaml](foo)"',
    '---',
    '[web](https://example.org)',
    '[web](<https://example.org>)',
    '[path](/doc/file.md)',
    '[[doc/file#Heading|label]]',
    '![[doc/image.png]]',
    '\\[text](literal)',
    '`[code](code)`',
    '~~~md',
    '[fenced](fenced)',
    '~~~',
    '',
    '    [indented](indented)',
    '',
    '$$',
    '[math](formula)',
    '$$',
    '',
    '\\([x](formula)\\)',
    '',
  ].join('\n');
  assert.deepEqual(markdownTransferTargets(source, inspectMarkdownSelection(doc)), ['doc/file.md', 'doc/image.png']);
  assert.equal(transfer(doc).body, doc);
  assert.deepEqual(transfer(doc).unresolved, []);
  for (const kind of ['yaml', 'code', 'fenced', 'math']) {
    const start = doc.indexOf('[' + kind + ']');
    assert.equal(transfer(doc, start, doc.indexOf(')', start) + 1).rewritten, 0);
  }
});

test('unavailable and unconfirmed targets never trigger a rewrite or source removal', () => {
  const selection = inspectMarkdownSelection(
    '![x](../../outside) [f](../.git/config) [x](../.tidehand/meta) [[title]] [link](./unknown) [a](#elsewhere)',
  );
  assert.deepEqual(markdownTransferTargets(source, selection), ['访谈/unknown']);
  const plan = planMarkdownTransfer(source, target, selection, { readablePaths: new Set() });
  assert.equal(plan.unresolved.length, 6);
  assert.equal(plan.keepSource, true);
  assert.equal(plan.body, selection.text);
  assert.deepEqual(transfer('# Selected\n[a](#selected)').unresolved, []);
  const legacy = planMarkdownTransfer(undefined, target, inspectMarkdownSelection('![img](./a.png)'), {
    readablePaths: new Set(),
  });
  assert.equal(legacy.body, '![img](./a.png)');
  assert.equal(legacy.keepSource, true);
});

test('a partial link or a reference without its unique definition requires confirmation', () => {
  const doc = 'Start [Example](url) end';
  for (const [from, to] of [
    [0, 10],
    [9, doc.length],
  ]) {
    assert.equal(transfer(doc, from, to).unresolved[0]?.reason, 'partial');
  }
  const references = '[a][ref] [ref] [ref][]\n\n[REF]: ./one.md';
  assert.equal(transfer(references, 0, references.indexOf('\n')).unresolved.length, 3);
  assert.equal(transfer(references, references.indexOf('[REF]')).keepSource, true);
  assert.equal(transfer(references + '\n[ref]: ./two.md').keepSource, true);
  assert.equal(transfer(references).body, references.replace('./one', '../访谈/one'));
});
