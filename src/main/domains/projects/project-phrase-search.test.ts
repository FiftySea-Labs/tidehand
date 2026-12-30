import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ProjectSearchResult } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';

test('Project search locates a phrase before a generic word and resolves the shortest matching window', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-phrase-'));
  const rootPath = join(base, 'docs');
  const dataRoot = join(base, 'data');
  mkdirSync(rootPath);
  mkdirSync(dataRoot);
  const store = openWorkspace(dataRoot);
  const domain = createProjectsDomain(store, { dataRoot });
  try {
    store.put(STORE_TABLES.bots, { id: 'writer', name: 'Writer', archived: false });
    writeFileSync(
      join(rootPath, 'overview.md'),
      [
        '# Report',
        '',
        ...Array.from({ length: 140 }, (_, i) => 'Paragraph ' + (i + 1) + ' brief notes.'),
        'alpha',
        'another unrelated sentence',
        'beta',
        'beta and alpha',
      ].join('\n'),
    );
    const { project } = (await domain.handlers['projects.create']({
      name: 'Writing',
      rootPath,
      leadBotId: 'writer',
    })) as { project: { id: string } };
    const search = async (query: string) =>
      (await domain.handlers['projects.search']({ projectId: project.id, query })) as ProjectSearchResult;
    const result = await search('Paragraph 112');
    assert.equal(result.files[0]?.lineNumber, 114);
    assert.equal(result.hits[0]?.lineNumber, 114);
    assert.equal(result.hits[0]?.matches?.[0]?.lineNumber, 114);
    assert.match(result.hits[0]?.snippet ?? '', /Paragraph 112/);
    assert.equal((await search('alpha beta')).hits[0]?.lineNumber, 146);
    assert.equal((await search('Paragraph')).hits[0]?.lineNumber, 3);
  } finally {
    domain.closeWatchers();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
