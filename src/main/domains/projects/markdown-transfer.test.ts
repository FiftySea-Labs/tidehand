import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planMarkdownTransfer, resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { inspectMarkdownSelection } from '../../../shared/markdown-selection';
import type { ProjectRecord } from '../../../shared/projects';
import { appendProjectFile } from './file-append';
import { createProjectEntry } from './files';

test('extraction and journal append both keep the source attachment despite identically named files', (t) => {
  const rootPath = mkdtempSync(join(tmpdir(), 'project-transfer-'));
  t.after(() => rmSync(rootPath, { recursive: true, force: true }));
  const project: ProjectRecord = {
    rootPath,
    id: 'transfer',
    name: 'Research',
    version: 1,
    leadBotId: 'bot',
    memberBotIds: [],
    groupChatIds: [],
    flowIds: [],
    extraReadPaths: [],
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    lastActivityAt: 0,
  };
  mkdirSync(join(rootPath, '.tidehand'));
  writeFileSync(
    join(rootPath, '.tidehand', 'project.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: project.name,
      dailyNote: { enabled: true, pathTemplate: '日记/{{date}}.md' },
    }),
  );
  for (const dir of ['访谈', '周报', '日记']) {
    mkdirSync(join(rootPath, dir, '附件'), { recursive: true });
    writeFileSync(join(rootPath, dir, '附件', '图.png'), dir);
  }
  const source = '访谈/记录.md';
  const content = '![图](./附件/图.png)';
  writeFileSync(join(rootPath, source), content);
  const copy = (target: string) =>
    planMarkdownTransfer(source, target, inspectMarkdownSelection(content), {
      readablePaths: new Set(['访谈/附件/图.png']),
    }).body;
  const extracted = createProjectEntry(project, {
    parentRelDir: '周报',
    kind: 'md',
    name: '摘要.md',
    initialContent: copy('周报/摘要.md'),
  });
  const dailyPath = '日记/2026-12-30.md';
  const appended = appendProjectFile(project, {
    relPath: dailyPath,
    journalDate: '2026-12-30',
    content: '> ' + copy(dailyPath),
    sectionHeading: '## Highlights',
    createIfMissing: true,
  });
  for (const { relPath } of [extracted, appended]) {
    const document = readFileSync(join(rootPath, relPath), 'utf8');
    const href = inspectMarkdownSelection(document).links[0]!.href;
    const image = resolveProjectRelativeHref(relPath, href);
    assert.ok(image);
    assert.equal(readFileSync(join(rootPath, image), 'utf8'), '访谈');
  }
  assert.throws(
    () =>
      createProjectEntry(project, {
        parentRelDir: '周报',
        kind: 'md',
        name: '摘要.md',
        initialContent: 'new body',
      }),
    /FILE_ALREADY_EXISTS/,
  );
  assert.equal(readFileSync(join(rootPath, extracted.relPath), 'utf8'), copy(extracted.relPath));
  assert.equal(readFileSync(join(rootPath, source), 'utf8'), content);
});
