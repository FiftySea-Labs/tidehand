import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ProjectFileIndexRecord, ProjectSearchResult } from '../../../shared/projects';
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

test('Search returns source lines once and intersects path filters with selected directories before limiting', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-scoped-search-'));
  const rootPath = join(base, 'docs');
  const dataRoot = join(base, 'data');
  mkdirSync(dataRoot);
  const store = openWorkspace(dataRoot);
  const domain = createProjectsDomain(store, { dataRoot });
  try {
    store.put(STORE_TABLES.bots, { id: 'writer', name: 'Writer', archived: false });
    for (const dir of ['Area/Keep', 'Area/Skip', 'Area/Keep2', 'Other', 'Area Two']) {
      mkdirSync(join(rootPath, dir), { recursive: true });
      const header = ['---', 'status: draft', '---', '# Example', '', 'needle beta'];
      const text = dir === 'Other' ? '\uFEFF' + header.join('\r\n') : header.join('\n');
      writeFileSync(join(rootPath, dir, dir === 'Area/Keep' ? 'draft.md' : 'needle beta.md'), text);
    }
    const { project } = (await domain.handlers['projects.create']({
      name: 'Writing',
      rootPath,
      leadBotId: 'writer',
    })) as { project: { id: string } };
    const search = async (query: string, dirPrefix?: string, limit = 10) =>
      (await domain.handlers['projects.search']({
        projectId: project.id,
        query,
        dirPrefix,
        limit,
      })) as ProjectSearchResult;
    for (const query of ['needle beta', 'needle']) {
      const result = await search(query);
      assert.equal(result.files.length, 5);
      for (const hit of [...result.hits, ...result.files]) {
        assert.equal(hit.lineNumber, 6, hit.relPath);
        assert.deepEqual(
          hit.matches?.map((m) => m.lineNumber),
          [6],
        );
      }
    }
    const record = store
      .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
      .find((row) => row.relPath === 'Area/Keep/draft.md')!;
    assert.equal(record.bodyStartLine, 4);
    // Simulate a cached pre-upgrade record while the FTS chunk still has a physical source line.
    store.put(STORE_TABLES.project_file_index, { ...record, bodyStartLine: undefined, indexSchemaRev: 2 });
    const nested = await search('in:Area/Keep needle beta', 'Area', 1);
    assert.equal(nested.hits[0]?.lineNumber, 6);
    assert.deepEqual(
      nested.files.map((file) => file.relPath),
      ['Area/Keep/draft.md'],
    );
    assert.equal(nested.parsedFilters.dirPrefix, 'Area/Keep');
    for (const prefix of ['in', 'dir', 'path']) {
      assert.equal((await search(prefix + ':Area/Keep needle', 'Other')).hits.length, 0);
      assert.equal((await search(prefix + ':Area/Keep needle', 'Area/Keep2')).hits.length, 0);
      assert.equal((await search(prefix + ':"Area Two" needle', 'Area')).hits.length, 0);
      assert.equal((await search(prefix + ':Area needle', 'Area/Keep')).files.length, 1);
      assert.equal((await search(prefix + ':Area/Skip dir:Area/Keep needle', 'Area')).files.length, 0);
    }
  } finally {
    domain.closeWatchers();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
