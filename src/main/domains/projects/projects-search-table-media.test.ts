import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodePcm16ToWav } from '../../../shared/dictation';
import type { Execution, Models } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createGlobalSearch } from '../global-search';
import {
  createProjectsDomain,
  decodeAudioToPcm16Mono16k,
  executeProjectSearchTool,
  getPdfParsedSidecarPath,
  parseMarkdownFrontmatter,
  parseMarkdownFrontmatterFull,
  patchMarkdownFrontmatter,
  writeProjectManifest,
} from './index';

function withTempDirs(fn: (dirs: { dataDir: string; projectDir: string }) => Promise<void> | void) {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), 'tidehand-prj-w3a-'));
    const dataDir = join(base, 'data');
    const projectDir = join(base, 'project');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    try {
      await fn({ dataDir, projectDir });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };
}

function collectAllFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

// Tiny valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test(
  'FTS5 Migration 16: indexes project files, PDF sidecars, 1-2 char CJK fallback, excludedSubdirs, global search, and project_search tool with zero SQLite pollution in user folder',
  withTempDirs(async ({ dataDir, projectDir }) => {
    const store = openWorkspace(dataDir);
    try {
      store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Lead Research BOT', archived: false });
      const aclStore = createRemoteAclStore(store);
      const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore, indexerDebounceMs: 10 });

      writeFileSync(
        join(projectDir, 'thesis.md'),
        [
          '---',
          'title: Semiconductor Supply Thesis',
          'tags:',
          '  - NVDA',
          '  - AI',
          '---',
          '',
          'Blackwell rack yield improved sharply in Q4. 光刻机产能持续扩张。',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(join(projectDir, 'metrics.csv'), 'Ticker,Margin,Note\nNVDA,75.2,Datacenter leader\n', 'utf8');
      mkdirSync(join(projectDir, '05-Private'), { recursive: true });
      writeFileSync(
        join(projectDir, '05-Private', 'tax.md'),
        '# Tax Ledger\nConfidential offshore dividend schedule 绝密分红.\n',
        'utf8',
      );

      // Synthetic PDF + host-local parsed sidecar `dataRoot/projects/<id>/parsed/<sha256>/pages.json`
      const fakePdfBytes = Buffer.from('%PDF-1.4\n% synthetic test pdf\n', 'utf8');
      writeFileSync(join(projectDir, 'Q4-Filing.pdf'), fakePdfBytes);
      const pdfSha = createHash('sha256').update(fakePdfBytes).digest('hex');

      const created = (await projects.handlers['projects.create']({
        name: 'Equity Research',
        rootPath: projectDir,
        leadBotId: 'bot-lead',
      })) as { project: { id: string } };
      const projectId = created.project.id;

      const sidecarPath = getPdfParsedSidecarPath(dataDir, projectId, pdfSha);
      mkdirSync(join(sidecarPath, '..'), { recursive: true });
      writeFileSync(
        sidecarPath,
        JSON.stringify({
          version: 1,
          sha256: pdfSha,
          pageCount: 2,
          pages: [
            { page: 1, text: 'Cover page overview' },
            { page: 2, text: 'Gross margin guidance reached 75 percent on CoWoS packaging ramp.' },
          ],
        }),
        'utf8',
      );

      // Save non-owner principal with project read grant + excludedSubdirs: ['05-Private']
      const member = aclStore.savePrincipal({
        displayName: 'Analyst Guest',
        preset: 'viewer',
        projects: {
          defaultMode: 'none',
          grants: { [projectId]: 'view_only' },
          scopes: { [projectId]: { excludedSubdirs: ['05-Private'], conversationMode: 'isolated' } },
        },
      });
      const memberOrigin = { principalId: member.id, source: 'remote', deviceId: 'dev-1' };

      // 1. 3+ char trigram search hits Markdown + PDF sidecar with exact page number!
      const pdfSearch = (await projects.handlers['projects.search']({
        projectId,
        query: 'CoWoS packaging',
      })) as { hits: Array<{ relPath: string; page?: number; snippet: string }> };
      assert.equal(pdfSearch.hits.length, 1);
      assert.equal(pdfSearch.hits[0]?.relPath, 'Q4-Filing.pdf');
      assert.equal(pdfSearch.hits[0]?.page, 2);

      // 2. 1-2 char CJK short query fallback (`光刻`) works cleanly via instr(lower(...))
      const shortCjk = (await projects.handlers['projects.search']({
        projectId,
        query: '光刻',
      })) as { hits: Array<{ relPath: string; snippet: string }> };
      assert.ok(shortCjk.hits.some((h) => h.relPath === 'thesis.md'));

      // 3. Owner sees private folder, non-owner NEVER sees excludedSubdirs in projects.search or search.global!
      const ownerPrivate = (await projects.handlers['projects.search']({
        projectId,
        query: 'Confidential offshore',
      })) as { hits: Array<{ relPath: string }> };
      assert.equal(ownerPrivate.hits.length, 1);
      assert.equal(ownerPrivate.hits[0]?.relPath, '05-Private/tax.md');

      const memberPrivate = (await projects.handlers['projects.search']({
        projectId,
        query: 'Confidential offshore',
        origin: memberOrigin,
      })) as { hits: Array<{ relPath: string }> };
      assert.equal(memberPrivate.hits.length, 0);

      const globalSearch = createGlobalSearch(store, aclStore);
      const ownerGlobal = (await globalSearch.handlers['search.global']({
        query: 'Confidential offshore',
      })) as { items: Array<{ kind: string; relPath?: string }> };
      assert.ok(ownerGlobal.items.some((i) => i.kind === 'project_file' && i.relPath === '05-Private/tax.md'));

      const memberGlobal = (await globalSearch.handlers['search.global']({
        query: 'Confidential offshore',
        principalId: member.id,
      })) as { items: Array<{ kind: string; relPath?: string }> };
      assert.equal(
        memberGlobal.items.some((i) => i.kind === 'project_file' && i.relPath === '05-Private/tax.md'),
        false,
      );

      const memberVisibleGlobal = (await globalSearch.handlers['search.global']({
        query: 'Blackwell rack',
        principalId: member.id,
      })) as { items: Array<{ kind: string; relPath?: string }> };
      assert.ok(memberVisibleGlobal.items.some((i) => i.kind === 'project_file' && i.relPath === 'thesis.md'));

      // 4. Agent tool `project_search` enforces excludedSubdirs for non-owner runs
      const toolOut = (await executeProjectSearchTool({
        store,
        execution: {
          run: {
            id: 'run-search-1',
            request: {
              requestId: 'req-1',
              trigger: 'bot_message',
              executor: { kind: 'bot', id: 'bot-lead' },
              target: {},
              input: { text: 'search' },
              origin: { principalId: member.id },
            },
            status: 'running',
            lastSeq: 0,
            text: '',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          prepared: { messages: [], sessionMode: 'new_ephemeral', metadata: { projectId } },
        } as unknown as Execution,
        ctx: {
          principalPolicy: aclStore.resolvePolicy(member.id),
          nonOwnerRun: true,
        } as unknown as Parameters<typeof executeProjectSearchTool>[0]['ctx'],
        input: { query: 'Confidential offshore' },
        intent: () => {},
        indexer: projects.indexer,
      })) as { hits: unknown[] };
      assert.equal(toolOut.hits.length, 0);

      // 5. Verify ZERO SQLite / DB files ever written into the user's project folder!
      const userFiles = collectAllFilesRecursive(projectDir);
      assert.equal(
        userFiles.some((f) => /\.sqlite/i.test(f) || f.endsWith('.db')),
        false,
        'User project folder must never contain SQLite index files',
      );

      // 6. Deleting project cleans up project_file_index & project_files_fts cleanly
      await projects.handlers['projects.delete']({ projectId });
      assert.equal(store.searchProjectFilesFts!({ projectId, query: 'Blackwell' }).length, 0);
      projects.closeWatchers();
    } finally {
      store.close();
    }
  }),
);

