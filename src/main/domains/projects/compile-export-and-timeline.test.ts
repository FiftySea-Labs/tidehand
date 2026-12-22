import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import type { ProjectFileIndexRecord, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { parseDocxDocument } from '../office-docs-ooxml-reader';
import { compileProjectDocuments } from './compile-export';
import { buildProjectMarkdownExportHtml, replaceWikiLinksOutsideCodeFences } from './export';
import { listProjectDir } from './files';
import { indexRecordId, prepareIndexPayload, syncProjectIndex } from './indexer-core';
import { readProjectManifest, writeProjectManifest } from './manifest';
import { scaffoldScenarioPack } from './scenario-packs/executor';
import { BUILTIN_SCENARIO_PACKS } from './scenario-packs/builtins';
import {
  enrichDirEntriesWithWordCount,
  getProjectWordCountSummary,
  listProjectTimeline,
} from './word-count-and-timeline';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTempProject(): {
  dir: string;
  rootPath: string;
  store: ReturnType<typeof openWorkspace>;
  project: ProjectRecord;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1-2-'));
  const rawRoot = join(dir, 'vault');
  mkdirSync(rawRoot, { recursive: true });
  const rootPath = realpathSync(rawRoot);
  const store = openWorkspace(join(dir, 'db'));
  const project: ProjectRecord = {
    id: 'prj-p1-2',
    version: 1,
    name: 'Long-Form Novel',
    rootPath,
    extraReadPaths: [],
    leadBotId: 'bot-1',
    memberBotIds: ['bot-1'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  };
  store.put(STORE_TABLES.projects, project);
  return {
    dir,
    rootPath,
    store,
    project,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('wordCount indexing, legacy backfill, listDir O(1) enrichment, and excludedSubdirs summary', () => {
  const env = makeTempProject();
  try {
    mkdirSync(join(env.rootPath, '04-Chapters', 'vol1'), { recursive: true });
    mkdirSync(join(env.rootPath, '04-Chapters', 'private-drafts'), { recursive: true });

    const ch1Path = join(env.rootPath, '04-Chapters', 'vol1', 'ch1.md');
    const ch2Path = join(env.rootPath, '04-Chapters', 'ch2.md');
    const privPath = join(env.rootPath, '04-Chapters', 'private-drafts', 'secret.md');
    const notesPath = join(env.rootPath, '04-Chapters', 'ch2.notes.md');

    writeFileSync(ch1Path, '---\ntitle: Chapter One\nword_target: 100\n---\n\nHello world 你好世界\n', 'utf8');
    writeFileSync(ch2Path, '---\ntitle: Chapter Two\nword_target: 200\n---\n\nSecond chapter prose here.\n', 'utf8');
    writeFileSync(
      privPath,
      '---\ntitle: Secret\nword_target: 500\n---\n\nConfidential words should be excluded.\n',
      'utf8',
    );
    writeFileSync(notesPath, 'Companion notes should not inflate manuscript counts.\n', 'utf8');

    // Simulate a legacy indexed row whose mtimeMs & size match disk, but wordCount is undefined.
    const ch1Stat = statSync(ch1Path);
    const legacyRow: ProjectFileIndexRecord = {
      id: indexRecordId(env.project.id, '04-Chapters/vol1/ch1.md'),
      projectId: env.project.id,
      relPath: '04-Chapters/vol1/ch1.md',
      name: 'ch1.md',
      mtimeMs: ch1Stat.mtimeMs,
      size: ch1Stat.size,
      ext: '.md',
      title: 'Chapter One',
      updatedAt: 500,
    };
    env.store.put(STORE_TABLES.project_file_index, legacyRow);

    const backfillOutcome = prepareIndexPayload(env.project, env.rootPath, '04-Chapters/vol1/ch1.md', legacyRow, {
      nowMs: 2000,
    });
    assert.equal(backfillOutcome.action, 'upsert', 'Legacy indexed markdown without wordCount must backfill');
    assert.equal(backfillOutcome.record?.wordCount, 6); // Hello(1) world(1) 你(1)好(1)世(1)界(1)

    syncProjectIndex(env.store, env.project, { force: false, nowMs: 3000 });

    // Owner sees full summary (excluding .notes.md companion).
    const fullSummary = getProjectWordCountSummary(env.store, env.project, { relDir: '04-Chapters' });
    assert.equal(fullSummary.fileCount, 3);
    assert.equal(fullSummary.totalWords, 6 + 4 + 5);
    assert.equal(fullSummary.targetWords, 800);
    assert.equal(fullSummary.bySubdir.length, 2);

    // Collaborator with excludedSubdirs cannot see private-drafts words or targetWords.
    const scopedSummary = getProjectWordCountSummary(env.store, env.project, {
      relDir: '04-Chapters',
      excludedSubdirs: ['04-Chapters/private-drafts'],
    });
    assert.equal(scopedSummary.fileCount, 2);
    assert.equal(scopedSummary.totalWords, 10);
    assert.equal(scopedSummary.targetWords, 300);
    assert.deepEqual(
      scopedSummary.bySubdir.map((s) => s.relDir),
      ['04-Chapters/vol1'],
    );

    // listProjectDir enrichment populates per-file and directory aggregate wordCount cleanly.
    const dirRes = listProjectDir(env.project, {
      relDir: '04-Chapters',
      excludedSubdirs: ['04-Chapters/private-drafts'],
    });
    enrichDirEntriesWithWordCount(env.store, env.project, dirRes, ['04-Chapters/private-drafts']);
    const vol1Entry = dirRes.entries.find((e) => e.relPath === '04-Chapters/vol1');
    const ch2Entry = dirRes.entries.find((e) => e.relPath === '04-Chapters/ch2.md');
    assert.equal(vol1Entry?.wordCount, 6);
    assert.equal(ch2Entry?.wordCount, 4);
  } finally {
    env.cleanup();
  }
});

test('replaceWikiLinksOutsideCodeFences preserves fenced code blocks and inline code', () => {
  const input = [
    'See [[Character Sheet|Alice]] and `[[InlineCode]]` here.',
    '```md',
    '[[InsideFence|KeepRaw]]',
    '```',
    '~~~',
    '[[InsideTildeFence]]',
    '~~~',
    'After fence [[Next Chapter]].',
  ].join('\n');

  const out = replaceWikiLinksOutsideCodeFences(input, 'bold');
  assert.ok(out.includes('See **Alice** and `[[InlineCode]]` here.'));
  assert.ok(out.includes('[[InsideFence|KeepRaw]]'));
  assert.ok(out.includes('[[InsideTildeFence]]'));
  assert.ok(out.includes('After fence **Next Chapter**.'));
});

test('compileProjectDocuments sorts naturally, rebases per-chapter relative images, enforces excludedSubdirs, and outputs valid OOXML DOCX', async () => {
  const env = makeTempProject();
  try {
    mkdirSync(join(env.rootPath, '04-Chapters', 'vol1', 'assets'), { recursive: true });
    mkdirSync(join(env.rootPath, '04-Chapters', 'vol2'), { recursive: true });
    mkdirSync(join(env.rootPath, '04-Chapters', 'secret'), { recursive: true });
    mkdirSync(join(env.rootPath, '01-Papers'), { recursive: true });

    writeProjectManifest(env.rootPath, {
      name: 'Novel',
      immutableDirs: ['01-Papers'],
    });

    writeFileSync(join(env.rootPath, '04-Chapters', 'vol1', 'assets', 'map.png'), TINY_PNG);
    writeFileSync(join(env.rootPath, '04-Chapters', 'vol2', 'diagram.png'), TINY_PNG);
    writeFileSync(join(env.rootPath, '04-Chapters', 'secret', 'hidden.png'), TINY_PNG);

    // Intentionally name files so numeric/frontmatter sorting is tested.
    writeFileSync(
      join(env.rootPath, '04-Chapters', 'vol2', 'ch10.md'),
      [
        '---',
        'title: Tenth Chapter',
        'volume: 2',
        'chapter: 1',
        '---',
        '',
        '## Arrival',
        '',
        'See ![Diagram](./diagram.png) and [[World Bible|Canon]].',
        '',
        '```ts',
        'const raw = "[[KeepWikiInCode]]";',
        '```',
        '',
        '| Hero | HP |',
        '| :--- | ---: |',
        '| Lin | 100 |',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(env.rootPath, '04-Chapters', 'vol1', 'ch2.md'),
      [
        '---',
        'title: First Arc',
        'volume: 1',
        'chapter: 2',
        '---',
        '',
        'Look at ![Map](./assets/map.png) and ![Blocked](../secret/hidden.png).',
        '',
        '- **Bold item** with *italic* and `code`',
        '- Second bullet',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(env.rootPath, '04-Chapters', 'secret', 'ch99.md'),
      '---\ntitle: Hidden\nvolume: 1\nchapter: 1\n---\nSecret text\n',
      'utf8',
    );

    // 1. HTML compile: per-chapter images embedded as data URLs; excluded image blocked; code wiki-link preserved.
    const htmlCompiled = await compileProjectDocuments({
      project: env.project,
      relDir: '04-Chapters',
      format: 'html',
      title: 'My Novel',
      includeToc: true,
      pageBreakBetweenChapters: true,
      excludedSubdirs: ['04-Chapters/secret'],
    });
    assert.equal(htmlCompiled.result.chapterCount, 2);
    const html = htmlCompiled.result.textContent ?? '';
    assert.ok(html.includes('First Arc'));
    assert.ok(html.includes('Tenth Chapter'));
    // Volume 1 must appear before Volume 2.
    assert.ok(html.indexOf('id="chapter-1"') < html.indexOf('id="chapter-2"'));
    assert.ok(html.indexOf('First Arc') < html.indexOf('Tenth Chapter'));
    // Both legitimate chapter images from different nested folders resolved into data:image/png;base64,...
    const embeddedMatches = html.match(/data:image\/png;base64,/g) ?? [];
    assert.equal(embeddedMatches.length, 2, 'Each chapter must resolve its own relative image while blocking secret/');
    assert.ok(!html.includes('Secret text'));
    assert.ok(html.includes('[[KeepWikiInCode]]'), 'Fenced code wiki-link must not be rewritten');
    assert.ok(html.includes('compile-page-break'));

    // Also verify single-file buildProjectMarkdownExportHtml skips code fences.
    const singleHtml = buildProjectMarkdownExportHtml({
      project: env.project,
      relPath: '04-Chapters/vol2/ch10.md',
      content: 'Prose [[Link]]\n```txt\n[[CodeLink]]\n```\n',
    });
    assert.ok(singleHtml.html.includes('<strong>Link</strong>'));
    assert.ok(singleHtml.html.includes('[[CodeLink]]'));

    // 2. Markdown compile: rebases relative image paths relative to output directory.
    const mdCompiled = await compileProjectDocuments({
      project: env.project,
      relDir: '04-Chapters',
      format: 'md',
      title: 'My Novel',
      includeToc: true,
      pageBreakBetweenChapters: true,
      excludedSubdirs: ['04-Chapters/secret'],
    });
    const mdText = mdCompiled.result.textContent ?? '';
    assert.ok(mdText.includes('![Map](04-Chapters/vol1/assets/map.png)'));
    assert.ok(mdText.includes('![Diagram](04-Chapters/vol2/diagram.png)'));
    assert.ok(!mdText.includes('secret/hidden.png'));

    // 3. OOXML DOCX compile: valid ZIP with styles, headings, list, GFM table, TOC, and page break.
    const docxCompiled = await compileProjectDocuments({
      project: env.project,
      relDir: '04-Chapters',
      format: 'docx',
      title: 'My Novel',
      includeToc: true,
      pageBreakBetweenChapters: true,
      excludedSubdirs: ['04-Chapters/secret'],
    });
    const unzipped = unzipSync(new Uint8Array(docxCompiled.bytes));
    assert.ok(unzipped['[Content_Types].xml']);
    assert.ok(unzipped['word/document.xml']);
    assert.ok(unzipped['word/styles.xml']);
    const docXml = strFromU8(unzipped['word/document.xml']!);
    assert.ok(docXml.includes('<w:br w:type="page"/>'), 'Must include explicit chapter page break');
    assert.ok(docXml.includes('<w:tbl>'), 'Must render GFM table');
    assert.ok(docXml.includes('<w:b/>'), 'Must render bold inline run');
    assert.ok(docXml.includes('<w:i/>'), 'Must render italic inline run');
    assert.ok(docXml.includes('[[KeepWikiInCode]]'));

    // Round-trip via TideHand's own OOXML DOCX reader!
    const parsedDocx = parseDocxDocument(new Uint8Array(docxCompiled.bytes));
    const joinedText = parsedDocx.blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
    assert.ok(joinedText.includes('My Novel'));
    assert.ok(joinedText.includes('First Arc'));
    assert.ok(joinedText.includes('Tenth Chapter'));

    // 4. Writing outputRelPath into immutableDirs is blocked for non-owner collaborators.
    await assert.rejects(
      () =>
        compileProjectDocuments({
          project: env.project,
          relDir: '04-Chapters',
          format: 'md',
          outputRelPath: '01-Papers/out.md',
          isOwner: false,
        }),
      /IMMUTABLE_SOURCE_DIR/,
    );
  } finally {
    env.cleanup();
  }
});

test('listProjectTimeline handles nested 01-Daily folders, narrative 04-Chapters sorting, and manifest defaultView/dateField', () => {
  const env = makeTempProject();
  try {
    // Verify scenario pack focusMode writes defaultView & dateField cleanly through sanitizePropertySchemas.
    const personalPack = BUILTIN_SCENARIO_PACKS.find((p) => p.id === 'personal-ops-v1')!;
    scaffoldScenarioPack({
      rootPath: env.rootPath,
      pack: personalPack,
      focusMode: 'journal',
      projectName: 'Daily Journal',
    });
    const manifest = readProjectManifest(env.rootPath).data;
    assert.equal(manifest?.propertySchemas?.['01-Daily']?.defaultView, 'calendar');
    assert.equal(manifest?.propertySchemas?.['01-Daily']?.dateField, 'date');

    // Create deeply nested YYYY/YYYY-MM/YYYY-MM-DD.md entries + an excluded private subfolder.
    mkdirSync(join(env.rootPath, '01-Daily', '2026', '2026-12'), { recursive: true });
    mkdirSync(join(env.rootPath, '01-Daily', '2026', '2026-11'), { recursive: true });
    mkdirSync(join(env.rootPath, '01-Daily', 'private'), { recursive: true });

    writeFileSync(
      join(env.rootPath, '01-Daily', '2026', '2026-12', '2026-12-22.md'),
      '---\ndate: 2026-12-22\nmood: calm\n---\n\n# Dec 22\n\nQuiet winter morning.\n',
      'utf8',
    );
    writeFileSync(
      join(env.rootPath, '01-Daily', '2026', '2026-11', '2026-11-30.md'),
      '# Nov 30\n\nNo frontmatter, date comes from filename.\n',
      'utf8',
    );
    writeFileSync(
      join(env.rootPath, '01-Daily', 'private', '2026-12-21.md'),
      '---\ndate: 2026-12-21\n---\n\nHidden diary.\n',
      'utf8',
    );

    const dailyTimeline = listProjectTimeline(env.store, env.project, {
      relDir: '01-Daily',
      excludedSubdirs: ['01-Daily/private'],
    });
    assert.equal(dailyTimeline.axisKind, 'iso_date');
    assert.equal(dailyTimeline.inferredDateField, 'date');
    assert.deepEqual(
      dailyTimeline.items.map((i) => i.resolvedDate),
      ['2026-11-30', '2026-12-22'],
    );

    // Date range filter works cleanly.
    const decOnly = listProjectTimeline(env.store, env.project, {
      relDir: '01-Daily',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-31',
      excludedSubdirs: ['01-Daily/private'],
    });
    assert.deepEqual(
      decOnly.items.map((i) => i.resolvedDate),
      ['2026-12-22'],
    );

    // Narrative timeline for 04-Chapters with timeline_day + (volume, chapter) sorting.
    mkdirSync(join(env.rootPath, '04-Chapters'), { recursive: true });
    writeFileSync(
      join(env.rootPath, '04-Chapters', 'Ch10.md'),
      '---\ntitle: Storm\nvolume: 1\nchapter: 10\ntimeline_day: Day 12\npov: Lin\n---\nStorm text.\n',
      'utf8',
    );
    writeFileSync(
      join(env.rootPath, '04-Chapters', 'Ch2.md'),
      '---\ntitle: Dawn\nvolume: 1\nchapter: 2\ntimeline_day: Day 2\npov: Mei\n---\nDawn text.\n',
      'utf8',
    );
    writeProjectManifest(env.rootPath, {
      ...manifest,
      propertySchemas: {
        ...manifest?.propertySchemas,
        '04-Chapters': {
          defaultView: 'calendar',
          dateField: 'timeline_day',
          fields: [
            { key: 'volume', type: 'number' },
            { key: 'chapter', type: 'number' },
            { key: 'timeline_day', type: 'text' },
          ],
        },
      },
    });
    syncProjectIndex(env.store, env.project, { force: true, nowMs: Date.now() + 20_000 });

    const novelTimeline = listProjectTimeline(env.store, env.project, { relDir: '04-Chapters' });
    assert.equal(novelTimeline.axisKind, 'narrative');
    assert.equal(novelTimeline.inferredDateField, 'timeline_day');
    assert.deepEqual(
      novelTimeline.items.map((i) => i.title),
      ['Dawn', 'Storm'],
    );
  } finally {
    env.cleanup();
  }
});
