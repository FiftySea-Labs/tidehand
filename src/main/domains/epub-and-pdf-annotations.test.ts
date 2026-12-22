import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { HostError, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDesktopAppLock } from '../desktop/app-lock';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { decodeXmlHtmlEntities, parseEpubDocument, previewEpubBuffer } from './epub-reader';
import { DOCS_READ_EPUB_SPEC, runDocsReadEpub } from './epub-tools';
import { buildEpubBytes } from './epub-writer';
import { buildUnifiedFilePreview } from './file-preview';
import { createProjectsDomain } from './projects';
import { compileProjectDocuments } from './projects/compile-export';
import { syncProjectIndex } from './projects/indexer-core';
import { getPdfAnnotationsSidecarPath } from './projects/pdf-annotations';
import { BUILTIN_KNOWLEDGE_SCENARIO_PACKS } from './projects/scenario-packs/builtins-knowledge';
import { materializeScenarioPackFlows } from './projects/scenario-packs/flow-blueprints';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function buildMinimalEpub2(options: { encryptionXml?: string; chapterHtml?: string } = {}): Uint8Array {
  const chapterXhtml =
    options.chapterHtml ??
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Ch 1</title><style>body{color:red}</style><script>alert(1)</script></head>
<body>
  <!-- secret comment -->
  <h1>Chapter One &mdash; Origins</h1>
  <p>Hello&nbsp;&ldquo;world&rdquo;&hellip; &#38;lt;not-a-tag&#38;gt; token sk-1234567890abcdef1234567890</p>
  <svg><text>svg-noise</text></svg>
  <blockquote>Quoted wisdom</blockquote>
</body>
</html>`;

  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    'OEBPS/content.opf': strToU8(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test EPUB 2</dc:title><dc:creator>Ada Lovelace</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    ),
    'OEBPS/toc.ncx': strToU8(
      `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1" playOrder="1"><navLabel><text>Intro Chapter</text></navLabel><content src="ch1.xhtml"/></navPoint><navPoint id="n2" playOrder="2"><navLabel><text>Second Chapter</text></navLabel><content src="ch2.xhtml"/></navPoint></navMap></ncx>`,
    ),
    'OEBPS/ch1.xhtml': strToU8(chapterXhtml),
    'OEBPS/ch2.xhtml': strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Second Chapter</h1><p>Quantum entanglement appendix.</p></body></html>`,
    ),
  };
  if (options.encryptionXml) {
    files['META-INF/encryption.xml'] = strToU8(options.encryptionXml);
  }
  return zipSync(files);
}

test('EPUB 2/3 parser: decodes entities once, strips script/style/svg, redacts secrets, handles DRM vs font obfuscation', () => {
  // Single-pass entity decoding guard
  assert.equal(
    decodeXmlHtmlEntities('&ldquo;hi&rdquo;&mdash;&hellip;&nbsp;&#38;lt;'),
    '\u201chi\u201d\u2014\u2026\u00a0&lt;',
  );

  const epub2 = buildMinimalEpub2();
  const parsed = parseEpubDocument(epub2);
  assert.equal(parsed.title, 'Test EPUB 2');
  assert.equal(parsed.author, 'Ada Lovelace');
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.toc.length, 2);
  assert.equal(parsed.toc[0]?.title, 'Intro Chapter');

  const ch1Text = parsed.chapters[0]!.blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
  assert.ok(ch1Text.includes('Chapter One \u2014 Origins'));
  assert.ok(ch1Text.includes('\u201cworld\u201d\u2026 &lt;not-a-tag&gt;'));
  assert.ok(!ch1Text.includes('alert(1)'));
  assert.ok(!ch1Text.includes('svg-noise'));
  assert.ok(!ch1Text.includes('sk-1234567890abcdef1234567890'));
  assert.ok(ch1Text.includes('[redacted]'));

  // DRM encryption MUST be rejected with ENCRYPTED_EPUB_UNSUPPORTED
  const drmEpub = buildMinimalEpub2({
    encryptionXml: `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>`,
  });
  assert.throws(
    () => parseEpubDocument(drmEpub),
    (err: unknown) => err instanceof HostError && err.code === 'ENCRYPTED_EPUB_UNSUPPORTED',
  );

  // Standard IDPF & Adobe font obfuscation MUST pass cleanly
  const fontObfuscated = buildMinimalEpub2({
    encryptionXml: `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><enc:CipherData><enc:CipherReference URI="OEBPS/fonts/serif.otf"/></enc:CipherData></enc:EncryptedData><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://ns.adobe.com/pdf/enc#RC"/><enc:CipherData><enc:CipherReference URI="OEBPS/fonts/mono.ttf"/></enc:CipherData></enc:EncryptedData></encryption>`,
  });
  const okParsed = parseEpubDocument(fontObfuscated);
  assert.equal(okParsed.chapters.length, 2);
});