test(
  'Frontmatter: parses multi-line YAML lists/types and patches while preserving comments, order, EOL, nested blocks & expectedSha256 lock',
  withTempDirs(async ({ dataDir, projectDir }) => {
    const sample = [
      '---',
      '# Leading analyst comment',
      'title: "NVDA: Q4 Deep Dive"',
      'status: tracking',
      'conviction: 4',
      'active: true',
      'reviewed: 2026-12-19',
      'empty_note: null',
      'tags:',
      '  - NVDA',
      '  - "AI, Chips"',
      'nested:',
      '  owner: alice',
      '  tier: 1',
      '---',
      '',
      '# Body Heading',
      'Untouched body paragraph.',
    ].join('\r\n');

    const full = parseMarkdownFrontmatterFull(sample);
    assert.ok(full);
    assert.equal(full.title, 'NVDA: Q4 Deep Dive');
    assert.equal(full.conviction, 4);
    assert.equal(full.active, true);
    assert.equal(full.reviewed, '2026-12-19');
    assert.equal(full.empty_note, null);
    assert.deepEqual(full.tags, ['NVDA', 'AI, Chips']);

    const compat = parseMarkdownFrontmatter(sample);
    assert.ok(compat);
    assert.equal('empty_note' in compat, false);

    // Format-preserving patch: update `status`, `tags`, add `targetPrice`, preserve CRLF, comments, order, nested block
    const patched = patchMarkdownFrontmatter(sample, {
      status: 'high-conviction',
      tags: ['NVDA', 'Blackwell'],
      targetPrice: 185,
    });
    assert.ok(patched.includes('\r\n'), 'Must preserve original CRLF line endings');
    assert.ok(patched.includes('# Leading analyst comment'), 'Must preserve comments');
    assert.ok(patched.includes('nested:\r\n  owner: alice\r\n  tier: 1'), 'Must preserve untouched nested YAML');
    assert.ok(patched.indexOf('status: high-conviction') < patched.indexOf('conviction: 4'), 'Must preserve key order');
    assert.ok(patched.includes('tags:\r\n  - NVDA\r\n  - Blackwell'), 'Must preserve multi-line list style');
    assert.ok(patched.includes('targetPrice: 185'));
    assert.ok(patched.endsWith('# Body Heading\r\nUntouched body paragraph.'));

    // Prepending frontmatter cleanly when file has none
    const plain = '# Plain Doc\nHello world.\n';
    const withFm = patchMarkdownFrontmatter(plain, { status: 'draft', priority: 2 });
    assert.ok(withFm.startsWith('---\nstatus: draft\npriority: 2\n---\n\n# Plain Doc\n'));

    // End-to-end RPC `projects.files.patchFrontmatter` with optimistic concurrency lock
    const store = openWorkspace(dataDir);
    try {
      store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Lead', archived: false });
      const projects = createProjectsDomain(store, { dataRoot: dataDir });
      const docPath = join(projectDir, 'nvda.md');
      writeFileSync(docPath, sample, 'utf8');
      const created = (await projects.handlers['projects.create']({
        name: 'Table Test',
        rootPath: projectDir,
        leadBotId: 'bot-1',
      })) as { project: { id: string } };
      const projectId = created.project.id;

      const listRes = (await projects.handlers['projects.files.listDir']({
        projectId,
        includeFrontmatter: true,
      })) as { entries: Array<{ relPath: string; sha256?: string }> };
      const entry = listRes.entries.find((e) => e.relPath === 'nvda.md');
      assert.ok(entry?.sha256, 'listDir with includeFrontmatter must supply sha256 for optimistic locking');

      const patchRes = (await projects.handlers['projects.files.patchFrontmatter']({
        projectId,
        relPath: 'nvda.md',
        patch: { status: 'bought', conviction: 5 },
        expectedSha256: entry.sha256,
      })) as { sha256: string; frontmatter?: Record<string, unknown> };
      assert.equal(patchRes.frontmatter?.status, 'bought');
      assert.equal(patchRes.frontmatter?.conviction, 5);
      assert.notEqual(patchRes.sha256, entry.sha256);

      // Re-using stale expectedSha256 must fail with FILE_CONFLICT
      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.patchFrontmatter']({
            projectId,
            relPath: 'nvda.md',
            patch: { status: 'stale' },
            expectedSha256: entry.sha256,
          });
        },
        (err: { code?: string }) => err.code === 'FILE_CONFLICT',
      );
      projects.closeWatchers();
    } finally {
      store.close();
    }
  }),
);

