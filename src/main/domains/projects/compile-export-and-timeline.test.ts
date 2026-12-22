import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import type { ProjectFileIndexRecord, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { projectRemoteResult } from '../../remote/projector';
import { openWorkspace } from '../../storage/sqlite';
import { buildDocxBytes, buildMarkdownDocxBytes } from '../office-docs-docx-writer';
import { parseDocxDocument } from '../office-docs-ooxml-reader';
import { compileProjectDocuments, rebaseChapterMarkdownImages } from './compile-export';
import { buildProjectMarkdownExportHtml, replaceWikiLinksOutsideCodeFences } from './export';
import { createProjectEntry, listProjectDir } from './files';
import { indexRecordId, prepareIndexPayload, syncProjectIndex } from './indexer-core';
import { readProjectManifest, writeProjectManifest } from './manifest';
import { scaffoldScenarioPack } from './scenario-packs/executor';
import { BUILTIN_SCENARIO_PACKS } from './scenario-packs/builtins';
import {
  enrichDirEntriesWithWordCount,
  getProjectWordCountSummary,
  isValidIsoDate,
  listProjectTimeline,
} from './word-count-and-timeline';
import { createProjectWritingAndCalendarHandlers } from './writing-calendar-handlers';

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
      ['2026-12-22', '2026-11-30'],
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

test('CR P0-1: projector preserves contentBase64 verbatim and gateway stages >420 KiB compile outputs via transferManager', async () => {
  // 1. Projector preserves valid base64 verbatim (even containing secret-like prefixes) while sanitizing string metadata and stripping textContent.
  const secretLikeB64 = Buffer.from(
    'binary-payload-with-ghp_1234567890abcdef1234567890abcdef12345678',
    'utf8',
  ).toString('base64');
  const projected = projectRemoteResult('projects.files.compileExport', {
    format: 'docx',
    fileName: '/Users/alice/secret/manuscript.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: 128,
    totalBytes: 128,
    chapterCount: 2,
    contentBase64: secretLikeB64,
    textContent: 'should-not-duplicate-over-remote',
  }) as Record<string, unknown>;
  assert.equal(projected.contentBase64, secretLikeB64);
  assert.equal(projected.textContent, undefined);
  assert.ok(!String(projected.fileName).includes('alice'), 'Metadata string fields must still be sanitized');

  // 2. Gateway returns inline base64 for <= 420 KiB (without textContent) and stages chunked download for > 420 KiB.
  const env = makeTempProject();
  try {
    mkdirSync(join(env.rootPath, 'small'), { recursive: true });
    mkdirSync(join(env.rootPath, 'large'), { recursive: true });
    writeFileSync(join(env.rootPath, 'small', 'ch1.md'), '# Small\n\nShort chapter.\n', 'utf8');
    const largeBody = `# Large\n\n${'A'.repeat(460 * 1024)}\n`;
    writeFileSync(join(env.rootPath, 'large', 'ch1.md'), largeBody, 'utf8');

    const handlers = createProjectWritingAndCalendarHandlers({
      store: env.store,
      getProject: (id) => {
        assert.equal(id, env.project.id);
        return env.project;
      },
      resolveCallerAccess: () => ({
        isRemote: true,
        principalId: 'owner',
        isOwner: true,
        canWrite: true,
        excludedSubdirs: [],
      }),
      indexer: { indexFileNow: async () => {} } as never,
      markInternalWrite: () => {},
      nowFn: () => 10_000,
      notify: () => {},
    });

    const gateway = createRemoteGateway({
      store: env.store,
      hostVersion: '1.0.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input) => {
        const fn = handlers[action];
        if (!fn) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        try {
          const val = await fn(input ?? {});
          return { ok: true, value: val };
        } catch (err) {
          return { ok: false, error: { code: (err as { code?: string }).code ?? 'ERROR' } };
        }
      },
    });

    const ownerDevice: RemoteDeviceContext = {
      deviceId: 'dev-owner',
      deviceName: 'iPhone',
      platform: 'ios',
      principalId: 'owner',
      capabilities: new Set(['projects-v1', 'projects-v6', 'attachment-download-v1']),
    };

    const inlineRes = await gateway.dispatchInvoke(ownerDevice, 'projects.files.compileExport', {
      projectId: env.project.id,
      relDir: 'small',
      format: 'md',
    });
    assert.equal(inlineRes.ok, true);
    const inlineVal = inlineRes.value as Record<string, unknown>;
    assert.equal(typeof inlineVal.contentBase64, 'string');
    assert.equal(inlineVal.textContent, undefined);
    assert.equal(inlineVal.transferId, undefined);
    assert.ok(Buffer.from(String(inlineVal.contentBase64), 'base64').toString('utf8').includes('Short chapter.'));

    const chunkedRes = await gateway.dispatchInvoke(ownerDevice, 'projects.files.compileExport', {
      projectId: env.project.id,
      relDir: 'large',
      format: 'md',
    });
    assert.equal(chunkedRes.ok, true);
    const chunkedVal = chunkedRes.value as {
      transferId: string;
      totalBytes: number;
      chunkSize: number;
      totalChunks: number;
      sha256: string;
      contentBase64?: string;
    };
    assert.ok(chunkedVal.transferId, 'Outputs > 420 KiB must be staged via transferManager');
    assert.equal(chunkedVal.contentBase64, undefined);
    assert.ok(chunkedVal.totalBytes > 420 * 1024);

    const parts: Buffer[] = [];
    for (let i = 0; i < chunkedVal.totalChunks; i += 1) {
      const partRes = await gateway.dispatchInvoke(ownerDevice, 'remote.transferPullChunk', {
        transferId: chunkedVal.transferId,
        index: i,
      });
      assert.equal(partRes.ok, true);
      const part = partRes.value as { dataB64: string };
      parts.push(Buffer.from(part.dataB64, 'base64'));
    }
    const reassembled = Buffer.concat(parts);
    assert.equal(reassembled.byteLength, chunkedVal.totalBytes);
    assert.equal(createHash('sha256').update(reassembled).digest('hex'), chunkedVal.sha256);
    assert.ok(reassembled.toString('utf8').includes('A'.repeat(1024)));
  } finally {
    env.cleanup();
  }
});

