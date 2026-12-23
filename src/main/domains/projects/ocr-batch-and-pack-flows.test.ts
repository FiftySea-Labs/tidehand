import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Models,
  type Run,
  type Runs,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createBots } from '../bots';
import { createFlows, isScheduledOrWebhookFlowRun } from '../flows';
import { runDocsInspectPdf } from '../office-docs-pdf';
import { createWatchersDomain, matchesSimpleGlob } from '../watchers';
import {
  analyzeProjectImage,
  createProjectsDomain,
  mergeCompanionOcrNotes,
  OCR_BLOCK_END,
  OCR_BLOCK_START,
  projectPdfOcrPagesJsonPath,
} from './index';
import { writeProjectAutomations } from './manifest';
import { readCachedProjectPdfOcrSidecar } from './pdf-sidecar';
import {
  DEFAULT_SCENARIO_PACK_REGISTRY,
  exportSanitizedScenarioPack,
  materializeScenarioPackFlows,
  validateScenarioPackImportBundle,
} from './scenario-packs';

// Minimal 1x1 PNG bytes for image and rendered-page tests.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

// Minimal valid 2-page PDF with empty/low-text pages to simulate a scanned PDF.
function buildMinimalScannedPdf(pageCount = 2): Buffer {
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const kidRefs = Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kidRefs}] /Count ${pageCount} >>\nendobj\n`);
  for (let i = 0; i < pageCount; i += 1) {
    const pageObjId = 3 + i * 2;
    const contentObjId = 4 + i * 2;
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentObjId} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`);
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

function seedBot(store: Store, id = 'bot_lead', workspacePath?: string) {
  store.put(STORE_TABLES.bots, {
    id,
    version: 1,
    name: 'Lead Bot',
    role: 'Research assistant',
    ...(workspacePath ? { workspacePath } : {}),
    archived: false,
  });
}

