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

test('Scoped quick open ranks paths by recency, body results page at physical lines, and cursors expire', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-worksets-'));
  const rootPath = join(base, 'project');
  const dataRoot = join(base, 'data');
  const store = openWorkspace(dataRoot);
  const domain = createProjectsDomain(store, { dataRoot });
  try {
    store.put(STORE_TABLES.bots, { id: 'author', name: 'Author', archived: false });
    for (const path of ['Area/Keep', 'Area/Keep2', 'Other', 'Other2']) {
      mkdirSync(join(rootPath, path), { recursive: true });
      writeFileSync(
        join(rootPath, path, '周报.md'),
        '\uFEFF---\r\nx: value\r\n---\r\n# Title\r\n\r\nneedle beta\r\n' +
          'p'.repeat(40000) +
          '\r\nneedle beta\r\nneedle beta',
      );
    }
    writeFileSync(join(rootPath, 'Area/Keep', 'needle beta.md'), 'empty');
    const { project } = (await domain.handlers['projects.create']({
      name: 'Writing',
      rootPath,
      leadBotId: 'author',
    })) as { project: { id: string } };
    const search = async (query: string, options: Record<string, unknown> = {}) =>
      (await domain.handlers['projects.search']({
        projectId: project.id,
        query,
        mode: 'body',
        dirPrefixes: ['Area', 'Other', 'Area/Keep'],
        ...options,
      })) as ProjectSearchResult;
    const scoped = await search('in:Area/Keep needle beta', { limit: 2 });
    assert.deepEqual(
      scoped.hits.map((h) => h.lineNumber),
      [6, 8],
    );
    assert.ok(scoped.hits.every((h) => h.relPath === 'Area/Keep/周报.md'));
    assert.ok(scoped.nextCursor);
    const second = await search('in:Area/Keep needle beta', { limit: 2, cursor: scoped.nextCursor });
    assert.deepEqual(
      second.files.map((h) => h.lineNumber),
      [9],
    );
    assert.equal(second.nextCursor, undefined);
    assert.equal((await search('needle beta', { cursor: scoped.nextCursor })).indexState, 'stale');
    assert.equal((await search('in:Other2 needle beta')).hits.length, 0);
    assert.equal((await search('needle beta', { dirPrefixes: [] })).hits.length, 0);
    const quick = await search('zhoubao:82', { mode: 'quick', recentPaths: ['Other/周报.md'] });
    assert.equal(quick.files.length, 3);
    assert.equal(quick.files[0]?.relPath, 'Other/周报.md');
    assert.equal(quick.files[0]?.lineNumber, 82);
    assert.equal(quick.files[0]?.snippet, '');
    assert.equal((await search('needle beta', { mode: 'quick' })).hits.length, 1);
    assert.equal((await search('in:Area/Keep empty')).files[0]?.lineNumber, 1);
  } finally {
    domain.closeWatchers();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