test('CR P1-3 & P1-4: CommonMark backtick fences/escaped/exact-length inline code and angle-bracket image rebasing', () => {
  // 1. Backtick line with backticks in remainder does NOT open a fence; escaped backticks & unmatched backticks don't abort line.
  const tricky = [
    '```inline``` followed by [[AfterInlineFence]]',
    'Escaped \\`not code\\` and [[AfterEscaped]]',
    'Double ``code with ` single tick [[KeepInDouble]]`` then [[AfterDouble]]',
    'Unmatched ` tick does not swallow [[AfterUnmatched]]',
  ].join('\n');

  const wikiOut = replaceWikiLinksOutsideCodeFences(tricky, 'bold');
  assert.ok(wikiOut.includes('followed by **AfterInlineFence**'));
  assert.ok(wikiOut.includes('and **AfterEscaped**'));
  assert.ok(wikiOut.includes('[[KeepInDouble]]'));
  assert.ok(wikiOut.includes('then **AfterDouble**'));
  assert.ok(wikiOut.includes('swallow **AfterUnmatched**'));

  // 2. rebaseChapterMarkdownImages skips inline code spans, parses <angle> + 'single'/"double" titles, wraps spaces/parens in <...>.
  const env = makeTempProject();
  try {
    mkdirSync(join(env.rootPath, 'chapters', 'vol 1', 'img (2)'), { recursive: true });
    writeFileSync(join(env.rootPath, 'chapters', 'vol 1', 'img (2)', 'cover art.png'), TINY_PNG);

    const md = [
      'Inline code `![NotImg](./img (2)/cover art.png)` stays raw.',
      'Angle: ![Cover](<./img (2)/cover art.png> "Book Cover")',
      "Single title: ![Alt](<./img (2)/cover art.png> 'Hero')",
    ].join('\n');

    const rebased = rebaseChapterMarkdownImages({
      project: env.project,
      chapterRelPath: 'chapters/vol 1/ch1.md',
      markdown: md,
      targetBaseDir: '',
    });
    assert.ok(rebased.includes('`![NotImg](./img (2)/cover art.png)`'));
    assert.ok(rebased.includes('![Cover](<chapters/vol 1/img (2)/cover art.png> "Book Cover")'));
    assert.ok(rebased.includes("![Alt](<chapters/vol 1/img (2)/cover art.png> 'Hero')"));
  } finally {
    env.cleanup();
  }
});

test('CR P1-5: OOXML DOCX writer strips XML 1.0 illegal chars, preserves blockquote bold/italic, emits tblGrid and pads jagged tables', () => {
  const md = [
    '> Quote with **bold** and *italic* and `code`',
    '',
    'Control chars: before\x00\x07\x0B\x1Fafter\r\nnext',
  ].join('\n');

  const mdBytes = buildMarkdownDocxBytes({
    title: 'Clean\x00Title',
    chapters: [{ title: 'Ch1', markdown: md }],
  });
  const mdXml = strFromU8(unzipSync(mdBytes)['word/document.xml']!);
  assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(mdXml), 'XML 1.0 illegal control characters must be stripped');
  assert.ok(mdXml.includes('beforeafter'));
  assert.ok(mdXml.includes('<w:pBdr><w:left'), 'Blockquote must preserve left border');
  assert.ok(mdXml.includes('<w:b/>'), 'Blockquote must preserve bold formatting');
  assert.ok(mdXml.includes('<w:i/>'), 'Blockquote must preserve italic formatting');

  // Jagged table & empty table handling in buildDocxBytes.
  const jaggedBytes = buildDocxBytes({
    title: 'Tables',
    sections: [
      {
        table: [['Col1', 'Col2', 'Col3'], ['OnlyOne']],
      },
      { table: [[]] },
    ],
  });
  const jaggedXml = strFromU8(unzipSync(jaggedBytes)['word/document.xml']!);
  assert.ok(
    jaggedXml.includes('<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>'),
  );
  assert.ok(
    jaggedXml.includes('<w:tc><w:p/></w:tc><w:tc><w:p/></w:tc>'),
    'Jagged rows must be padded with <w:tc><w:p/></w:tc>',
  );
});