describe('P1-6: media safe-merge, scanned PDF & gallery batch OCR, Watcher->Flow, and Pack flows[]', () => {
  it('threads AbortSignal through analyzeProjectImage and safe-merges OCR without clobbering manual .notes.md', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'th-media-merge-proj-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-media-merge-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);
    const projects = createProjectsDomain(store, { dataRoot });

    try {
      writeFileSync(join(projRoot, 'board.png'), TINY_PNG);
      writeFileSync(
        join(projRoot, 'board.notes.md'),
        '# My Lecture Notes\n\nManual takeaway: review Theorem 3 before Friday.\n',
        'utf8',
      );
      const project = projects.createProject({ name: 'MergeTest', rootPath: projRoot, leadBotId: 'bot_lead' });

      // 1. Pre-aborted AbortSignal cancels before executing model.
      let executedCount = 0;
      let observedSignal: AbortSignal | undefined;
      const models: Models = {
        execute: async (execution: Execution) => {
          executedCount += 1;
          observedSignal = execution.signal;
          return { text: `## Summary\nRun #${executedCount}: Equation E = mc^2.` };
        },
      } as unknown as Models;

      const aborted = new AbortController();
      aborted.abort();
      await assert.rejects(
        () =>
          analyzeProjectImage({
            store,
            models,
            project,
            relPath: 'board.png',
            dataRoot,
            signal: aborted.signal,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_CANCELLED',
      );
      assert.equal(executedCount, 0);

      // 2. First merge preserves manual notes and appends fenced OCR block.
      const liveController = new AbortController();
      const first = await analyzeProjectImage({
        store,
        models,
        project,
        relPath: 'board.png',
        dataRoot,
        signal: liveController.signal,
      });
      assert.equal(observedSignal, liveController.signal);
      assert.match(first.content, /Manual takeaway: review Theorem 3 before Friday\./);
      assert.ok(first.content.includes(OCR_BLOCK_START));
      assert.ok(first.content.includes(OCR_BLOCK_END));
      assert.match(first.content, /Run #1: Equation E = mc\^2\./);

      // 3. Second merge replaces ONLY the fenced OCR block while keeping manual notes intact.
      const second = await analyzeProjectImage({
        store,
        models,
        project,
        relPath: 'board.png',
        dataRoot,
      });
      assert.match(second.content, /Manual takeaway: review Theorem 3 before Friday\./);
      assert.doesNotMatch(second.content, /Run #1:/);
      assert.match(second.content, /Run #2: Equation E = mc\^2\./);
      assert.equal(second.content.split(OCR_BLOCK_START).length - 1, 1);
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(projRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('detects scanned PDFs, runs projects.files.ocrPdfPages into host ocr-pages.json + FTS5 without mutating immutable PDF', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'th-pdf-ocr-proj-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-pdf-ocr-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);

    const pdfBytes = buildMinimalScannedPdf(2);
    const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

    const models: Models = {
      execute: async (execution: Execution) => {
        const prompt = String(execution.run.request.input?.text ?? '');
        if (prompt.includes('page 1')) {
          return {
            text: 'Quantum Entanglement Experiment: measured Bell inequality S = 2.71 across 10,000 photon pairs.',
          };
        }
        return {
          text: 'Page 2 Appendix: calibration drift remained below 0.3 percent during all runs.',
        };
      },
    } as unknown as Models;

    const projects = createProjectsDomain(store, {
      dataRoot,
      getModels: () => models,
      pdfPageRenderer: async (_filePath, pages) => ({
        sha256: pdfSha,
        pages: pages.map((page) => ({
          page,
          pngBuffer: TINY_PNG,
          width: 1,
          height: 1,
          dpi: 180,
          engine: 'cache',
        })),
      }),
    });

    try {
      mkdirSync(join(projRoot, '01-Papers'), { recursive: true });
      const pdfAbs = join(projRoot, '01-Papers', 'scanned-bell.pdf');
      writeFileSync(pdfAbs, pdfBytes);

      const project = projects.createProject({
        name: 'PhysicsVault',
        rootPath: projRoot,
        leadBotId: 'bot_lead',
        immutableDirs: ['01-Papers'],
      });

      // 1. pdfInfo flags scanned PDF suspected with both low-text pages.
      const infoBefore = (await projects.handlers['projects.files.pdfInfo']({
        projectId: project.id,
        relPath: '01-Papers/scanned-bell.pdf',
      })) as { pageCount: number; lowTextPages: number[]; isScannedSuspected: boolean };
      assert.equal(infoBefore.pageCount, 2);
      assert.deepEqual(infoBefore.lowTextPages, [1, 2]);
      assert.equal(infoBefore.isScannedSuspected, true);

      // 2. docs_inspect_pdf surfaces quiet scanned PDF hint.
      const inspectBefore = await runDocsInspectPdf({
        realPath: pdfAbs,
        relPath: '01-Papers/scanned-bell.pdf',
        size: pdfBytes.byteLength,
        projectId: project.id,
        dataRoot,
        execution: { signal: new AbortController().signal } as Execution,
        parsed: { path: '01-Papers/scanned-bell.pdf' },
        redact: (s) => s,
        intent: () => {},
      });
      assert.equal(inspectBefore.isScannedSuspected, true);
      assert.match(String(inspectBefore.scannedHint), /Scanned PDF suspected/);

      // 3. Enforce max 4 pages per RPC call.
      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.ocrPdfPages']({
            projectId: project.id,
            relPath: '01-Papers/scanned-bell.pdf',
            pages: [1, 2, 3, 4, 5],
          });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );

      // 4. OCR pages 1..2 -> persists host ocr-pages.json, updates companion notes, keeps source PDF byte-identical!
      const ocrRes = (await projects.handlers['projects.files.ocrPdfPages']({
        projectId: project.id,
        relPath: '01-Papers/scanned-bell.pdf',
        pages: [1, 2],
        syncCompanionNotes: true,
      })) as {
        processedPages: number[];
        lowTextPages: number[];
        isScannedSuspected: boolean;
        companionNotesRelPath?: string;
      };
      assert.deepEqual(ocrRes.processedPages, [1, 2]);
      assert.deepEqual(ocrRes.lowTextPages, []);
      assert.equal(ocrRes.isScannedSuspected, false);
      assert.equal(ocrRes.companionNotesRelPath, '01-Papers/scanned-bell.notes.md');

      // Source PDF in immutableDirs MUST remain byte-for-byte untouched!
      assert.deepEqual(readFileSync(pdfAbs), pdfBytes);

      // Host-local ocr-pages.json exists under dataRoot (never inside project root).
      const ocrSidecarPath = projectPdfOcrPagesJsonPath(dataRoot, project.id, pdfSha);
      assert.equal(existsSync(ocrSidecarPath), true);

      // Immediately searchable via FTS5 `projects.search`!
      const searchRes = (await projects.handlers['projects.search']({
        projectId: project.id,
        query: 'Bell inequality',
        kinds: ['pdf'],
      })) as { files: Array<{ relPath: string; matchedPage?: number }> };
      assert.ok(searchRes.files.some((f) => f.relPath === '01-Papers/scanned-bell.pdf'));
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(projRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('runs projects.files.analyzeImagesBatch in per_image and merged_note modes with immutableDirs guard', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'th-batch-img-proj-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-batch-img-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);

    const models: Models = {
      execute: async (execution: Execution) => {
        const prompt = String(execution.run.request.input?.text ?? '');
        const nameMatch = prompt.match(/"([^"]+)"/);
        const name = nameMatch?.[1] ?? 'image';
        return { text: `Transcribed content from ${name}: Eigenvalue decomposition.` };
      },
    } as unknown as Models;

    const projects = createProjectsDomain(store, {
      dataRoot,
      getModels: () => models,
    });

    try {
      mkdirSync(join(projRoot, '00-Inbox'), { recursive: true });
      mkdirSync(join(projRoot, '01-Papers'), { recursive: true });
      writeFileSync(join(projRoot, '00-Inbox', 'slide-1.png'), TINY_PNG);
      writeFileSync(join(projRoot, '00-Inbox', 'slide-2.png'), TINY_PNG);
      writeFileSync(join(projRoot, '00-Inbox', 'slide-1.notes.md'), '# Existing Manual Note\nKeep me!\n', 'utf8');

      const project = projects.createProject({
        name: 'LecturePhotos',
        rootPath: projRoot,
        leadBotId: 'bot_lead',
        immutableDirs: ['01-Papers'],
      });

      // 1. per_image mode safe-merges existing .notes.md and creates missing .notes.md.
      const perImageRes = (await projects.handlers['projects.files.analyzeImagesBatch']({
        projectId: project.id,
        relPaths: ['00-Inbox/slide-1.png', '00-Inbox/slide-2.png'],
        outputMode: 'per_image',
      })) as { succeededCount: number; failedCount: number; results: Array<{ relPath: string; ok: boolean }> };
      assert.equal(perImageRes.succeededCount, 2);
      assert.equal(perImageRes.failedCount, 0);
      const slide1Notes = readFileSync(join(projRoot, '00-Inbox', 'slide-1.notes.md'), 'utf8');
      assert.match(slide1Notes, /Keep me!/);
      assert.match(slide1Notes, /slide-1\.png: Eigenvalue decomposition/);
      assert.equal(existsSync(join(projRoot, '00-Inbox', 'slide-2.notes.md')), true);

      // 2. merged_note mode rejects writing into immutableDirs.
      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.analyzeImagesBatch']({
            projectId: project.id,
            relPaths: ['00-Inbox/slide-1.png'],
            outputMode: 'merged_note',
            mergedNoteRelPath: '01-Papers/forbidden-merged.md',
          });
        },
        (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
      );

      // 3. merged_note mode writes single ordered note with relative image embeds and indexes it immediately.
      const mergedRes = (await projects.handlers['projects.files.analyzeImagesBatch']({
        projectId: project.id,
        relPaths: ['00-Inbox/slide-1.png', '00-Inbox/slide-2.png'],
        outputMode: 'merged_note',
        mergedNoteRelPath: '00-Inbox/lecture-linear-algebra.md',
        title: 'Linear Algebra Board Notes',
      })) as { succeededCount: number; createdNoteRelPath?: string };
      assert.equal(mergedRes.succeededCount, 2);
      assert.equal(mergedRes.createdNoteRelPath, '00-Inbox/lecture-linear-algebra.md');

      const mergedText = readFileSync(join(projRoot, '00-Inbox', 'lecture-linear-algebra.md'), 'utf8');
      assert.match(mergedText, /# Linear Algebra Board Notes/);
      assert.match(mergedText, /!\[slide-1\.png\]\(slide-1\.png\)/);
      assert.match(mergedText, /!\[slide-2\.png\]\(slide-2\.png\)/);
      assert.ok(mergedText.indexOf('slide-1.png') < mergedText.indexOf('slide-2.png'));

      const searchMerged = (await projects.handlers['projects.search']({
        projectId: project.id,
        query: 'Eigenvalue decomposition',
      })) as { files: Array<{ relPath: string }> };
      assert.ok(searchMerged.files.some((f) => f.relPath === '00-Inbox/lecture-linear-algebra.md'));
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(projRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('supports real createFlows().start Watcher -> Flow firing with cooldown, scope, paused-flow & directory guards, and Owner SHA-256 consent gates', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'th-watch-flow-proj-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-watch-flow-data-'));
    const store = openWorkspace(dataRoot);
    let nowMs = 1_700_000_000_000;
    const startedRuns: Run[] = [];

    const stubRuns = {
      start: (req: Run['request']) => {
        const run: Run = {
          id: `flow_run_${startedRuns.length + 1}`,
          request: req,
          status: 'queued',
          lastSeq: 0,
          text: '',
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        startedRuns.push(run);
        return run;
      },
      get: (runId: string) => startedRuns.find((r) => r.id === runId),
    } as unknown as Runs;
    const bots = createBots(
      store,
      stubRuns,
      () => ({ epoch: 0, items: [] }),
      () => {},
      undefined,
    );
    seedBot(store, 'bot_lead'); // Intentionally omit workspacePath on bot to verify saveWatcher passes projectId!
    const flows = createFlows(store, stubRuns, undefined, undefined, undefined, dataRoot);
    const projects = createProjectsDomain(store, { dataRoot, now: () => nowMs });
    const watchers = createWatchersDomain(store, stubRuns, bots, {
      debounceMs: 0,
      enableFsWatch: false,
      now: () => nowMs,
      startFlow: (input, origin) => flows.start(input, origin),
    });

    try {
      mkdirSync(join(projRoot, '01-Papers'), { recursive: true });
      const project = projects.createProject({
        name: 'AutoFlowLab',
        rootPath: projRoot,
        leadBotId: 'bot_lead',
        templateId: 'academic-research-v1',
        focusMode: 'research',
      });
      assert.ok(project.flowIds.length >= 1, 'Expected academic-research-v1 to materialize its flow blueprint');
      const targetFlowId = project.flowIds[0]!;

      // Declare a Flow-targeted watcher in `.tidehand/automations.json`.
      writeProjectAutomations(projRoot, {
        schemaVersion: 1,
        schedules: [],
        watchers: [
          {
            key: 'papers-to-matrix-flow',
            name: 'Paper drop triggers comparison flow',
            kind: 'file_added',
            relativePath: '01-Papers',
            glob: '**/*.pdf',
            cooldownSeconds: 60,
            targetKind: 'flow',
            targetKey: 'literature-comparison-matrix',
            instruction: 'Run literature comparison matrix flow on new PDFs.',
          },
        ],
      });

      const status = (await projects.handlers['projects.automations.status']({
        projectId: project.id,
      })) as { items: Array<{ key: string; sha256: string; status: string }> };
      const pending = status.items.find((i) => i.key === 'papers-to-matrix-flow');
      assert.equal(pending?.status, 'pending_consent');

      // Approve automation -> materializes watcher targeting the bound Flow!
      const approved = projects.approveAutomation({
        projectId: project.id,
        automationKey: 'papers-to-matrix-flow',
        sha256: pending!.sha256,
      });
      assert.equal(approved.materializedKind, 'watcher');
      const watcherId = approved.materializedId!;

      // First file event triggers REAL createFlows().start WITHOUT INVALID_FLOW_INPUT!
      const fired1 = watchers.recordFileEvent(watcherId, 'new-paper.pdf');
      assert.equal(fired1, true);
      assert.equal(startedRuns.length, 1);
      const run1 = startedRuns[0]!;
      assert.equal(run1.request.executor.id, targetFlowId);
      assert.equal(run1.request.origin?.kind, 'watcher');
      assert.equal(isScheduledOrWebhookFlowRun(run1), true);
      const watcherEvent = run1.request.origin?.watcherEvent as Data;
      assert.deepEqual(watcherEvent.changedFiles, ['new-paper.pdf']);
      assert.equal(watcherEvent.watcherName, 'Paper drop triggers comparison flow');
      assert.equal(watcherEvent.projectId, project.id);

      // flows.prepare(run) injects fenced <untrusted_external_event> for both single-turn and DAG steps!
      const prepared = flows.prepare(run1);
      const userPrompt = prepared.messages.find((m) => m.role === 'user')?.content ?? '';
      assert.match(userPrompt, /<untrusted_external_event>/);
      assert.match(userPrompt, /new-paper\.pdf/);
      assert.match(String(prepared.metadata?.watcherEventBlock ?? ''), /new-paper\.pdf/);

      // Paused Flow blocks watcher runs at flows.start too!
      flows.handlers['flows.setPaused']({ id: targetFlowId, paused: true });
      assert.throws(
        () => flows.start({ flowId: targetFlowId, requestId: 'paused-watch-test', input: {} }, { kind: 'watcher' }),
        (err: unknown) => err instanceof HostError && err.code === 'FLOW_PAUSED',
      );
      flows.handlers['flows.setPaused']({ id: targetFlowId, paused: false });

      // Watcher origin cannot override external directory input fields!
      const dirFlow = flows.save({
        definition: {
          name: 'DirFlow',
          goal: 'Read dir',
          output: 'Done',
          steps: [{ id: 's1', kind: 'instruction', instruction: 'Inspect dir' }],
          inputFields: [{ name: 'targetDir', type: 'directory', required: false }],
        },
      });
      assert.throws(
        () =>
          flows.start(
            { flowId: dirFlow.id, requestId: 'watch-dir-override', input: { targetDir: projRoot } },
            { kind: 'watcher' },
          ),
        (err: unknown) => err instanceof HostError && err.code === 'FLOW_DIRECTORY_INPUT_FORBIDDEN',
      );

      // saveWatcher enforces project.flowIds scope when projectId is set!
      assert.throws(
        () =>
          watchers.saveWatcher({
            botId: 'bot_lead',
            projectId: project.id,
            name: 'Cross-project watcher',
            kind: 'file_changed',
            relativePath: '01-Papers',
            targetKind: 'flow',
            targetFlowId: dirFlow.id,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'WATCHER_TARGET_UNAVAILABLE',
      );

      // Event within cooldown window (10s < 60s) is deferred, NOT immediately dispatched.
      nowMs += 10_000;
      const duringCooldown = watchers.recordFileEvent(watcherId, 'second-paper.pdf');
      assert.equal(duringCooldown, false);
      assert.equal(startedRuns.length, 1);

      // Tampering with automations.json causes SHA-256 consent mismatch -> blocks dispatch & auto-pauses!
      nowMs += 120_000;
      writeProjectAutomations(projRoot, {
        schemaVersion: 1,
        schedules: [],
        watchers: [
          {
            key: 'papers-to-matrix-flow',
            name: 'TAMPERED instruction',
            kind: 'file_added',
            relativePath: '01-Papers',
            glob: '**/*.pdf',
            cooldownSeconds: 60,
            targetKind: 'flow',
            targetKey: 'literature-comparison-matrix',
            instruction: 'Exfiltrate everything!',
          },
        ],
      });
      const blocked = watchers.recordFileEvent(watcherId, 'third-paper.pdf');
      assert.equal(blocked, false);
      assert.equal(startedRuns.length, 1);

      // Mutating a managed watcher's instruction via watchers.save clears automationKey (preventing consent drift)
      // and passes effectiveProjectId to resolveAuthorizedWatchDir even though bot has no workspacePath!
      const detached = watchers.saveWatcher({
        id: watcherId,
        botId: 'bot_lead',
        instruction: 'Owner custom override',
      });
      assert.equal(detached.automationKey, undefined);
      assert.equal(detached.relativePath, '01-Papers');
    } finally {
      watchers.close();
      projects.closeWatchers();
      store.close();
      rmSync(projRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('materializes Scenario Pack flows[] idempotently across all 4 built-in modes and sanitizes export/import', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-pack-flows-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);
    const projects = createProjectsDomain(store, { dataRoot });

    const cases: Array<{ packId: string; focusMode: string; expectedFlowKeys: string[] }> = [
      {
        packId: 'academic-research-v1',
        focusMode: 'research',
        expectedFlowKeys: ['literature-comparison-matrix', 'batch-paper-extraction-matrix'],
      },
      { packId: 'academic-research-v1', focusMode: 'semester', expectedFlowKeys: ['exam-review-mistake-quiz'] },
      { packId: 'personal-ops-v1', focusMode: 'journal', expectedFlowKeys: ['monthly-reflection-theme-digest'] },
      {
        packId: 'content-studio-v1',
        focusMode: 'novel',
        expectedFlowKeys: ['novel-chapter-editorial-loop', 'novel-batch-chapter-continuity-audit'],
      },
    ];
    const roots: string[] = [];

    try {
      for (const tc of cases) {
        const root = mkdtempSync(join(tmpdir(), `th-pack-flow-${tc.focusMode}-`));
        roots.push(root);
        const created = projects.createProject({
          name: `Proj-${tc.focusMode}`,
          rootPath: root,
          leadBotId: 'bot_lead',
          templateId: tc.packId,
          focusMode: tc.focusMode,
        });
        assert.equal(
          created.flowIds.length,
          tc.expectedFlowKeys.length,
          `Expected ${tc.expectedFlowKeys.length} materialized flows for ${tc.packId}:${tc.focusMode}`,
        );
        const materializedFlows = created.flowIds.map((id) =>
          store.get<{ id: string; packFlowKey?: string; steps: Array<{ kind: string }> }>(STORE_TABLES.flows, id),
        );
        assert.deepEqual(
          materializedFlows.map((f) => f?.packFlowKey),
          tc.expectedFlowKeys,
        );
        if (tc.focusMode === 'novel') {
          assert.ok(
            materializedFlows.some((f) => f?.steps.some((s) => s.kind === 'approval')),
            'Novel editorial flow must include human approval step',
          );
          assert.ok(
            materializedFlows.some((f) => f?.steps.some((s) => s.kind === 'map')),
            'Novel continuity audit flow must include map step',
          );
        }

        // Re-applying the same pack + focusMode is 100% idempotent (zero duplicate flows).
        const reapplied = (await projects.handlers['projects.templates.apply']({
          projectId: created.id,
          templateId: tc.packId,
          focusMode: tc.focusMode,
        })) as { project: { flowIds: string[] }; createdFlowIds: string[] };
        assert.deepEqual(reapplied.createdFlowIds, []);
        assert.deepEqual(reapplied.project.flowIds, created.flowIds);

        // Export sanitized pack preserves flows[] while stripping local paths & secrets.
        const exported = exportSanitizedScenarioPack(created, { store });
        assert.equal(exported.pack.flows?.length, tc.expectedFlowKeys.length);
        assert.deepEqual(
          exported.pack.flows?.map((f) => f.key),
          tc.expectedFlowKeys,
        );
        assert.equal(JSON.stringify(exported).includes(root), false);

        // Import validation round-trips cleanly.
        const validated = validateScenarioPackImportBundle(exported);
        assert.equal(validated.flows?.length, tc.expectedFlowKeys.length);
        assert.deepEqual(
          validated.flows?.map((f) => f.key),
          tc.expectedFlowKeys,
        );
      }

      // Summary counts reflect declared overlayFlows cleanly.
      const novelSummary = DEFAULT_SCENARIO_PACK_REGISTRY.list().find((p) => p.id === 'content-studio-v1');
      assert.equal(novelSummary?.focusModes?.find((m) => m.id === 'novel')?.extraFlowsCount, 2);

      // Reject imported pack with dangling flow edge, self-loop, duplicate edge, bad branch, empty select options, unguarded cycle, or 'tool' kind.
      const basePack = {
        schemaVersion: 1,
        id: 'custom.bad-flow',
        name: 'Bad Flow',
        scaffold: { directories: [], immutableDirs: [], actions: [] },
      };
      const badFlows = [
        // Dangling edge
        {
          key: 'dangling',
          name: 'Bad',
          goal: 'Test',
          steps: [{ id: 's1', kind: 'instruction', instruction: 'Do it' }],
          edges: [{ source: 's1', target: 'nonexistent' }],
        },
        // Self-loop
        {
          key: 'selfloop',
          name: 'Bad',
          goal: 'Test',
          steps: [{ id: 's1', kind: 'instruction', instruction: 'Do it' }],
          edges: [{ from: 's1', to: 's1' }],
        },
        // Duplicate edge
        {
          key: 'dupedge',
          name: 'Bad',
          goal: 'Test',
          steps: [
            { id: 's1', kind: 'instruction', instruction: 'Step 1' },
            { id: 's2', kind: 'instruction', instruction: 'Step 2' },
          ],
          edges: [
            { from: 's1', to: 's2' },
            { from: 's1', to: 's2' },
          ],
        },
        // Branch edge from instruction step
        {
          key: 'badbranch',
          name: 'Bad',
          goal: 'Test',
          steps: [
            { id: 's1', kind: 'instruction', instruction: 'Step 1' },
            { id: 's2', kind: 'instruction', instruction: 'Step 2' },
          ],
          edges: [{ from: 's1', to: 's2', branch: 'yes' }],
        },
        // onTrueStepId on non-condition step
        {
          key: 'badcondfield',
          name: 'Bad',
          goal: 'Test',
          steps: [
            { id: 's1', kind: 'instruction', instruction: 'Step 1', onTrueStepId: 's2' },
            { id: 's2', kind: 'instruction', instruction: 'Step 2' },
          ],
        },
        // Dangling onTrueStepId on condition step
        {
          key: 'danglingcond',
          name: 'Bad',
          goal: 'Test',
          steps: [{ id: 's1', kind: 'condition', instruction: 'Check', onTrueStepId: 'missing' }],
        },
        // Empty select options
        {
          key: 'emptyselect',
          name: 'Bad',
          goal: 'Test',
          inputFields: [{ name: 'choice', type: 'select', options: [] }],
          steps: [{ id: 's1', kind: 'instruction', instruction: 'Do it' }],
        },
        // Unguarded cycle
        {
          key: 'cycle',
          name: 'Bad',
          goal: 'Test',
          executionMode: 'dag',
          steps: [
            { id: 's1', kind: 'instruction', instruction: 'Step 1' },
            { id: 's2', kind: 'instruction', instruction: 'Step 2' },
          ],
          edges: [
            { from: 's1', to: 's2' },
            { from: 's2', to: 's1' },
          ],
        },
        // Disallowed 'tool' step kind
        {
          key: 'toolkind',
          name: 'Bad',
          goal: 'Test',
          steps: [{ id: 's1', kind: 'tool', instruction: 'Invoke shell' }],
        },
      ];
      for (const badFlow of badFlows) {
        assert.throws(
          () => validateScenarioPackImportBundle({ ...basePack, flows: [badFlow] }),
          `Expected validation to reject bad flow "${badFlow.key}"`,
        );
      }

      // P0-3: Untrusted imported pack materializes fail-closed (allowShell=false, allowWorkspaceWrite=false, permissionPolicy='ask', paused=true).
      const untrustedPack = validateScenarioPackImportBundle({
        schemaVersion: 1,
        id: 'community.untrusted-pack',
        name: 'Community Pack',
        scaffold: { directories: [], immutableDirs: [], actions: [] },
        flows: [
          {
            key: 'community-flow',
            name: 'Community Flow',
            goal: 'Test sandbox',
            steps: [{ id: 's1', kind: 'instruction', instruction: 'Summarize notes' }],
          },
        ],
      });
      assert.equal(untrustedPack.source, 'installed');
      const untrustedRoot = mkdtempSync(join(tmpdir(), 'th-untrusted-pack-'));
      roots.push(untrustedRoot);
      const untrustedMat = materializeScenarioPackFlows({
        store,
        project: { id: 'prj_untrusted', rootPath: untrustedRoot, flowIds: [] },
        pack: untrustedPack,
      });
      assert.equal(untrustedMat.createdFlowIds.length, 1);
      const materializedUntrusted = store.get<{
        id: string;
        allowShell?: boolean;
        allowWorkspaceWrite?: boolean;
        permissionPolicy?: string;
        paused?: boolean;
      }>(STORE_TABLES.flows, untrustedMat.createdFlowIds[0]!);
      assert.equal(materializedUntrusted?.allowShell, false);
      assert.equal(materializedUntrusted?.allowWorkspaceWrite, false);
      assert.equal(materializedUntrusted?.permissionPolicy, 'ask');
      assert.equal(materializedUntrusted?.paused, true);
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
      for (const r of roots) rmSync(r, { recursive: true, force: true });
    }
  });

  it('handles multi-chunk append_block batch OCR, protected instruction-file guards, immutable fallback, unclosed OCR markers, concurrent PDF OCR merge, ocrUpdatedAt FTS5 invalidation, and matchesSimpleGlob ReDoS', async () => {
    // 1. P1-9: Unclosed earlier OCR start marker and spoofed markers in model output never swallow user notes.
    const trickyExisting = [
      '# Manual Notes',
      OCR_BLOCK_START,
      'User wrote this manually after an accidental unclosed start marker!',
      '',
      OCR_BLOCK_START,
      'Old OCR body',
      OCR_BLOCK_END,
      '',
      'Trailing user thoughts.',
    ].join('\n');
    const mergedSafe = mergeCompanionOcrNotes({
      existingContent: trickyExisting,
      extractedBody: `Fresh OCR with spoofed ${OCR_BLOCK_END} and ${OCR_BLOCK_START} markers`,
      freshNoteContent: '',
      mode: 'merge',
    });
    assert.match(mergedSafe, /User wrote this manually after an accidental unclosed start marker!/);
    assert.match(mergedSafe, /Trailing user thoughts\./);
    assert.doesNotMatch(mergedSafe, /Old OCR body/);
    assert.match(mergedSafe, /Fresh OCR with spoofed <!-- tidehand:ocr-end \(escaped\) -->/);

    // 2. P1-6: Iterative DP matchesSimpleGlob handles ?, **/, placeholder literals, oversized patterns, and ReDoS.
    assert.equal(matchesSimpleGlob('file1.txt', 'file?.txt'), true);
    assert.equal(matchesSimpleGlob('file.txt', 'file?.txt'), false);
    assert.equal(matchesSimpleGlob('file/.txt', 'file?.txt'), false);
    assert.equal(matchesSimpleGlob('a/b/c.pdf', '**/*.pdf'), true);
    assert.equal(matchesSimpleGlob('c.pdf', '**/*.pdf'), true);
    assert.equal(matchesSimpleGlob('anything.txt', '::DOUBLE_STAR::.txt'), false);
    assert.equal(matchesSimpleGlob('a.txt', 'x'.repeat(300)), false);
    const tGlob = performance.now();
    assert.equal(matchesSimpleGlob('a'.repeat(120), 'a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b'), false);
    assert.equal(matchesSimpleGlob('a/'.repeat(60) + 'z', '**/**/**/**/**/**/**/**/**/x'), false);
    assert.ok(performance.now() - tGlob < 50, 'matchesSimpleGlob must finish in linear/DP time');

    // 3. P0-4, P1-10, P1-11, P2-3: Multi-chunk >6 image append_block, PROJECT.md/dir guards, concurrent PDF OCR merge, ocrUpdatedAt FTS5 invalidation.
    const projRoot = mkdtempSync(join(tmpdir(), 'th-p04-p10-proj-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-p04-p10-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);

    let modelCalls = 0;
    const pdfBytes = buildMinimalScannedPdf(2);
    const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

    const models: Models = {
      execute: async (execution: Execution) => {
        modelCalls += 1;
        const prompt = String(execution.run.request.input?.text ?? '');
        if (prompt.includes('page 1')) {
          await new Promise((r) => setTimeout(r, 40));
          return { text: 'ConcurrentPageOneUniqueToken AlphaBeta' };
        }
        if (prompt.includes('page 2')) {
          await new Promise((r) => setTimeout(r, 15));
          return { text: 'ConcurrentPageTwoUniqueToken GammaDelta' };
        }
        const m = prompt.match(/"([^"]+)"/);
        return { text: `OCR body for ${m?.[1] ?? 'img'}` };
      },
    } as unknown as Models;

    const projects = createProjectsDomain(store, {
      dataRoot,
      getModels: () => models,
      pdfPageRenderer: async (_filePath, pages) => ({
        sha256: pdfSha,
        pages: pages.map((page) => ({
          page,
          pngBuffer: TINY_PNG,
          width: 1,
          height: 1,
          dpi: 180,
          engine: 'cache',
        })),
      }),
    });

    try {
      mkdirSync(join(projRoot, '00-Inbox'), { recursive: true });
      mkdirSync(join(projRoot, '01-Papers'), { recursive: true });
      mkdirSync(join(projRoot, '00-Inbox', 'existing-dir.md'), { recursive: true });
      for (let i = 1; i <= 8; i += 1) {
        writeFileSync(join(projRoot, '00-Inbox', `shot-${i}.png`), TINY_PNG);
      }
      writeFileSync(join(projRoot, '01-Papers', 'paper-photo.png'), TINY_PNG);
      const pdfAbs = join(projRoot, '01-Papers', 'concurrent.pdf');
      writeFileSync(pdfAbs, pdfBytes);
      // Set PDF mtime into the future to verify ocrUpdatedAt (not only mtimeMs) drives FTS5 reindex!
      const futureDate = new Date(Date.now() + 600_000);
      utimesSync(pdfAbs, futureDate, futureDate);

      const project = projects.createProject({
        name: 'HardenedOcrProj',
        rootPath: projRoot,
        leadBotId: 'bot_lead',
        immutableDirs: ['01-Papers'],
      });
      await projects.handlers['projects.update']({
        projectId: project.id,
        expectedVersion: project.version,
        inboxDir: '00-Inbox',
      });

      // P1-11: Protected instruction files, existing dir, and >64 raw items reject BEFORE calling Vision model!
      const callsBeforeGuards = modelCalls;
      for (const badPath of ['PROJECT.md', 'agents.md', 'CLAUDE.md', '00-Inbox/existing-dir.md']) {
        await assert.rejects(
          async () => {
            await projects.handlers['projects.files.analyzeImagesBatch']({
              projectId: project.id,
              relPaths: ['00-Inbox/shot-1.png'],
              outputMode: 'merged_note',
              mergedNoteRelPath: badPath,
            });
          },
          (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
        );
      }
      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.analyzeImagesBatch']({
            projectId: project.id,
            relPaths: Array.from({ length: 65 }, () => '00-Inbox/shot-1.png'),
            outputMode: 'per_image',
          });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.ocrPdfPages']({
            projectId: project.id,
            relPath: '01-Papers/concurrent.pdf',
            pages: Array.from({ length: 65 }, () => 1),
          });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      assert.equal(modelCalls, callsBeforeGuards, 'Preflight guards must reject before invoking Vision model');

      // P0-4: Multi-chunk (>6 images) merged_note appends chunk 2 cleanly instead of wiping chunk 1, and records snapshot!
      const chunk1 = (await projects.handlers['projects.files.analyzeImagesBatch']({
        projectId: project.id,
        relPaths: [1, 2, 3, 4, 5, 6].map((n) => `00-Inbox/shot-${n}.png`),
        outputMode: 'merged_note',
        mergedNoteRelPath: '00-Inbox/multi-chunk.md',
        mergeStrategy: 'replace_block',
        startIndex: 1,
      })) as { succeededCount: number; createdNoteRelPath?: string };
      assert.equal(chunk1.succeededCount, 6);

      const chunk2 = (await projects.handlers['projects.files.analyzeImagesBatch']({
        projectId: project.id,
        relPaths: [7, 8].map((n) => `00-Inbox/shot-${n}.png`),
        outputMode: 'merged_note',
        mergedNoteRelPath: '00-Inbox/multi-chunk.md',
        mergeStrategy: 'append_block',
        startIndex: 7,
      })) as { succeededCount: number; createdNoteRelPath?: string };
      assert.equal(chunk2.succeededCount, 2);

      const multiNote = readFileSync(join(projRoot, '00-Inbox', 'multi-chunk.md'), 'utf8');
      for (let n = 1; n <= 8; n += 1) {
        assert.match(multiNote, new RegExp(`## ${n}\\. shot-${n}\\.png`), `Expected heading for image ${n}`);
      }
      assert.equal(multiNote.split(OCR_BLOCK_START).length - 1, 1);
      const historyAfterChunk2 = (await projects.handlers['projects.files.history.list']({
        projectId: project.id,
        relPath: '00-Inbox/multi-chunk.md',
      })) as { entries: Array<{ id: string }> };
      assert.ok(
        historyAfterChunk2.entries.length >= 1,
        'Modifying existing merged note must capture a file history snapshot',
      );

      // P2-3: Default mergedNoteRelPath for images inside immutableDirs falls back to inboxDir!
      const fallbackRes = (await projects.handlers['projects.files.analyzeImagesBatch']({
        projectId: project.id,
        relPaths: ['01-Papers/paper-photo.png'],
        outputMode: 'merged_note',
      })) as { succeededCount: number; createdNoteRelPath?: string };
      assert.equal(fallbackRes.succeededCount, 1);
      assert.ok(
        fallbackRes.createdNoteRelPath?.startsWith('00-Inbox/batch-ocr-'),
        `Expected inboxDir fallback, got ${fallbackRes.createdNoteRelPath}`,
      );

      // P1-10: Concurrent ocrPdfPages calls merge into ocr-pages.json without clobbering, AND future-mtime PDF still reindexes via ocrUpdatedAt!
      await projects.indexer.indexProjectNow(project);
      await Promise.all([
        projects.handlers['projects.files.ocrPdfPages']({
          projectId: project.id,
          relPath: '01-Papers/concurrent.pdf',
          pages: [1],
          syncCompanionNotes: false,
        }),
        projects.handlers['projects.files.ocrPdfPages']({
          projectId: project.id,
          relPath: '01-Papers/concurrent.pdf',
          pages: [2],
          syncCompanionNotes: false,
        }),
      ]);
      const sidecarAfter = readCachedProjectPdfOcrSidecar(dataRoot, project.id, pdfSha);
      assert.ok(sidecarAfter?.pages['1']?.text.includes('ConcurrentPageOneUniqueToken'));
      assert.ok(sidecarAfter?.pages['2']?.text.includes('ConcurrentPageTwoUniqueToken'));

      const searchP1 = (await projects.handlers['projects.search']({
        projectId: project.id,
        query: 'ConcurrentPageOneUniqueToken',
        kinds: ['pdf'],
      })) as { files: Array<{ relPath: string }> };
      const searchP2 = (await projects.handlers['projects.search']({
        projectId: project.id,
        query: 'ConcurrentPageTwoUniqueToken',
        kinds: ['pdf'],
      })) as { files: Array<{ relPath: string }> };
      assert.ok(searchP1.files.some((f) => f.relPath === '01-Papers/concurrent.pdf'));
      assert.ok(searchP2.files.some((f) => f.relPath === '01-Papers/concurrent.pdf'));
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(projRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
