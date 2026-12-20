import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Data, Execution } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createHostLocalHandlers } from '../../core/host/local-handlers';
import { clearPreviewEntries, handlePreviewRequest } from '../../desktop/preview-protocol';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { createRemoteEventBus } from '../../remote/event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { openWorkspace } from '../../storage/sqlite';
import { executeOfficeDocsTool } from '../office-docs-tools';
import { extractPdfPages, splitPdftotextPages } from '../pdf-extract';
import { renderPdfPagesToPng } from '../pdf-page-renderer';
import { createProjectsDomain } from './index';
import { getOrExtractProjectPdfSidecar, projectPdfPagesJsonPath, projectPdfRenderCachePath } from './pdf-sidecar';

/**
 * Generates a minimal valid multi-page PDF with an optional bookmarks outline.
 */
function buildSyntheticPdf(pagesText: readonly string[], outlineTitle?: string): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  // Reserve IDs: 1 = Catalog, 2 = Pages, 3 = Font
  objects.push('');
  objects.push('');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const pageIds: number[] = [];
  for (const text of pagesText) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = `BT /F1 12 Tf 24 120 Td (${escaped}) Tj ET`;
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  let outlinesRef = '';
  if (outlineTitle && pageIds.length > 0) {
    const outlineRootId = objects.length + 1;
    const outlineItemId = objects.length + 2;
    const targetPageId = pageIds[Math.min(1, pageIds.length - 1)]!;
    addObj(`<< /Type /Outlines /First ${outlineItemId} 0 R /Last ${outlineItemId} 0 R /Count 1 >>`);
    addObj(`<< /Title (${outlineTitle}) /Parent ${outlineRootId} 0 R /Dest [${targetPageId} 0 R /Fit] >>`);
    outlinesRef = ` /Outlines ${outlineRootId} 0 R`;
  }

  objects[0] = `<< /Type /Catalog /Pages 2 0 R${outlinesRef} >>`;
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// Minimal valid 1x1 PNG buffer for renderer cache / multimodal payload tests.
const SAMPLE_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

test('splitPdftotextPages splits form-feed page breaks into exact 1-indexed pages with guardrails', () => {
  const raw = 'Page one content\nLine 2\fPage two content\fPage three content\f';
  const split = splitPdftotextPages(raw, 500, 1_000_000);
  assert.equal(split.totalPages, 3);
  assert.equal(split.truncated, false);
  assert.deepEqual(
    split.pages.map((p) => ({ page: p.page, text: p.text })),
    [
      { page: 1, text: 'Page one content\nLine 2' },
      { page: 2, text: 'Page two content' },
      { page: 3, text: 'Page three content' },
    ],
  );

  const cappedPages = splitPdftotextPages(raw, 2, 1_000_000);
  assert.equal(cappedPages.pages.length, 2);
  assert.equal(cappedPages.truncated, true);

  const cappedChars = splitPdftotextPages(raw, 500, 20);
  assert.equal(cappedChars.truncated, true);
  assert.equal(
    cappedChars.pages.reduce((acc, p) => acc + p.charCount, 0),
    20,
  );
});