test('CR P1-7 & P2: isValidIsoDate, excluded-subdir timeline rejection, onExists open_or_append without templateId, and compile output guards', async () => {
  assert.equal(isValidIsoDate('2026-12-22'), true);
  assert.equal(isValidIsoDate('2024-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('2026-99-99'), false);

  const env = makeTempProject();
  try {
    mkdirSync(join(env.rootPath, 'private'), { recursive: true });
    mkdirSync(join(env.rootPath, '01-Papers'), { recursive: true });
    mkdirSync(join(env.rootPath, 'chapters'), { recursive: true });
    mkdirSync(join(env.rootPath, 'out-dir'), { recursive: true });
    writeProjectManifest(env.rootPath, {
      name: 'Guards',
      immutableDirs: ['01-Papers'],
      propertySchemas: {
        private: { defaultView: 'calendar', dateField: 'secret_date', fields: [{ key: 'secret_date', type: 'date' }] },
      },
    });
    writeFileSync(
      join(env.rootPath, 'private', '2026-12-22.md'),
      '---\nsecret_date: 2026-12-22\n---\nHidden\n',
      'utf8',
    );
    writeFileSync(join(env.rootPath, 'chapters', 'bad-date.md'), '---\ndate: 2026-02-31\n---\nInvalid date\n', 'utf8');
    writeFileSync(
      join(env.rootPath, 'chapters', 'ch1.md'),
      '---\ntitle: "Line1\\nLine2"\n---\nIntro paragraph.\n\n# Mid Heading\n',
      'utf8',
    );

    // Excluded-subdir queries must fail closed with FILE_NOT_FOUND without leaking schema/dateField.
    assert.throws(
      () => listProjectTimeline(env.store, env.project, { relDir: 'private', excludedSubdirs: ['private'] }),
      /FILE_NOT_FOUND/,
    );
    assert.throws(
      () => getProjectWordCountSummary(env.store, env.project, { relDir: 'private', excludedSubdirs: ['private'] }),
      /FILE_NOT_FOUND/,
    );

    // Invalid calendar dates like 2026-02-31 are rejected instead of surfaced as resolvedDate.
    const tl = listProjectTimeline(env.store, env.project, { relDir: 'chapters' });
    const badItem = tl.items.find((i) => i.name === 'bad-date.md');
    assert.equal(badItem?.resolvedDate, undefined);

    // createProjectEntry supports onExists: 'open_or_append' even without templateId.
    const first = createProjectEntry(env.project, {
      parentRelDir: 'chapters',
      name: '2026-12-22.md',
      kind: 'md',
      initialContent: '# Initial\n',
      onExists: 'open_or_append',
    });
    assert.equal(first.existed, undefined);
    const second = createProjectEntry(env.project, {
      parentRelDir: 'chapters',
      name: '2026-12-22.md',
      kind: 'md',
      initialContent: '# ShouldNotOverwrite\n',
      onExists: 'open_or_append',
    });
    assert.equal(second.relPath, first.relPath);
    assert.equal(second.kind, 'file');
    assert.equal(second.existed, true);

    // Compile output guards: EISDIR, extension mismatch, *.notes.md in immutableDirs, onBeforeWrite ordering, hasLeadingH1 & newline sanitization.
    await assert.rejects(
      () =>
        compileProjectDocuments({
          project: env.project,
          relDir: 'chapters',
          format: 'md',
          outputRelPath: 'out-dir',
          isOwner: true,
        }),
      /EISDIR/,
    );
    await assert.rejects(
      () =>
        compileProjectDocuments({
          project: env.project,
          relDir: 'chapters',
          format: 'docx',
          outputRelPath: 'chapters/wrong.md',
          isOwner: true,
        }),
      /INVALID_FIELD/,
    );
    await assert.rejects(
      () =>
        compileProjectDocuments({
          project: env.project,
          relDir: 'chapters',
          format: 'md',
          outputRelPath: '01-Papers/sneaky.notes.md',
          isOwner: false,
        }),
      /IMMUTABLE_SOURCE_DIR/,
    );

    let markedBeforeWrite = false;
    const compiled = await compileProjectDocuments({
      project: env.project,
      relPaths: ['chapters/ch1.md'],
      format: 'md',
      outputRelPath: 'chapters/compiled.md',
      isOwner: true,
      onBeforeWrite: (rel) => {
        if (rel === 'chapters/compiled.md') markedBeforeWrite = true;
      },
    });
    assert.equal(markedBeforeWrite, true);
    const compiledText = compiled.bytes.toString('utf8');
    // ch1.md starts with "Intro paragraph." (NOT a leading H1) and had newline in title -> prepends single-line "# Line1 Line2".
    assert.ok(compiledText.startsWith('# Line1 Line2\n\nIntro paragraph.'));
  } finally {
    env.cleanup();
  }
});