test(
  'Gallery thumbnails, Vision OCR companion notes (immutableDirs exempt), and long WAV audio transcription with [mm:ss] timestamps',
  withTempDirs(async ({ dataDir, projectDir }) => {
    const store = openWorkspace(dataDir);
    try {
      store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Lead', archived: false });
      mkdirSync(join(projectDir, '01-Sources'), { recursive: true });
      mkdirSync(join(projectDir, '05-Private'), { recursive: true });
      writeFileSync(join(projectDir, '01-Sources', 'chart.png'), TINY_PNG);
      writeFileSync(join(projectDir, '05-Private', 'secret.png'), TINY_PNG);

      // Build a 32-second 16kHz mono PCM16 WAV (exceeds 28s so planDecodeSegments splits into 2 chunks!)
      const sampleRate = 16_000;
      const totalSeconds = 32;
      const pcm = new Int16Array(sampleRate * totalSeconds);
      // Put speech-like signal everywhere except quiet pause at 22s..23s
      for (let i = 0; i < pcm.length; i++) {
        const sec = i / sampleRate;
        pcm[i] = sec >= 22 && sec <= 23 ? 0 : Math.round(Math.sin(i * 0.08) * 6000);
      }
      const wavBytes = encodePcm16ToWav(new Uint8Array(pcm.buffer), sampleRate);
      writeFileSync(join(projectDir, '01-Sources', 'earnings-call.wav'), wavBytes);

      let visionCalls = 0;
      const mockModels = {
        handlers: {},
        async execute(execution: Execution) {
          visionCalls += 1;
          assert.equal(execution.prepared.metadata?.hasImages, true);
          return {
            text: '## Summary\nRevenue grew 42% YoY.\n\n## Extracted Text (OCR)\nFY26 Revenue $38.4B',
          };
        },
      } as unknown as Models;

      let localAsrChunks = 0;
      const aclStore = createRemoteAclStore(store);
      const projects = createProjectsDomain(store, {
        dataRoot: dataDir,
        aclStore,
        getModels: () => mockModels,
        localAudioRunner: async () => {
          localAsrChunks += 1;
          return localAsrChunks === 1
            ? 'Welcome to the Q4 earnings conference call.'
            : 'Guidance for next quarter exceeds consensus.';
        },
      });

      const created = (await projects.handlers['projects.create']({
        name: 'Media Research',
        rootPath: projectDir,
        leadBotId: 'bot-1',
      })) as { project: { id: string } };
      const projectId = created.project.id;

      // Mark `01-Sources` as immutableDirs so we verify companion `*.notes.md` exemption!
      writeProjectManifest(projectDir, { schemaVersion: 1, immutableDirs: ['01-Sources'] });

      const member = aclStore.savePrincipal({
        displayName: 'Collaborator',
        preset: 'custom',
        projects: {
          defaultMode: 'none',
          grants: { [projectId]: 'collaborate' },
          scopes: { [projectId]: { excludedSubdirs: ['05-Private'], conversationMode: 'isolated' } },
        },
      });
      const memberOrigin = { principalId: member.id, source: 'remote', deviceId: 'dev-2' };

      // 1. Thumbnail RPC returns bounded dataUrl and blocks excludedSubdirs
      const thumbRes = (await projects.handlers['projects.files.thumb']({
        projectId,
        relPath: '01-Sources/chart.png',
        origin: memberOrigin,
      })) as { dataUrl: string; bytes: number };
      assert.ok(thumbRes.dataUrl.startsWith('data:image/'));
      assert.ok(thumbRes.bytes <= 48 * 1024);

      await assert.rejects(
        async () => {
          await projects.handlers['projects.files.thumb']({
            projectId,
            relPath: '05-Private/secret.png',
            origin: memberOrigin,
          });
        },
        (err: { code?: string }) => err.code === 'FILE_NOT_FOUND',
      );

      // 2. Vision OCR writes companion `chart.notes.md` inside `immutableDirs` and indexes into FTS5!
      const ocrRes = (await projects.handlers['projects.files.analyzeImage']({
        projectId,
        relPath: '01-Sources/chart.png',
        origin: memberOrigin,
      })) as { companionNotesRelPath: string; content: string };
      assert.equal(visionCalls, 1);
      assert.equal(ocrRes.companionNotesRelPath, '01-Sources/chart.notes.md');
      assert.ok(existsSync(join(projectDir, '01-Sources', 'chart.notes.md')));
      assert.ok(ocrRes.content.includes('FY26 Revenue $38.4B'));

      const ocrSearch = (await projects.handlers['projects.search']({
        projectId,
        query: 'FY26 Revenue',
      })) as { hits: Array<{ relPath: string }> };
      assert.ok(
        ocrSearch.hits.some((h) => h.relPath === '01-Sources/chart.png' || h.relPath === '01-Sources/chart.notes.md'),
      );

      // 3. Long WAV audio transcription splits into >= 2 segments, writes `[mm:ss]` companion notes inside `immutableDirs`!
      const audioRes = (await projects.handlers['projects.files.transcribeAudio']({
        projectId,
        relPath: '01-Sources/earnings-call.wav',
        mode: 'local',
        origin: memberOrigin,
      })) as { companionNotesRelPath: string; segmentCount: number; content: string; durationSeconds: number };
      assert.ok(localAsrChunks >= 2, `Expected >= 2 RMS segments for 32s audio, got ${localAsrChunks}`);
      assert.equal(audioRes.segmentCount, localAsrChunks);
      assert.equal(audioRes.companionNotesRelPath, '01-Sources/earnings-call.notes.md');
      assert.ok(audioRes.content.includes('- [00:00] Welcome to the Q4 earnings conference call.'));
      assert.ok(/- \[00:\d{2}\] Guidance for next quarter exceeds consensus\./.test(audioRes.content));
      assert.ok(readFileSync(join(projectDir, '01-Sources', 'earnings-call.notes.md'), 'utf8').includes('[00:00]'));

      // Verify transcript immediately indexed in FTS5
      const audioSearch = (await projects.handlers['projects.search']({
        projectId,
        query: 'exceeds consensus',
      })) as { hits: Array<{ relPath: string }> };
      assert.ok(
        audioSearch.hits.some(
          (h) => h.relPath === '01-Sources/earnings-call.wav' || h.relPath === '01-Sources/earnings-call.notes.md',
        ),
      );

      // 4. Compressed container without ffmpeg/afconvert fails with clean AUDIO_DECODER_UNAVAILABLE error
      const fakeMp3 = join(projectDir, '01-Sources', 'clip.mp3');
      writeFileSync(fakeMp3, Buffer.from('ID3fake'));
      await assert.rejects(
        () => decodeAudioToPcm16Mono16k(fakeMp3, { ffmpegBin: null, afconvertBin: null }),
        (err: { code?: string }) => err.code === 'AUDIO_DECODER_UNAVAILABLE',
      );

      // Confirm zero cache/SQLite files inside user project folder
      const userFiles = collectAllFilesRecursive(projectDir);
      assert.equal(
        userFiles.some((f) => /\.sqlite/i.test(f) || f.includes('thumbs')),
        false,
      );
      projects.closeWatchers();
    } finally {
      store.close();
    }
  }),
);