test('extractPdfPages falls back cleanly to pdfjs-dist legacy extraction and extracts per-page text + outline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-pdfjs-extract-'));
  try {
    const pdfPath = join(dir, 'quarterly.pdf');
    writeFileSync(
      pdfPath,
      buildSyntheticPdf(
        ['NVDA Q3 Executive Summary', 'Data Center Revenue Breakdown', 'Gross Margin Outlook'],
        'Revenue Breakdown',
      ),
    );

    const extracted = await extractPdfPages(pdfPath, {
      disablePdftotext: true,
      includeOutline: true,
    });
    assert.equal(extracted.engine, 'pdfjs');
    assert.equal(extracted.pageCount, 3);
    assert.equal(extracted.pages.length, 3);
    assert.match(extracted.pages[0]!.text, /NVDA Q3 Executive Summary/);
    assert.match(extracted.pages[1]!.text, /Data Center Revenue Breakdown/);
    assert.match(extracted.pages[2]!.text, /Gross Margin Outlook/);
    assert.equal(extracted.outline.length, 1);
    assert.equal(extracted.outline[0]!.title, 'Revenue Breakdown');
    assert.equal(extracted.outline[0]!.page, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getOrExtractProjectPdfSidecar stores pages.json strictly under host dataRoot and never pollutes user folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-pdf-sidecar-'));
  const dataRoot = join(root, 'host-data');
  const projectDir = join(root, 'user-project');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  try {
    const pdfPath = join(projectDir, 'report.pdf');
    writeFileSync(pdfPath, buildSyntheticPdf(['Alpha Page 1', 'Beta Page 2']));

    const first = await getOrExtractProjectPdfSidecar({
      dataRoot,
      projectId: 'prj_test_1',
      filePath: pdfPath,
      extractOptions: { disablePdftotext: true },
    });

    const sidecarPath = projectPdfPagesJsonPath(dataRoot, 'prj_test_1', first.sha256);
    assert.equal(existsSync(sidecarPath), true, 'sidecar pages.json must exist under host dataRoot');
    assert.deepEqual(
      readdirSync(projectDir),
      ['report.pdf'],
      'user project folder must never be polluted with parsed sidecar files',
    );

    const second = await getOrExtractProjectPdfSidecar({
      dataRoot,
      projectId: 'prj_test_1',
      filePath: pdfPath,
    });
    assert.equal(second.extractedAt, first.extractedAt, 'second call must hit cached sidecar JSON by sha256');
    assert.equal(second.pageCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('docs_inspect_pdf supports startPage/endPage, includeOutline, multimodal renderPages, and excludedSubdirs defense', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-docs-inspect-pdf-'));
  const dataRoot = join(root, 'host-data');
  const wsDir = join(root, 'project-root');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(wsDir, '04-Research'), { recursive: true });
  mkdirSync(join(wsDir, '05-Private'), { recursive: true });

  const store = openWorkspace(dataRoot);
  try {
    const botId = 'bot-lead';
    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Research BOT',
      workspacePath: wsDir,
      permissionPolicy: 'auto',
      archived: false,
    });
    const project = createProjectsDomain(store, { dataRoot }).createProject({
      name: 'Equity Research',
      rootPath: wsDir,
      leadBotId: botId,
    });

    const pubPdf = join(wsDir, '04-Research', 'nvda.pdf');
    const privPdf = join(wsDir, '05-Private', 'tax.pdf');
    writeFileSync(
      pubPdf,
      buildSyntheticPdf(['Intro Overview', 'Revenue Table 35.1B', 'Closing Guidance'], 'Financial Table'),
    );
    writeFileSync(privPdf, buildSyntheticPdf(['Confidential Tax Return']));

    const makeExec = (principalId: string): Execution =>
      ({
        run: {
          id: `run-${principalId}`,
          status: 'running',
          request: {
            executor: { kind: 'bot', id: botId },
            text: 'inspect pdf',
            origin: {
              principalId,
              source: principalId === OWNER_PRINCIPAL_ID ? 'local' : 'remote',
              projectId: project.id,
            },
          },
        },
        prepared: { metadata: { projectId: project.id } },
        signal: new AbortController().signal,
      }) as unknown as Execution;

    // 1. Page-range + outline inspection
    const ranged = (await executeOfficeDocsTool({
      store,
      execution: makeExec(OWNER_PRINCIPAL_ID),
      activeGrants: [],
      name: 'docs_inspect_pdf',
      input: {
        path: '04-Research/nvda.pdf',
        startPage: 2,
        endPage: 2,
        includeOutline: true,
      },
      intent: () => {},
      approveWrite: async () => {},
      dataRoot,
    })) as Data;

    assert.equal(ranged.pageCount, 3);
    assert.equal(ranged.startPage, 2);
    assert.equal(ranged.endPage, 2);
    assert.match(String(ranged.text), /--- \[Page 2 \/ 3\] ---/);
    assert.match(String(ranged.text), /Revenue Table 35\.1B/);
    assert.doesNotMatch(String(ranged.text), /Intro Overview/);
    assert.ok(Array.isArray(ranged.outline));

    // 2. Vision table extraction via renderPages returns multimodal image content block
    const vision = (await executeOfficeDocsTool({
      store,
      execution: makeExec(OWNER_PRINCIPAL_ID),
      activeGrants: [],
      name: 'docs_inspect_pdf',
      input: {
        path: '04-Research/nvda.pdf',
        startPage: 2,
        endPage: 2,
        renderPages: [2],
      },
      intent: () => {},
      approveWrite: async () => {},
      dataRoot,
      pdfPageRenderer: async (_filePath, pages) => ({
        sha256: 'abc123',
        pages: pages.map((p) => ({
          page: p,
          pngBuffer: SAMPLE_1X1_PNG,
          width: 1,
          height: 1,
          dpi: 180,
          engine: 'electron-pdfjs',
        })),
      }),
    })) as Data;

    const content = vision.content as Array<{ type: string; data?: string; mimeType?: string }>;
    assert.ok(Array.isArray(content));
    const imgBlock = content.find((c) => c.type === 'image');
    assert.ok(imgBlock, 'renderPages must include an MCP/multimodal image block');
    assert.equal(imgBlock?.mimeType, 'image/png');
    assert.equal(imgBlock?.data, SAMPLE_1X1_PNG.toString('base64'));

    // 3. renderPdfPagesToPng returns cached PNG when pre-populated and graceful hint when unavailable
    const pubSha = createHash('sha256')
      .update(buildSyntheticPdf(['Intro Overview', 'Revenue Table 35.1B', 'Closing Guidance'], 'Financial Table'))
      .digest('hex');
    const cachedPngPath = projectPdfRenderCachePath(dataRoot, project.id, pubSha, 2);
    mkdirSync(join(cachedPngPath, '..'), { recursive: true });
    writeFileSync(cachedPngPath, SAMPLE_1X1_PNG);

    const cacheHit = await renderPdfPagesToPng(pubPdf, [2], {
      dataRoot,
      projectId: project.id,
      disablePdftoppm: true,
    });
    assert.equal(cacheHit.pages.length, 1);
    assert.equal(cacheHit.pages[0]!.engine, 'cache');

    const unavailable = await renderPdfPagesToPng(pubPdf, [3], {
      dataRoot,
      projectId: project.id,
      disablePdftoppm: true,
    });
    assert.equal(unavailable.pages.length, 0);
    assert.match(unavailable.unavailableReason ?? '', /fall back to per-page text extraction/i);

    // 4. Non-owner with excludedSubdirs is blocked with anti-oracle FILE_NOT_FOUND
    const aclStore = createRemoteAclStore(store);
    const member = aclStore.savePrincipal({
      displayName: 'Guest Analyst',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [botId]: 'chat_isolated' } },
      projects: {
        defaultMode: 'none',
        grants: { [project.id]: 'view_only' },
        scopes: { [project.id]: { excludedSubdirs: ['05-Private'], conversationMode: 'isolated' } },
      },
    });
    const memberPolicy = aclStore.resolvePolicy(member.id);

    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeExec(member.id),
          activeGrants: [],
          name: 'docs_inspect_pdf',
          input: { path: '05-Private/tax.pdf' },
          intent: () => {},
          approveWrite: async () => {},
          principalPolicy: memberPolicy,
          dataRoot,
        }),
      (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('projects.files.pdfInfo, projects.files.downloadInit, and previewProtocol.registerProjectFile enforce ACL, excludedSubdirs, and HTTP Range', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-pdf-streaming-'));
  const dataRoot = join(root, 'host-data');
  const wsDir = join(root, 'project-root');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(wsDir, '04-Research'), { recursive: true });
  mkdirSync(join(wsDir, '05-Private'), { recursive: true });
  clearPreviewEntries();

  const store = openWorkspace(dataRoot);
  try {
    const botId = 'bot-lead';
    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Lead BOT',
      workspacePath: wsDir,
      archived: false,
    });

    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot, aclStore });
    const project = projects.createProject({
      name: 'Research Vault',
      rootPath: wsDir,
      leadBotId: botId,
    });

    const pubBytes = buildSyntheticPdf(['Public Page 1', 'Public Page 2']);
    const privBytes = buildSyntheticPdf(['Secret Page 1']);
    writeFileSync(join(wsDir, '04-Research', 'deck.pdf'), pubBytes);
    writeFileSync(join(wsDir, '05-Private', 'secret.pdf'), privBytes);

    const viewer = aclStore.savePrincipal({
      displayName: 'Viewer',
      preset: 'family',
      capabilities: { artifactDownload: true, attachmentUpload: false },
      projects: {
        defaultMode: 'none',
        grants: { [project.id]: 'view_only' },
        scopes: { [project.id]: { excludedSubdirs: ['05-Private'], conversationMode: 'isolated' } },
      },
    });
    const outsider = aclStore.savePrincipal({
      displayName: 'Outsider',
      preset: 'family',
      capabilities: { artifactDownload: true, attachmentUpload: false },
      projects: { defaultMode: 'none', grants: {} },
    });

    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    assert.equal(
      enforcer.authorizeRpc(aclStore.resolvePolicy(viewer.id), 'projects.files.pdfInfo', {
        projectId: project.id,
        relPath: '04-Research/deck.pdf',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(aclStore.resolvePolicy(viewer.id), 'projects.files.downloadInit', {
        projectId: project.id,
        relPath: '04-Research/deck.pdf',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(aclStore.resolvePolicy(outsider.id), 'projects.files.pdfInfo', {
        projectId: project.id,
        relPath: '04-Research/deck.pdf',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(aclStore.resolvePolicy(outsider.id), 'projects.files.downloadInit', {
        projectId: project.id,
        relPath: '04-Research/deck.pdf',
      }).allowed,
      false,
    );

    // Gateway E2EE chunked download test for viewer vs excludedSubdirs
    const gateway = createRemoteGateway({
      store,
      aclStore,
      eventBus: createRemoteEventBus(),
      hostVersion: '0.1.25',
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input = {}) => {
        const handler = projects.handlers[action];
        if (!handler) return { ok: false, error: { code: 'ACTION_NOT_FOUND' } };
        try {
          return { ok: true, value: await handler(input) };
        } catch (err) {
          const e = err as { code?: string; details?: Data };
          return { ok: false, error: { code: e.code ?? 'APPLICATION_ERROR', details: e.details } };
        }
      },
    });

    const viewerDevice: RemoteDeviceContext = {
      deviceId: 'dev-viewer',
      deviceName: 'Viewer iPad',
      platform: 'ios',
      principalId: viewer.id,
      capabilities: new Set(['projects-v1', 'attachment-download-v1']),
    };

    // 1. pdfInfo succeeds on public PDF and returns FILE_NOT_FOUND on excludedSubdirs
    const pdfInfoOk = await gateway.dispatchInvoke(viewerDevice, 'projects.files.pdfInfo', {
      projectId: project.id,
      relPath: '04-Research/deck.pdf',
    });
    assert.equal(pdfInfoOk.ok, true);
    assert.equal((pdfInfoOk.value as { pageCount: number }).pageCount, 2);

    const pdfInfoHidden = await gateway.dispatchInvoke(viewerDevice, 'projects.files.pdfInfo', {
      projectId: project.id,
      relPath: '05-Private/secret.pdf',
    });
    assert.equal(pdfInfoHidden.ok, false);
    assert.equal(pdfInfoHidden.error?.code, 'FILE_NOT_FOUND');

    // 2. downloadInit + remote.transferPullChunk reconstructs exact PDF bytes and blocks excludedSubdirs
    const dlInit = await gateway.dispatchInvoke(viewerDevice, 'projects.files.downloadInit', {
      projectId: project.id,
      relPath: '04-Research/deck.pdf',
    });
    assert.equal(dlInit.ok, true);
    const initVal = dlInit.value as { transferId: string; totalChunks: number; sha256: string; bytes: number };
    assert.equal(initVal.bytes, pubBytes.byteLength);

    const pulledChunks: Buffer[] = [];
    for (let i = 0; i < initVal.totalChunks; i += 1) {
      const part = await gateway.dispatchInvoke(viewerDevice, 'remote.transferPullChunk', {
        transferId: initVal.transferId,
        index: i,
      });
      assert.equal(part.ok, true);
      pulledChunks.push(Buffer.from((part.value as { dataB64: string }).dataB64, 'base64'));
    }
    const combined = Buffer.concat(pulledChunks);
    assert.deepEqual(combined, pubBytes);
    assert.equal(createHash('sha256').update(combined).digest('hex'), initVal.sha256);

    const dlHidden = await gateway.dispatchInvoke(viewerDevice, 'projects.files.downloadInit', {
      projectId: project.id,
      relPath: '05-Private/secret.pdf',
    });
    assert.equal(dlHidden.ok, false);
    assert.equal(dlHidden.error?.code, 'FILE_NOT_FOUND');

    // 3. Local previewProtocol.registerProjectFile supports HTTP Range 206 streaming & excludedSubdirs
    const localHandlers = createHostLocalHandlers({
      root: dataRoot,
      store,
      domains: {},
      runs: { get: () => undefined },
      artifacts: {} as never,
      platform: {} as never,
      eventLoop: { percentile: () => 0, max: 0 },
    });

    const reg = (await localHandlers['previewProtocol.registerProjectFile']!({
      projectId: project.id,
      relPath: '04-Research/deck.pdf',
    })) as { id: string; url: string };
    assert.match(reg.url, /^tidehand-preview:\/\/asset\//);

    const rangeResp = await handlePreviewRequest(
      new Request(reg.url, { method: 'GET', headers: { Range: 'bytes=0-15' } }),
    );
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('Content-Type'), 'application/pdf');
    assert.equal(rangeResp.headers.get('Content-Range'), `bytes 0-15/${pubBytes.byteLength}`);
    const rangeBuf = Buffer.from(await rangeResp.arrayBuffer());
    assert.deepEqual(rangeBuf, pubBytes.subarray(0, 16));

    assert.throws(
      () =>
        localHandlers['previewProtocol.registerProjectFile']!({
          projectId: project.id,
          relPath: '05-Private/secret.pdf',
          excludedSubdirs: ['05-Private'],
        }),
      (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
    );
  } finally {
    clearPreviewEntries();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