test('EPUB 3 writer: byte-0 STORE mimetype, valid XHTML5, local image packaging, excludedSubdirs guard & round-trip', async () => {
  const dir = createTempDir('tidehand-epub-write-');
  const rootPath = join(dir, 'project');
  mkdirSync(join(rootPath, 'chapters'), { recursive: true });
  mkdirSync(join(rootPath, 'assets'), { recursive: true });
  mkdirSync(join(rootPath, 'private'), { recursive: true });

  try {
    // 1x1 valid PNG bytes
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(join(rootPath, 'assets/fig.png'), tinyPng);
    writeFileSync(join(rootPath, 'private/secret.png'), tinyPng);
    writeFileSync(
      join(rootPath, 'chapters/01-intro.md'),
      '# Awakening\n\nLine one  \nLine two with [[LoreLink|Ancient Lore]] and <script>x</script>.\n\n![Figure](../assets/fig.png)\n![Blocked](../private/secret.png)\n\n---\n\n| A | B |\n| - | - |\n| 1 | 2 |\n',
    );
    writeFileSync(join(rootPath, 'chapters/02-journey.md'), '# The Road\n\nSecond chapter prose.\n');

    const project = {
      id: 'prj_epub',
      version: 1,
      name: 'Novel Test',
      rootPath,
      extraReadPaths: [],
      leadBotId: 'bot_1',
      memberBotIds: ['bot_1'],
      groupChatIds: [],
      flowIds: [],
      archived: false,
      lastActivityAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const compiled = await compileProjectDocuments({
      project,
      relDir: 'chapters',
      format: 'epub',
      title: 'Starlight Chronicles',
      includeToc: true,
      excludedSubdirs: ['private'],
    });

    assert.equal(compiled.result.format, 'epub');
    assert.equal(compiled.result.mimeType, 'application/epub+zip');
    assert.equal(compiled.result.chapterCount, 2);

    const buf = compiled.bytes;
    // Verify ZIP local file header at offset 0: PK\x03\x04, compression method 0 (STORE), filename 'mimetype', exact 20 bytes
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    const compressionMethod = buf.readUInt16LE(8);
    const fnameLen = buf.readUInt16LE(26);
    const extraLen = buf.readUInt16LE(28);
    const fname = buf.subarray(30, 30 + fnameLen).toString('ascii');
    const contentStart = 30 + fnameLen + extraLen;
    const mimetypeBytes = buf.subarray(contentStart, contentStart + 20).toString('ascii');
    assert.equal(compressionMethod, 0, 'mimetype MUST be stored uncompressed (STORE)');
    assert.equal(fname, 'mimetype', 'mimetype MUST be the very first ZIP entry');
    assert.equal(mimetypeBytes, 'application/epub+zip');

    // Inspect archive contents
    const unzipped = unzipSync(new Uint8Array(buf));
    assert.ok(unzipped['META-INF/container.xml']);
    assert.ok(unzipped['OEBPS/content.opf']);
    assert.ok(unzipped['OEBPS/nav.xhtml']);
    assert.ok(unzipped['OEBPS/toc.ncx']);
    assert.ok(unzipped['OEBPS/images/img-1.png'], 'safe local image should be packaged');
    assert.equal(unzipped['OEBPS/images/img-2.png'], undefined, 'excludedSubdirs image must NOT be packaged');

    const ch1Xhtml = strFromU8(unzipped['OEBPS/ch-001.xhtml']!);
    assert.ok(ch1Xhtml.includes('<hr/>'));
    assert.ok(ch1Xhtml.includes('<img src="images/img-1.png" alt="Figure"/>'));
    assert.ok(ch1Xhtml.includes('&lt;script&gt;x&lt;/script&gt;'));
    assert.ok(!ch1Xhtml.includes('&nbsp;'), 'strict XHTML5 must not emit bare HTML named entities');

    // Round-trip via our EPUB 3 parser
    const roundTrip = parseEpubDocument(new Uint8Array(buf));
    assert.equal(roundTrip.title, 'Starlight Chronicles');
    assert.ok(roundTrip.toc.length >= 2);
    assert.ok(roundTrip.chapters.some((c) => c.title.includes('Awakening')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EPUB FTS5 indexing, docs_read_epub tool, and remote 420 KiB chapter preview budget', async () => {
  const dir = createTempDir('tidehand-epub-fts-');
  const dataRoot = join(dir, 'data');
  const rootPath = join(dir, 'project');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(rootPath, { recursive: true });
  const store = openWorkspace(dataRoot);

  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot_1',
      name: 'Reader BOT',
      workspacePath: rootPath,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    const projects = createProjectsDomain(store, { dataRoot });
    const created = projects.handlers['projects.create']!({
      name: 'Library',
      rootPath,
      leadBotId: 'bot_1',
    }) as { project: { id: string } };

    // Generate realistic varied prose so ZIP compression ratio stays well under the 100x zip-bomb guard
    // while serialized JSON for chapter 1 still exceeds the 420 KiB remote preview budget.
    const hugeChapters = Array.from({ length: 3 }, (_, idx) => ({
      title: `Chapter ${idx + 1}`,
      markdown:
        idx === 0
          ? `# Chapter 1\n\n${Array.from(
              { length: 280 },
              (__, p) =>
                `Paragraph ${p}: ${Array.from({ length: 180 }, (___, w) => `word${(p * 197 + w * 31) % 9973}`).join(' ')}`,
            ).join('\n\n')}`
          : `# Chapter ${idx + 1}\n\nUniqueSearchToken_${idx + 1} inside EPUB book.`,
    }));
    const epubBytes = buildEpubBytes({ title: 'Deep Learning Handbook', author: 'Dr. Lin', chapters: hugeChapters });
    writeFileSync(join(rootPath, 'handbook.epub'), epubBytes);

    // 1. FTS5 indexing + host sidecar
    const projectRec = projects.get(created.project.id);
    const syncRes = syncProjectIndex(store, projectRec, { force: true, dataRoot });
    assert.ok(syncRes.indexedCount >= 1);
    const searchRes = (await projects.handlers['projects.search']!({
      projectId: created.project.id,
      query: 'UniqueSearchToken_2',
    })) as { files: Array<{ relPath: string }> };
    assert.ok(searchRes.files.some((f) => f.relPath === 'handbook.epub'));

    // 2. Chapter-paginated preview via projects.files.preview + remote 420 KiB UTF-8 budget
    const ch2Preview = projects.handlers['projects.files.preview']!({
      projectId: created.project.id,
      relPath: 'handbook.epub',
      chapter: 2,
      isRemote: true,
    }) as { previewKind: string; epub?: { activeChapter: number; totalChapters: number; blocks: unknown[] } };
    assert.equal(ch2Preview.previewKind, 'epub');
    assert.equal(ch2Preview.epub?.activeChapter, 2);
    assert.equal(ch2Preview.epub?.totalChapters, 3);

    const ch1Remote = buildUnifiedFilePreview(
      { name: 'handbook.epub', mimeType: 'application/epub+zip' },
      Buffer.from(epubBytes),
      { requestedChapter: 1, isRemote: true },
    );
    assert.equal(ch1Remote.previewKind, 'epub');
    assert.equal(ch1Remote.epub?.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(ch1Remote.epub), 'utf8') <= 430_000);

    // Verify previewEpubBuffer clamps out-of-range chapters safely
    const clamped = previewEpubBuffer(epubBytes, { chapter: 999 });
    assert.equal(clamped.activeChapter, 3);

    // 3. docs_read_epub built-in tool
    const run = {
      id: 'run_epub',
      request: {
        executor: { kind: 'bot', id: 'bot_1' },
        target: { sessionId: 'sess_1' },
        origin: { kind: 'desktop', source: 'user', principalId: 'owner' },
      },
    } as unknown as Run;
    const execution = {
      run,
      prepared: { metadata: {} },
      signal: new AbortController().signal,
    } as unknown as Execution;

    assert.equal(DOCS_READ_EPUB_SPEC.approvalTier, 'L0_auto');
    assert.equal(DOCS_READ_EPUB_SPEC.annotations.readOnlyHint, true);

    const toolRes = await runDocsReadEpub({
      store,
      execution,
      activeGrants: [],
      input: { path: 'handbook.epub', chapterIndex: 2, endChapter: 3, includeToc: true },
      intent: () => {},
      dataRoot,
    });
    assert.equal(toolRes.title, 'Deep Learning Handbook');
    assert.equal(toolRes.startChapter, 2);
    assert.equal(toolRes.endChapter, 3);
    assert.equal((toolRes.chapters as Array<{ markdown: string }>).length, 2);
    assert.ok((toolRes.chapters as Array<{ markdown: string }>)[0]!.markdown.includes('UniqueSearchToken_2'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PDF sidecar coordinate highlights: immutableDirs safe, SHA-256 rename persistence, idempotent .notes.md sync & ACL', () => {
  const dir = createTempDir('tidehand-pdf-hl-');
  const dataRoot = join(dir, 'data');
  const rootPath = join(dir, 'project');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(rootPath, '01-Papers'), { recursive: true });
  mkdirSync(join(rootPath, 'hidden'), { recursive: true });
  const store = openWorkspace(dataRoot);

  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot_1',
      name: 'Research BOT',
      workspacePath: rootPath,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot, aclStore });
    const created = projects.handlers['projects.create']!({
      name: 'Papers',
      rootPath,
      leadBotId: 'bot_1',
      immutableDirs: ['01-Papers'],
    }) as { project: { id: string } };
    const projectId = created.project.id;

    const pdfPath = join(rootPath, '01-Papers/attention.pdf');
    const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf-content-for-sha256\n%%EOF\n', 'utf8');
    writeFileSync(pdfPath, pdfBytes);
    writeFileSync(join(rootPath, 'hidden/secret.pdf'), pdfBytes);
    const beforeStat = statSync(pdfPath);

    // 1. Upsert highlight inside immutableDirs PDF + sync to companion notes
    const upserted = projects.handlers['projects.files.pdfAnnotations.upsert']!({
      projectId,
      relPath: '01-Papers/attention.pdf',
      annotation: {
        page: 3,
        color: 'coral',
        rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.03 }],
        quote: 'Scaled dot-product attention.',
        note: 'Key equation',
      },
      syncToCompanionNotes: true,
    }) as {
      sha256: string;
      annotation: { id: string };
      annotations: Array<{ id: string; note?: string }>;
      syncedCompanionRelPath?: string;
    };

    assert.equal(upserted.annotations.length, 1);
    assert.equal(upserted.syncedCompanionRelPath, '01-Papers/attention.notes.md');
    // Original immutable PDF MUST NOT be touched
    const afterStat = statSync(pdfPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.ok(readFileSync(pdfPath).equals(pdfBytes));
    // Sidecar exists strictly inside host dataRoot
    assert.ok(existsSync(getPdfAnnotationsSidecarPath(dataRoot, projectId, upserted.sha256)));

    // 2. Idempotent re-sync updates same marker block in place (never duplicates)
    const notePath = join(rootPath, '01-Papers/attention.notes.md');
    projects.handlers['projects.files.pdfAnnotations.upsert']!({
      projectId,
      relPath: '01-Papers/attention.pdf',
      annotation: {
        id: upserted.annotation.id,
        page: 3,
        color: 'sage',
        rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.03 }],
        quote: 'Scaled dot-product attention.',
        note: 'Updated key equation note',
      },
      syncToCompanionNotes: true,
    });
    const noteBody = readFileSync(notePath, 'utf8');
    const marker = `<!-- tidehand:hl:${upserted.annotation.id} -->`;
    assert.equal(noteBody.split(marker).length - 1, 1, 'companion note sync must be idempotent');
    assert.ok(noteBody.includes('Updated key equation note'));

    // 3. Rename PDF -> SHA-256 sidecar highlights persist seamlessly!
    renameSync(pdfPath, join(rootPath, '01-Papers/vaswani-2017.pdf'));
    const afterRename = projects.handlers['projects.files.pdfAnnotations.list']!({
      projectId,
      relPath: '01-Papers/vaswani-2017.pdf',
    }) as { annotations: Array<{ id: string; color: string }> };
    assert.equal(afterRename.annotations.length, 1);
    assert.equal(afterRename.annotations[0]?.id, upserted.annotation.id);
    assert.equal(afterRename.annotations[0]?.color, 'sage');

    // 4. ACL: view_only member can read non-excluded PDF, cannot upsert/delete, and cannot access excludedSubdirs
    aclStore.savePrincipal({
      id: 'viewer-1',
      displayName: 'Viewer',
      preset: 'custom',
      projects: {
        grants: { [projectId]: 'view_only' },
        scopes: { [projectId]: { conversationMode: 'isolated', excludedSubdirs: ['hidden'] } },
      },
    });
    const viewerList = projects.handlers['projects.files.pdfAnnotations.list']!({
      projectId,
      relPath: '01-Papers/vaswani-2017.pdf',
      origin: { kind: 'remote_mobile', principalId: 'viewer-1' },
    }) as { annotations: unknown[] };
    assert.equal(viewerList.annotations.length, 1);

    assert.throws(
      () =>
        projects.handlers['projects.files.pdfAnnotations.list']!({
          projectId,
          relPath: 'hidden/secret.pdf',
          origin: { kind: 'remote_mobile', principalId: 'viewer-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FILE_NOT_FOUND',
    );

    assert.throws(
      () =>
        projects.handlers['projects.files.pdfAnnotations.upsert']!({
          projectId,
          relPath: '01-Papers/vaswani-2017.pdf',
          annotation: { page: 1, color: 'amber', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }], quote: 'x' },
          origin: { kind: 'remote_mobile', principalId: 'viewer-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );

    // 5. Delete highlight
    const deleted = projects.handlers['projects.files.pdfAnnotations.delete']!({
      projectId,
      relPath: '01-Papers/vaswani-2017.pdf',
      annotationId: upserted.annotation.id,
    }) as { deleted: boolean; annotations: unknown[] };
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.annotations.length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Secondary lock (`secondaryLock` + `appLock.verifyLocalAuth`) and localized built-in Scenario Pack Flows', async () => {
  const dir = createTempDir('tidehand-sec-lock-');
  const dataRoot = join(dir, 'data');
  const rootPath = join(dir, 'journal');
  const appDataDir = join(dir, 'app-lock');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(rootPath, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  const store = openWorkspace(dataRoot);

  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot_1',
      name: 'Companion',
      workspacePath: rootPath,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot, aclStore });

    // 1. Localized built-in Scenario Pack Flow blueprints (zh-CN)
    const created = projects.handlers['projects.create']!({
      name: 'My Diary',
      rootPath,
      leadBotId: 'bot_1',
      templateId: 'personal-ops-v1',
      focusMode: 'journal',
      locale: 'zh-CN',
    }) as { project: { id: string; version: number; flowIds: string[] } };
    assert.equal(created.project.flowIds.length, 1);
    const localizedFlow = store.get<{ id: string; name: string }>(STORE_TABLES.flows, created.project.flowIds[0]!);
    assert.equal(localizedFlow?.name, '月度日记主题复盘');

    // External imported packs remain plain text even if nameKey is present
    const customPack = {
      ...BUILTIN_KNOWLEDGE_SCENARIO_PACKS[0]!,
      source: 'installed' as const,
      focusModes: undefined,
      flows: [
        {
          key: 'custom-external-flow',
          name: 'Plain External Flow',
          nameKey: 'presets.scenarioPack.flow.literatureComparisonMatrix.name' as const,
          goal: 'Test plain text',
          steps: [{ id: 's1', kind: 'instruction' as const, instruction: 'Do work' }],
        },
      ],
    };
    const extMat = materializeScenarioPackFlows({
      store,
      project: { id: created.project.id, rootPath, flowIds: created.project.flowIds },
      pack: customPack,
      locale: 'zh-CN',
    });
    assert.equal(extMat.createdFlowIds.length, 1);
    const extFlow = store.get<{ id: string; name: string }>(STORE_TABLES.flows, extMat.createdFlowIds[0]!);
    assert.equal(extFlow?.name, 'Plain External Flow');

    // 2. Owner-only secondaryLock update
    const updated = projects.handlers['projects.update']!({
      projectId: created.project.id,
      expectedVersion: created.project.version,
      secondaryLock: true,
    }) as { project: { secondaryLock?: boolean; version: number } };
    assert.equal(updated.project.secondaryLock, true);

    aclStore.savePrincipal({
      id: 'mgr-1',
      displayName: 'Manager',
      preset: 'custom',
      confirmSharePrivacyIsolated: true,
      projects: {
        grants: { [created.project.id]: 'manage' },
        scopes: { [created.project.id]: { conversationMode: 'shared' } },
      },
    });
    assert.throws(
      () =>
        projects.handlers['projects.update']!({
          projectId: created.project.id,
          secondaryLock: false,
          origin: { kind: 'remote_mobile', principalId: 'mgr-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );

    // 3. appLock.verifyLocalAuth verifies passcode & system auth without changing whole-app lock state
    let bioCalls = 0;
    const appLock = createDesktopAppLock({
      userDataDir: appDataDir,
      canEvaluateSystemAuth: () => true,
      evaluateSystemAuth: async () => {
        bioCalls += 1;
        return { ok: true };
      },
    });
    appLock.setPasscode({ passcode: 'secret123' });
    assert.equal(appLock.isLocked(), false);

    const bioRes = await appLock.handleIpcAction('appLock.verifyLocalAuth', { reason: 'Unlock Diary' });
    assert.equal(bioRes?.ok, true);
    assert.equal((bioRes?.value as { verified?: boolean })?.verified, true);
    assert.equal(bioCalls, 1);
    assert.equal(appLock.isLocked(), false, 'verifyLocalAuth must not lock the whole app');

    const passOk = await appLock.handleIpcAction('appLock.verifyLocalAuth', { passcode: 'secret123' });
    assert.equal(passOk?.ok, true);
    assert.equal((passOk?.value as { verified?: boolean })?.verified, true);

    const passBad = await appLock.handleIpcAction('appLock.verifyLocalAuth', { passcode: 'wrong000' });
    assert.equal(passBad?.ok, false);
    assert.equal(passBad?.error?.code, 'APP_LOCK_INVALID_PASSCODE');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: P0-1 linear NCX parser, P1-3 TOC/metadata budget, P1-4 missing spine filtering, P1-7 XML 1.0 strip, P2 cleanups', () => {
  // P0-1: 2,500-deep nested empty <navPoint> EPUB2 NCX parses linearly in < 50ms without stack overflow
  const depth = 2_500;
  const nestedNcx = `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>${'<navPoint id="n">'.repeat(depth)}${'</navPoint>'.repeat(depth)}</navMap></ncx>`;
  const dosEpub = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    'OEBPS/content.opf': strToU8(
      `<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Deep NCX</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/></spine></package>`,
    ),
    'OEBPS/toc.ncx': [strToU8(nestedNcx), { level: 0 }],
    'OEBPS/ch1.xhtml': strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Ch 1</h1><p>Safe</p></body></html>`,
    ),
  });
  const t0 = performance.now();
  const dosParsed = parseEpubDocument(dosEpub);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Expected 2,500-deep NCX to parse in < 50ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(dosParsed.chapters.length, 1);

  // P1-3: 150 x 5 KB TOC titles + oversized metadata stay strictly capped and within 420 KiB remote budget
  const hugeTitleWord = (i: number) => `Section_${i}_${'中'.repeat(1800)}`; // ~5.4 KB UTF-8 each
  const bigNavItems = Array.from(
    { length: 150 },
    (_, i) => `<li><a href="ch1.xhtml">${hugeTitleWord(i)}</a></li>`,
  ).join('');
  const bigTocEpub = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    'OEBPS/content.opf': strToU8(
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${'T'.repeat(600)}</dc:title><dc:creator>${'A'.repeat(500)}</dc:creator><dc:language>${'L'.repeat(100)}</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    ),
    'OEBPS/nav.xhtml': [
      strToU8(
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>${bigNavItems}</ol></nav></body></html>`,
      ),
      { level: 0 },
    ],
    'OEBPS/ch1.xhtml': [
      strToU8(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'B'.repeat(5_000)}</p></body></html>`),
      { level: 0 },
    ],
  });
  const bigParsed = parseEpubDocument(bigTocEpub);
  assert.ok(bigParsed.title.length <= 300);
  assert.ok((bigParsed.author?.length ?? 0) <= 200);
  assert.ok((bigParsed.language?.length ?? 0) <= 32);
  assert.ok(bigParsed.toc.every((item) => item.title.length <= 200));

  const remoteBudget = 420 * 1024;
  const remotePreview = previewEpubBuffer(bigTocEpub, { chapter: 1, remoteUtf8BudgetBytes: remoteBudget });
  assert.ok(Buffer.byteLength(JSON.stringify(remotePreview.toc), 'utf8') <= 64 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(remotePreview), 'utf8') <= remoteBudget);

  // Tight remote budget must ALSO enforce total payload <= budget including block 0 (2,500-char block > 1,800B budget)
  const tightBudget = 1_800;
  const tightPreview = previewEpubBuffer(bigTocEpub, { chapter: 1, remoteUtf8BudgetBytes: tightBudget });
  assert.ok(Buffer.byteLength(JSON.stringify(tightPreview), 'utf8') <= tightBudget);
  assert.equal(tightPreview.truncated, true);

  // P1-4: Missing spine entries are filtered BEFORE indexing so chapters[k].index === k + 1 and Prev works
  const missingSpineEpub = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/my%20book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    'OEBPS/my book.opf': strToU8(
      `<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><![CDATA[C++ <Templates> & Friends]]></dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="m0" href="missing0.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="m1" href="missing1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="m0"/><itemref idref="c1"/><itemref idref="m1"/><itemref idref="c2"/></spine></package>`,
    ),
    'OEBPS/toc.ncx': strToU8(
      `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="p0"><navLabel><text>Ghost</text></navLabel><content src="missing0.xhtml"/></navPoint><navPoint id="p1"><navLabel><text><![CDATA[Real One]]></text></navLabel><content src="ch1.xhtml"/></navPoint><navPoint id="p2"><navLabel><text>Real Two</text></navLabel><content src="ch2.xhtml"/></navPoint></navMap></ncx>`,
    ),
    'OEBPS/ch1.xhtml': strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><blockquote><p>A</p><p>B</p></blockquote></body></html>`,
    ),
    'OEBPS/ch2.xhtml': strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Second valid chapter</p></body></html>`,
    ),
  });
  const filteredParsed = parseEpubDocument(missingSpineEpub);
  // Also verifies P2-11: percent-encoded container.xml full-path, CDATA unwrapping, and block element spacing!
  assert.equal(filteredParsed.title, 'C++ <Templates> & Friends');
  assert.equal(filteredParsed.chapters.length, 2);
  filteredParsed.chapters.forEach((ch, k) => {
    assert.equal(ch.index, k + 1);
  });
  assert.deepEqual(
    filteredParsed.toc.map((t) => ({ title: t.title, chapterIndex: t.chapterIndex })),
    [
      { title: 'Real One', chapterIndex: 1 },
      { title: 'Real Two', chapterIndex: 2 },
    ],
  );
  assert.deepEqual(filteredParsed.chapters[0]?.blocks[0], { kind: 'blockquote', text: 'A B' });
  assert.equal(previewEpubBuffer(missingSpineEpub, { chapter: 2 }).activeChapter, 2);
  assert.equal(previewEpubBuffer(missingSpineEpub, { chapter: 1 }).activeChapter, 1);

  // P1-7: EPUB3 writer strips illegal XML 1.0 control characters (\u0000-\u0008, \u000B, \u000C, \u000E-\u001F, \uFFFE, \uFFFF)
  const dirtyBytes = buildEpubBytes({
    title: 'Clean\u0000Title\u0007\u000B\u001F\uFFFE\uFFFF',
    author: 'Au\u0008thor\u000C',
    chapters: [{ title: 'Ch\u0001One', markdown: 'Hello\u0000World\tKeepTab\nKeepLF\u001BEnd' }],
  });
  const dirtyArchive = unzipSync(dirtyBytes);
  // eslint-disable-next-line no-control-regex
  const illegalXmlRe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
  for (const name of ['OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/ch-001.xhtml']) {
    const xml = strFromU8(dirtyArchive[name]!);
    assert.equal(illegalXmlRe.test(xml), false, `Illegal XML 1.0 char leaked into ${name}`);
  }
  const ch1Xml = strFromU8(dirtyArchive['OEBPS/ch-001.xhtml']!);
  assert.ok(ch1Xml.includes('HelloWorld\tKeepTab'));
});

test('CR regressions: P2-10 companion note comment escaping & P2-13 projects.create mirrors secondaryLock to manifest', () => {
  const dir = createTempDir('tidehand-p2-cr-');
  const dataRoot = join(dir, 'data');
  const rootPath = join(dir, 'project');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(rootPath, { recursive: true });
  const store = openWorkspace(dataRoot);

  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot_1',
      name: 'Bot',
      workspacePath: rootPath,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    const projects = createProjectsDomain(store, { dataRoot });
    const created = projects.handlers['projects.create']!({
      name: 'Locked Vault',
      rootPath,
      leadBotId: 'bot_1',
      secondaryLock: true,
    }) as { project: { id: string; secondaryLock?: boolean } };
    assert.equal(created.project.secondaryLock, true);

    // P2-13: secondaryLock: true mirrored into .tidehand/project.json on projects.create
    const manifestJson = JSON.parse(readFileSync(join(rootPath, '.tidehand/project.json'), 'utf8')) as {
      secondaryLock?: boolean;
    };
    assert.equal(manifestJson.secondaryLock, true);

    // P2-10: adversarial `<!--` / `-->` in quote & note are escaped so marker blocks stay idempotent
    writeFileSync(join(rootPath, 'doc.pdf'), Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'utf8'));
    const first = projects.handlers['projects.files.pdfAnnotations.upsert']!({
      projectId: created.project.id,
      relPath: 'doc.pdf',
      annotation: {
        page: 1,
        color: 'amber',
        rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.05 }],
        quote: 'Quote with <!-- /tidehand:hl:fake --> end',
        note: 'Note with <!-- comment --> inside',
      },
      syncToCompanionNotes: true,
    }) as { annotation: { id: string } };

    projects.handlers['projects.files.pdfAnnotations.upsert']!({
      projectId: created.project.id,
      relPath: 'doc.pdf',
      annotation: {
        id: first.annotation.id,
        page: 1,
        color: 'coral',
        rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.05 }],
        quote: 'Quote with <!-- /tidehand:hl:fake --> end',
        note: 'Updated <!-- comment --> inside',
      },
      syncToCompanionNotes: true,
    });

    const notesText = readFileSync(join(rootPath, 'doc.notes.md'), 'utf8');
    assert.ok(notesText.includes('&lt;!-- /tidehand:hl:fake --&gt;'));
    assert.ok(notesText.includes('Updated &lt;!-- comment --&gt; inside'));
    assert.equal(notesText.split(`<!-- tidehand:hl:${first.annotation.id} -->`).length - 1, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
