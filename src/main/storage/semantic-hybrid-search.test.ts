import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inferWatchedScopes } from '../../renderer/app/query-stabilizer';
import type { Execution, PreparedRun, Run, Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createBots } from '../domains/bots';
import { searchBotSessionHistory, searchBotSessionHistoryHybrid } from '../domains/bots/session-history';
import { createGlobalSearch } from '../domains/global-search';
import { createMemory } from '../domains/memory';
import { createProjectsDomain } from '../domains/projects';
import { executeProjectSearchTool } from '../domains/projects/search-tool';
import {
  chunkTextForEmbedding,
  createSemanticIndexer,
  createSemanticRetrievalSubsystem,
  scrubTextForEmbedding,
} from '../domains/semantic-indexer';
import {
  executeMemoryOrHistoryTool,
  MEMORY_SEARCH_SPEC,
  SESSION_HISTORY_SEARCH_SPEC,
} from '../domains/tools/memory-tools';
import { createSecretRedactionRegistry } from '../domains/vault-redaction-registry';
import {
  computeEmbeddingModelFingerprint,
  discoverEmbeddingProviders,
  EMBEDDING_CUSTOM_SECRET_ID,
  MAX_EMBEDDING_DIMS,
  requestEmbeddingsBatch,
} from '../models/embeddings';
import type { Secrets } from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { createManualBackup, restoreFromBackup } from './backup';
import { collectWorkspaceDbStats } from './db-stats';
import { fuseReciprocalRank } from './hybrid-rank';
import { CURRENT_SCHEMA_VERSION, openWorkspace } from './sqlite';
import { cosineDotInt8, getVectorBackendForStore, MIN_COSINE_SIMILARITY, quantizeUnitInt8 } from './vector-store';

function createMemorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
    async remove(id: string) {
      map.delete(id);
    },
  };
}

function makeStubRuns(): Runs {
  return {
    start: () => {
      throw new Error('stub');
    },
    cancel: () => {
      throw new Error('stub');
    },
    get: () => undefined,
    events: () => [],
    wait: async () => {
      throw new Error('stub');
    },
  };
}

/**
 * Deterministic semantic concept encoder for offline tests:
 * maps bilingual synonyms & domain concepts into orthogonal unit directions
 * so cross-language queries achieve > 0.90 cosine similarity while unrelated text scores ~0.
 */
function conceptVectorForText(raw: string): number[] {
  const lower = raw.toLowerCase();
  const v = [0, 0, 0, 0, 0, 0, 0, 0];
  // Dim 0: sparse flash attention / KV cache / 显存优化 / 稀疏注意力
  if (/sparse|flash attention|kv cache|显存优化|稀疏注意力/.test(lower)) v[0] = 1;
  // Dim 1: low mood / burnout / 泄了气的皮球 / 情绪低谷 / 没动力
  if (/泄了气的皮球|什么都不想干|情绪低谷|没动力|burnout|exhausted/.test(lower)) v[1] = 1;
  // Dim 2: snow night betrayal / 雪夜背叛 / winter ambush
  if (/雪夜背叛|大雪纷飞|背刺|snowy night|betrayal/.test(lower)) v[2] = 1;
  // Dim 3: coffee / espresso / 浓缩咖啡
  if (/coffee|espresso|浓缩咖啡|拿铁/.test(lower)) v[3] = 1;
  // Dim 4: kubernetes / cluster / 容器编排
  if (/kubernetes|cluster|容器编排|pod/.test(lower)) v[4] = 1;
  // Dim 5: secret redaction verification
  if (/redacted|api key|credential|token/.test(lower)) v[5] = 1;
  // Fallback stable small signal so connectivity checks return non-zero unit vector.
  const norm = Math.hypot(...v);
  if (norm === 0) {
    v[7] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}

function createMockOpenAiEmbeddingFetch(options?: {
  onRequest?: (url: string, body: { model?: string; input?: string[] }, headers: Headers) => void;
  delayMs?: number;
  status?: number;
  dims?: number;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string; input?: string[] }) : {};
    options?.onRequest?.(url, body, headers);

    if (options?.delayMs && options.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.delayMs);
        timer.unref?.();
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
    }

    if (options?.status && options.status >= 400) {
      return new Response(JSON.stringify({ error: { message: `Simulated ${options.status}` } }), {
        status: options.status,
        headers: { 'content-type': 'application/json' },
      });
    }

    const texts = Array.isArray(body.input) ? body.input : [];
    const targetDims = options?.dims ?? 8;
    const data = texts.map((text, index) => {
      const base = conceptVectorForText(text);
      const padded =
        targetDims <= base.length
          ? base.slice(0, targetDims)
          : [...base, ...new Array<number>(targetDims - base.length).fill(0)];
      return { index, embedding: padded };
    });
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('P2-1: Local Hybrid Semantic Retrieval', () => {
  it('Migration 22 skips pre-migration backup (strictly additive DDL), survives VACUUM INTO backup/restore, and stays multi-connection safe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-mig22-'));
    try {
      const first = openWorkspace(dir);
      first.db!.exec('DROP TABLE IF EXISTS vector_embeddings; PRAGMA user_version = 21;');
      first.close();

      assert.equal(existsSync(join(dir, 'backups')), false);

      // Upgrading 21 -> 22 MUST skip backup because Migration 22 is strictly additive DDL.
      let storeClosed = false;
      const store = openWorkspace(dir);
      try {
        assert.equal(
          (store.db!.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
          CURRENT_SCHEMA_VERSION,
        );
        assert.equal(existsSync(join(dir, 'backups')), false, 'Migration 22 must satisfy skipBackup: true');

        const backend = getVectorBackendForStore(store)!;
        assert.ok(backend);
        backend.upsertBatch([
          {
            entityKind: 'project_chunk',
            ownerId: 'prj-1',
            entityId: 'notes.md',
            chunkIndex: 0,
            startLine: 1,
            endLine: 12,
            snippetPreview: 'Sparse Flash Attention',
            modelFingerprint: 'fp-test',
            vector: [1, 0, 0, 0, 0, 0, 0, 0],
            contentSha256: 'sha-1',
            updatedAt: 1000,
          },
        ]);

        // Coexist cleanly with async fts-indexer worker flush + db-stats.
        store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Researcher' });
        store.flushFtsPending?.();
        const stats = collectWorkspaceDbStats(store.db!, dir);
        assert.equal(stats.vectorCount, 1);
        assert.equal(stats.vectorBytes, 8);

        // VACUUM INTO hot backup & restore preserves vector_embeddings BLOBs losslessly.
        const backup = createManualBackup(store.db!, dir, 22);
        assert.ok(backup.id);

        backend.clearAll();
        assert.equal(backend.getStats().totalVectors, 0);
        store.close();
        storeClosed = true;

        restoreFromBackup(dir, backup.id);
        const restored = openWorkspace(dir);
        try {
          const restoredBackend = getVectorBackendForStore(restored)!;
          const hits = restoredBackend.query({
            entityKind: 'project_chunk',
            ownerId: 'prj-1',
            modelFingerprint: 'fp-test',
            queryVector: [1, 0, 0, 0, 0, 0, 0, 0],
            limit: 5,
          });
          assert.equal(hits.length, 1);
          assert.equal(hits[0]!.entityId, 'notes.md');
          assert.equal(hits[0]!.startLine, 1);
          assert.equal(hits[0]!.endLine, 12);
          assert.ok(hits[0]!.similarity > 0.98);
        } finally {
          restored.close();
        }
      } finally {
        if (!storeClosed) store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Int8 quantization achieves high cosine fidelity, enforces MIN_COSINE_SIMILARITY, and evaluates predicate BEFORE Top-K cutoff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-quant-'));
    const store = openWorkspace(dir);
    try {
      // 384-dim fidelity check against exact float cosine.
      const dims = 384;
      const vecA = new Float32Array(dims);
      const vecB = new Float32Array(dims);
      let dotExact = 0;
      let normA = 0;
      let normB = 0;
      for (let i = 0; i < dims; i += 1) {
        vecA[i] = Math.sin(i * 0.17 + 1);
        vecB[i] = Math.sin(i * 0.17 + 1.15);
        dotExact += vecA[i]! * vecB[i]!;
        normA += vecA[i]! * vecA[i]!;
        normB += vecB[i]! * vecB[i]!;
      }
      const exactCos = dotExact / (Math.sqrt(normA) * Math.sqrt(normB));
      const qA = quantizeUnitInt8(vecA);
      const qB = quantizeUnitInt8(vecB);
      const int8Cos = cosineDotInt8(qA.quantized, qA.normScale, qB.quantized, qB.normScale);
      assert.ok(Math.abs(exactCos - int8Cos) < 0.01, `Expected < 0.01 error, got ${Math.abs(exactCos - int8Cos)}`);

      const backend = getVectorBackendForStore(store)!;
      // Insert 10 high-similarity excluded docs + 1 medium-similarity allowed doc + 1 orthogonal noise doc.
      const upserts = [];
      for (let i = 0; i < 10; i += 1) {
        upserts.push({
          entityKind: 'project_chunk' as const,
          ownerId: 'prj-1',
          entityId: `private/secret-${i}.md`,
          chunkIndex: 0,
          modelFingerprint: 'fp-1',
          vector: [1, 0, 0, 0],
          contentSha256: `sha-priv-${i}`,
          updatedAt: 1000 + i,
        });
      }
      upserts.push({
        entityKind: 'project_chunk' as const,
        ownerId: 'prj-1',
        entityId: 'public/allowed.md',
        chunkIndex: 0,
        modelFingerprint: 'fp-1',
        vector: [0.8, 0.6, 0, 0],
        contentSha256: 'sha-pub',
        updatedAt: 2000,
      });
      upserts.push({
        entityKind: 'project_chunk' as const,
        ownerId: 'prj-1',
        entityId: 'public/noise.md',
        chunkIndex: 0,
        modelFingerprint: 'fp-1',
        vector: [0.1, 0.99, 0, 0],
        contentSha256: 'sha-noise',
        updatedAt: 2001,
      });
      backend.upsertBatch(upserts);

      // Even with limit = 1, excluded paths must NOT displace `public/allowed.md`.
      const hits = backend.query({
        entityKind: 'project_chunk',
        ownerId: 'prj-1',
        modelFingerprint: 'fp-1',
        queryVector: [1, 0, 0, 0],
        limit: 1,
        predicate: (meta) => !meta.entityId.startsWith('private/'),
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.entityId, 'public/allowed.md');
      assert.ok(hits[0]!.similarity >= MIN_COSINE_SIMILARITY);

      // Noise below MIN_COSINE_SIMILARITY (0.28) must be discarded.
      const noiseHits = backend.query({
        entityKind: 'project_chunk',
        ownerId: 'prj-1',
        modelFingerprint: 'fp-1',
        queryVector: [1, 0, 0, 0],
        limit: 5,
        predicate: (meta) => meta.entityId === 'public/noise.md',
      });
      assert.equal(noiseHits.length, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('RRF fuses lexical and semantic rankings cleanly with dual-hit boost', () => {
    const fused = fuseReciprocalRank(
      [
        { id: 'doc-lex-only', item: 'L' },
        { id: 'doc-both', item: 'B' },
      ],
      [
        { id: 'doc-both', item: 'B-vec' },
        { id: 'doc-vec-only', item: 'V' },
      ],
    );
    assert.equal(fused[0]!.id, 'doc-both');
    assert.equal(fused[0]!.item, 'B', 'Preserves lexical payload when present in both arms');
    assert.equal(fused[0]!.ftsRank, 2);
    assert.equal(fused[0]!.vecRank, 1);
    assert.equal(fused[1]!.id, 'doc-lex-only');
    assert.equal(fused[2]!.id, 'doc-vec-only');
  });

  it('recalls cross-language/synonym Project files with exact line provenance, enforces excludedSubdirs pre-cutoff, scrubs secrets, and degrades silently on timeout', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-project-'));
    const dataRoot = join(tmp, 'data');
    const projDir = join(tmp, 'research');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(join(projDir, 'papers'), { recursive: true });
    mkdirSync(join(projDir, 'restricted'), { recursive: true });

    writeFileSync(
      join(projDir, 'papers', 'attention.md'),
      [
        '---',
        'title: Attention Paper',
        'tags: [ml, systems]',
        'date: 2026-11-15',
        '---',
        'Intro line 1',
        'Intro line 2',
        'Sparse Flash Attention reduces KV cache dramatically on long contexts.',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(projDir, 'papers', 'diary.md'),
      '---\ntitle: Mood Log\ntags: [personal]\ndate: 2026-12-01\n---\n今天整个人像泄了气的皮球，什么都不想干。\n',
      'utf8',
    );
    writeFileSync(
      join(projDir, 'papers', 'with-secret.md'),
      '---\ntitle: Config Notes\n---\nUse key sk-liveSecretToken1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz123456 for staging.\n',
      'utf8',
    );
    writeFileSync(
      join(projDir, 'restricted', 'hidden-paper.md'),
      'Sparse Flash Attention reduces KV cache inside restricted subdir.\n',
      'utf8',
    );
    writeFileSync(join(projDir, '.env'), 'OPENAI_API_KEY=sk-neverEmbedDotEnv1234567890abcdef\n', 'utf8');

    const sentTexts: string[] = [];
    const mockFetch = createMockOpenAiEmbeddingFetch({
      onRequest: (_url, body) => {
        if (Array.isArray(body.input)) sentTexts.push(...body.input);
      },
    });

    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: mockFetch, debounceMs: 5 });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const bot = bots.handlers['bots.save']({ name: 'Scholar', role: 'Research' }) as { id: string };
      const projects = createProjectsDomain(store, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const proj = projects.createProject({
        name: 'ML Research',
        rootPath: projDir,
        leadBotId: bot.id,
        privacyIsolated: false,
      });

      // Configure loopback custom embedding endpoint.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
      });

      await projects.indexer.indexProjectNow(proj);
      await semantic.indexer.flushNow();

      // Verify secret scrubbing before transmission & storage + .env skipped.
      assert.ok(sentTexts.length >= 3);
      for (const sent of sentTexts) {
        assert.equal(sent.includes('sk-liveSecretToken1234567890abcdef'), false, 'OpenAI secret must be scrubbed');
        assert.equal(sent.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'), false, 'GitHub token must be scrubbed');
        assert.equal(sent.includes('sk-neverEmbedDotEnv1234567890abcdef'), false, '.env must never be embedded');
      }
      assert.equal(
        sentTexts.some((s) => s.includes('[redacted]')),
        true,
      );

      // Cross-language retrieval: Chinese query recalls English paper with exact line provenance!
      const crossLang = await projects.indexer.searchHybrid({
        project: proj,
        query: '显存优化 稀疏注意力',
        limit: 3,
      });
      assert.ok(crossLang.files.some((f) => f.relPath === 'papers/attention.md'));
      const attnHit = crossLang.files.find((f) => f.relPath === 'papers/attention.md')!;
      assert.equal(attnHit.matchedBy.includes('semantic'), true);
      assert.ok(typeof attnHit.startLine === 'number' && attnHit.startLine >= 1);
      assert.ok(typeof attnHit.endLine === 'number' && attnHit.endLine >= attnHit.startLine);

      // Synonym retrieval: diary idiom recalled by mood query.
      const moodSearch = await projects.indexer.searchHybrid({
        project: proj,
        query: '情绪低谷 没动力',
        limit: 3,
      });
      assert.equal(moodSearch.files[0]?.relPath, 'papers/diary.md');

      // Pre-cutoff excludedSubdirs & structured filters (#tag, dateFrom).
      const excludedRes = await projects.indexer.searchHybrid({
        project: proj,
        query: '显存优化 稀疏注意力',
        limit: 1,
        excludedSubdirs: ['restricted'],
      });
      assert.equal(excludedRes.files.length, 1);
      assert.equal(excludedRes.files[0]?.relPath, 'papers/attention.md');

      const tagFiltered = await projects.indexer.searchHybrid({
        project: proj,
        query: '#ml 显存优化',
        limit: 5,
      });
      assert.equal(tagFiltered.files.length, 1);
      assert.equal(tagFiltered.files[0]?.relPath, 'papers/attention.md');

      // project_search tool uses hybrid search.
      const run: Run = {
        id: 'run-psearch-1',
        version: 1,
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          requestId: 'req-1',
          executor: { kind: 'bot', id: bot.id },
          trigger: 'bot_message',
          target: { sessionId: 'sess-1' },
          origin: { kind: 'user', projectId: proj.id },
        },
      };
      const execution = {
        run,
        prepared: { metadata: { projectId: proj.id } } as unknown as PreparedRun,
      } as Execution;
      const toolResult = (await executeProjectSearchTool({
        store,
        execution,
        ctx: {} as never,
        input: { query: '显存优化 稀疏注意力', limit: 5 },
        intent: () => {},
        indexer: projects.indexer,
      })) as { hits: Array<{ relPath: string }> };
      assert.ok(toolResult.hits.some((h) => h.relPath === 'papers/attention.md'));

      // Timeout graceful degradation: slow provider falls back silently to FTS5.
      const slowIndexer = createSemanticIndexer({
        store,
        secrets,
        fetchImpl: createMockOpenAiEmbeddingFetch({ delayMs: 400 }),
        queryTimeoutMs: 30,
      });
      try {
        const fallbackRes = await projects.indexer.searchHybrid({
          project: proj,
          query: 'Sparse Flash Attention',
          limit: 5,
        });
        assert.ok(fallbackRes.files.some((f) => f.relPath === 'papers/attention.md'));

        const timedOutEmbed = await slowIndexer.embedQuery('显存优化');
        assert.equal(timedOutEmbed, null, 'Timed-out query embedding must silently return null');
      } finally {
        slowIndexer.close();
      }

      // Orphan vector cleanup on retention prune after deleting a project file index row.
      store.remove(STORE_TABLES.project_file_index, `${proj.id}:papers/diary.md`);
      const pruneRes = store.pruneRetention!();
      assert.ok((pruneRes.prunedOrphanVectors ?? 0) >= 1);

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Fence 8: privacyIsolated projects make ZERO outbound cloud embedding HTTP requests while still working on FTS5 and local loopback', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-fence8-'));
    const dataRoot = join(tmp, 'data');
    const diaryDir = join(tmp, 'diary');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(diaryDir, { recursive: true });

    writeFileSync(
      join(diaryDir, '2026-12-22.md'),
      '今天整个人像泄了气的皮球，什么都不想干。秘密关键词 diary-anchor-441.\n',
      'utf8',
    );

    let cloudRequestCount = 0;
    let loopbackRequestCount = 0;
    const spyFetch = createMockOpenAiEmbeddingFetch({
      onRequest: (url) => {
        if (url.startsWith('https://api.openai.com/')) cloudRequestCount += 1;
        else if (url.startsWith('http://127.0.0.1:')) loopbackRequestCount += 1;
      },
    });

    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: spyFetch, debounceMs: 5 });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const bot = bots.handlers['bots.save']({ name: 'Diary BOT', role: 'Journal' }) as { id: string };
      const projects = createProjectsDomain(store, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const diaryProj = projects.createProject({
        name: 'Private Diary',
        rootPath: diaryDir,
        leadBotId: bot.id,
        templateId: 'personal-ops-v1',
        focusMode: 'journal',
      });
      assert.equal(diaryProj.privacyIsolated, true);

      // Seed an isolated project session + message.
      store.put(STORE_TABLES.bot_sessions, {
        id: 'sess-iso-1',
        version: 1,
        botId: bot.id,
        projectId: diaryProj.id,
        title: 'Private reflection',
        purpose: 'chat',
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        nextSeq: 2,
        completedSeq: 1,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-iso-1',
        botId: bot.id,
        sessionId: 'sess-iso-1',
        seq: 1,
        role: 'user',
        text: '今天整个人像泄了气的皮球，什么都不想干',
        createdAt: 1000,
      });

      // 1. Configure CLOUD endpoint -> Fence 8 must guarantee ZERO outbound cloud HTTP calls.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-cloud-key',
        modelId: 'text-embedding-3-small',
      });

      await projects.indexer.indexProjectNow(diaryProj);
      semantic.indexer.enqueueMessage(bot.id, 'msg-iso-1');
      await semantic.indexer.flushNow();
      assert.equal(
        cloudRequestCount,
        0,
        'Fence 8: isolated project & session must NEVER send text to cloud embeddings',
      );

      // Querying isolated project via hybrid search must also issue 0 cloud calls and still return FTS5 matches.
      const ftsFallback = await projects.indexer.searchHybrid({
        project: diaryProj,
        query: 'diary-anchor-441',
        limit: 5,
      });
      assert.equal(cloudRequestCount, 0, 'Fence 8: isolated project query must NEVER send text to cloud embeddings');
      assert.equal(ftsFallback.files.length, 1);
      assert.equal(ftsFallback.files[0]?.relPath, '2026-12-22.md');

      const sessionSearchCloud = await bots.searchSessionHistoryHybrid(bot.id, '情绪低谷', {
        activeProjectId: diaryProj.id,
        sessionId: 'sess-iso-1',
      });
      assert.equal(cloudRequestCount, 0, 'Fence 8: isolated session query must NEVER send text to cloud embeddings');
      assert.equal(sessionSearchCloud.matches.length, 0);

      // 2. Switch to LOCAL LOOPBACK endpoint -> allowed for privacyIsolated projects!
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
      });
      semantic.indexer.rebuildAll();
      await semantic.indexer.flushNow();
      assert.ok(loopbackRequestCount > 0, 'Loopback embedding endpoint must work for privacyIsolated projects');
      assert.equal(cloudRequestCount, 0);

      const localSemanticHit = await projects.indexer.searchHybrid({
        project: diaryProj,
        query: '情绪低谷 没动力',
        limit: 5,
      });
      assert.equal(localSemanticHit.files[0]?.relPath, '2026-12-22.md');

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports hybrid Memory search, Session History rank preservation + hybrid search, Global Search active memory fix, and Gemini/Magpie adapters', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-mem-sess-'));
    const dataRoot = join(tmp, 'data');
    mkdirSync(dataRoot, { recursive: true });

    const mockFetch = createMockOpenAiEmbeddingFetch();
    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: mockFetch, debounceMs: 5 });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const globalSearch = createGlobalSearch(store, aclStore);

      const bot = bots.handlers['bots.save']({ name: 'Companion', role: 'Helper' }) as { id: string };

      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
      });

      // Seed active, paused, and expired memories.
      const savedActive = memory.handlers['memory.save']!({
        botId: bot.id,
        text: 'User loves single-origin espresso every morning before coding.',
        tier: 'searchable',
      }) as { id: string; version: number };
      const savedPaused = memory.handlers['memory.save']!({
        botId: bot.id,
        text: 'User loves espresso paused entry that must never appear.',
        tier: 'searchable',
      }) as { id: string; version: number };
      memory.handlers['memory.setEnabled']!({
        botId: bot.id,
        id: savedPaused.id,
        expectedVersion: savedPaused.version,
        enabled: false,
      });

      await semantic.indexer.flushNow();

      // 1. Hybrid memory search recalls English espresso memory from Chinese query `浓缩咖啡` and excludes paused memory.
      const memRes = await memory.searchEffectiveHybrid(bot.id, '浓缩咖啡', 5);
      assert.equal(memRes.memories.length, 1);
      assert.equal(memRes.memories[0]!.id, savedActive.id);

      // 2. Global Search (`Cmd+K`) bug fix: active memories are now found, paused ones excluded!
      store.flushFtsPending?.();
      const globalResult = globalSearch.handlers['search.global']!({ query: 'espresso', limit: 20 }) as {
        items: Array<{ kind: string; id: string }>;
      };
      assert.ok(globalResult.items.some((h) => h.kind === 'memory' && h.id === savedActive.id));
      assert.equal(
        globalResult.items.some((h) => h.kind === 'memory' && h.id === savedPaused.id),
        false,
      );

      // 3. Session history: BM25 rank preservation when query is non-empty vs chronological sort when query is empty.
      store.put(STORE_TABLES.bot_sessions, {
        id: 'sess-h1',
        version: 1,
        botId: bot.id,
        title: 'Story Planning',
        purpose: 'chat',
        archived: false,
        createdAt: 1000,
        updatedAt: 5000,
        nextSeq: 4,
        completedSeq: 3,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-older-dense',
        botId: bot.id,
        sessionId: 'sess-h1',
        seq: 1,
        role: 'user',
        text: 'alpha beta gamma alpha beta gamma alpha beta gamma exact dense match',
        createdAt: 1000,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-newer-sparse',
        botId: bot.id,
        sessionId: 'sess-h1',
        seq: 2,
        role: 'user',
        text: 'A very long unrelated paragraph talking about weather and groceries and travel and schedules with one mention of alpha beta gamma at the very end of the long message.',
        createdAt: 5000,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-snow-betrayal',
        botId: bot.id,
        sessionId: 'sess-h1',
        seq: 3,
        role: 'assistant',
        text: 'Chapter 12 features a snowy night betrayal outside the monastery gates.',
        createdAt: 6000,
      });
      store.flushFtsPending?.();

      // Empty query -> chronological newest-first.
      const recentList = searchBotSessionHistory(
        { store, assertBotExists: bots.get, sessionMessages: bots.sessionMessages },
        bot.id,
        '',
        { limit: 5 },
      );
      assert.equal(recentList.matches[0]?.messageId, 'msg-snow-betrayal');
      assert.equal(recentList.matches[1]?.messageId, 'msg-newer-sparse');

      // Non-empty query -> preserves BM25 relevance order (older denser match beats newer sparse match).
      const rankedLex = searchBotSessionHistory(
        { store, assertBotExists: bots.get, sessionMessages: bots.sessionMessages },
        bot.id,
        'alpha beta gamma',
        { limit: 5 },
      );
      assert.equal(rankedLex.matches[0]?.messageId, 'msg-older-dense');

      // Hybrid session history recalls English snowy night betrayal from Chinese query `雪夜背叛`.
      semantic.indexer.enqueueMessage(bot.id, 'msg-snow-betrayal');
      await semantic.indexer.flushNow();
      const hybridSess = await searchBotSessionHistoryHybrid(
        { store, assertBotExists: bots.get, sessionMessages: bots.sessionMessages },
        bot.id,
        '雪夜背叛',
        { limit: 5, semanticIndexer: semantic.indexer },
      );
      assert.equal(hybridSess.matches[0]?.messageId, 'msg-snow-betrayal');

      // Verify tool wrappers (`memory_search` and `session_history_search`) invoke hybrid search.
      const run: Run = {
        id: 'run-mem-tool-1',
        version: 1,
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          requestId: 'req-mem-1',
          executor: { kind: 'bot', id: bot.id },
          trigger: 'bot_message',
          target: { sessionId: 'sess-other' },
          origin: { kind: 'user' },
        },
      };
      const execution = { run, prepared: { metadata: {} } as unknown as PreparedRun } as Execution;
      const memToolRes = (await executeMemoryOrHistoryTool({
        store,
        execution,
        ctx: {} as never,
        name: MEMORY_SEARCH_SPEC.name,
        input: { query: '浓缩咖啡' },
        intent: () => {},
        approve: async () => {},
        countConfirmedProposalsInRun: () => 0,
        memory,
        bots: () => bots,
      })) as { memories: Array<{ id: string }> };
      assert.equal(memToolRes.memories[0]?.id, savedActive.id);

      const sessToolRes = (await executeMemoryOrHistoryTool({
        store,
        execution,
        ctx: {} as never,
        name: SESSION_HISTORY_SEARCH_SPEC.name,
        input: { query: '雪夜背叛' },
        intent: () => {},
        approve: async () => {},
        countConfirmedProposalsInRun: () => 0,
        memory,
        bots: () => bots,
      })) as { matches: Array<{ messageId: string }> };
      assert.equal(sessToolRes.matches[0]?.messageId, 'msg-snow-betrayal');

      // 4. Verify model fingerprint changes when switching modelId.
      const fp1 = computeEmbeddingModelFingerprint({
        protocol: 'openai-embeddings',
        endpoint: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
        dims: 8,
      });
      const fp2 = computeEmbeddingModelFingerprint({
        protocol: 'openai-embeddings',
        endpoint: 'http://127.0.0.1:11434/v1',
        modelId: 'nomic-embed-text',
        dims: 8,
      });
      assert.notEqual(fp1, fp2);

      // 5. Verify Google Gemini native batchEmbedContents adapter + Magpie ?kind=embedding discovery.
      const geminiCalls: Array<{ url: string; apiKey: string | null }> = [];
      const geminiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        geminiCalls.push({ url, apiKey: headers.get('x-goog-api-key') });
        return new Response(
          JSON.stringify({
            embeddings: [{ values: [0.5, 0.5, 0.5, 0.5] }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const geminiBatch = await requestEmbeddingsBatch(
        {
          protocol: 'gemini-embeddings',
          endpoint: 'https://generativelanguage.googleapis.com',
          modelId: 'text-embedding-004',
          apiKey: 'test-gemini-key',
          isLoopback: false,
        },
        ['hello gemini'],
        { fetchImpl: geminiFetch },
      );
      assert.equal(geminiBatch.dims, 4);
      assert.equal(geminiCalls[0]?.apiKey, 'test-gemini-key');
      assert.ok(geminiCalls[0]?.url.includes('/v1beta/models/text-embedding-004:batchEmbedContents'));

      // Magpie discovery with ?kind=embedding.
      const discoveryFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/api/hello')) {
          return new Response(JSON.stringify({ name: 'magpie', version: '1.2.0' }), { status: 200 });
        }
        if (url.includes('/v1/models?kind=embedding')) {
          return new Response(JSON.stringify({ data: [{ id: 'bge-m3', name: 'BGE-M3' }] }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;
      const discovered = await discoverEmbeddingProviders(store, {
        fetchImpl: discoveryFetch,
        magpiePort: 3425,
      });
      const magpie = discovered.find((p) => p.id === 'local:magpie');
      assert.equal(magpie?.reachable, true);
      assert.equal(magpie?.models[0]?.modelId, 'bge-m3');

      // 6. Verify chunkTextForEmbedding overlap & exact 1-indexed line provenance.
      const lines = Array.from({ length: 60 }, (_, idx) => `Line ${idx + 1}: ${'x'.repeat(60)}`).join('\n');
      const chunks = chunkTextForEmbedding(lines, 5, { targetChars: 500, overlapChars: 120 });
      assert.ok(chunks.length >= 3);
      assert.equal(chunks[0]!.startLine, 5);
      assert.ok(chunks[1]!.startLine <= chunks[0]!.endLine, 'Adjacent chunks should overlap on line boundaries');

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[P0-1 & P0-2] Fence 8 blocks outbound cloud embedding in memory_search tool and on indexing memories sourced from privacyIsolated sessions/messages', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-fence8-mem-'));
    const dataRoot = join(tmp, 'data');
    const diaryDir = join(tmp, 'diary');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(diaryDir, { recursive: true });

    let cloudRequestCount = 0;
    let loopbackRequestCount = 0;
    const spyFetch = createMockOpenAiEmbeddingFetch({
      onRequest: (url) => {
        if (url.startsWith('https://api.openai.com/')) cloudRequestCount += 1;
        else if (url.startsWith('http://127.0.0.1:')) loopbackRequestCount += 1;
      },
    });

    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: spyFetch, debounceMs: 5 });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const bot = bots.handlers['bots.save']({ name: 'Journal BOT', role: 'Journal' }) as { id: string };
      const projects = createProjectsDomain(store, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const isoProj = projects.createProject({
        name: 'Isolated Journal',
        rootPath: diaryDir,
        leadBotId: bot.id,
        privacyIsolated: true,
      });

      store.put(STORE_TABLES.bot_sessions, {
        id: 'sess-iso-mem',
        version: 1,
        botId: bot.id,
        projectId: isoProj.id,
        title: 'Secret Reflection',
        purpose: 'chat',
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        nextSeq: 2,
        completedSeq: 1,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-iso-mem-1',
        botId: bot.id,
        sessionId: 'sess-iso-mem',
        seq: 1,
        role: 'user',
        text: 'Private diary reflection',
        createdAt: 1000,
      });

      // Configure CLOUD embedding endpoint.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-fence8-key',
        modelId: 'text-embedding-3-small',
      });

      // P0-2: Memories whose sourceRefs reference an isolated session OR isolated message must NEVER be sent to cloud embeddings.
      store.put(STORE_TABLES.memories, {
        id: 'mem-from-iso-sess',
        version: 1,
        botId: bot.id,
        text: 'Isolated session memory with espresso preference',
        tier: 'searchable',
        status: 'active',
        enabled: true,
        sourceRefs: ['sess-iso-mem'],
        createdAt: 1000,
        updatedAt: 1000,
      });
      store.put(STORE_TABLES.memories, {
        id: 'mem-from-iso-msg',
        version: 1,
        botId: bot.id,
        text: 'Isolated message memory with espresso preference',
        tier: 'searchable',
        status: 'active',
        enabled: true,
        sourceRefs: ['msg-iso-mem-1'],
        createdAt: 1001,
        updatedAt: 1001,
      });
      semantic.indexer.enqueueMemory(bot.id, 'mem-from-iso-sess');
      semantic.indexer.enqueueMemory(bot.id, 'mem-from-iso-msg');
      await semantic.indexer.flushNow();
      assert.equal(
        cloudRequestCount,
        0,
        'P0-2: memories sourced from privacyIsolated sessions/messages must not hit cloud',
      );

      // P0-1: memory_search tool inside an isolated project run (via prepared.metadata.projectId OR target.sessionId) must make 0 cloud calls.
      const runByProject: Run = {
        id: 'run-iso-mem-proj',
        version: 1,
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          requestId: 'req-iso-1',
          executor: { kind: 'bot', id: bot.id },
          trigger: 'bot_message',
          target: { sessionId: 'sess-iso-mem' },
          origin: { kind: 'user', projectId: isoProj.id },
        },
      };
      const resByProj = (await executeMemoryOrHistoryTool({
        store,
        execution: {
          run: runByProject,
          prepared: { metadata: { projectId: isoProj.id } } as unknown as PreparedRun,
        } as Execution,
        ctx: {} as never,
        name: MEMORY_SEARCH_SPEC.name,
        input: { query: 'espresso' },
        intent: () => {},
        approve: async () => {},
        countConfirmedProposalsInRun: () => 0,
        memory,
        bots: () => bots,
      })) as { memories: Array<{ id: string }> };
      assert.equal(cloudRequestCount, 0, 'P0-1: memory_search inside isolated project must make 0 cloud requests');
      assert.ok(resByProj.memories.length >= 1, 'FTS5 fallback still returns matching memories');

      // Also verify when prepared.metadata.projectId is omitted and only target.sessionId belongs to the isolated project.
      const resBySess = (await executeMemoryOrHistoryTool({
        store,
        execution: { run: runByProject, prepared: { metadata: {} } as unknown as PreparedRun } as Execution,
        ctx: {} as never,
        name: MEMORY_SEARCH_SPEC.name,
        input: { query: '浓缩咖啡' },
        intent: () => {},
        approve: async () => {},
        countConfirmedProposalsInRun: () => 0,
        memory,
        bots: () => bots,
      })) as { memories: Array<{ id: string }> };
      assert.equal(cloudRequestCount, 0, 'P0-1: memory_search inside isolated session must make 0 cloud requests');
      assert.equal(resBySess.memories.length, 0);

      // Switching to loopback allows indexing isolated-sourced memories locally.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
      });
      await semantic.indexer.flushNow();
      assert.ok(loopbackRequestCount > 0);
      assert.equal(cloudRequestCount, 0);

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[P0-3] prevents cross-origin custom API key exfiltration on testConnection and clears saved key on origin change or clearApiKey', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-p03-'));
    const store = openWorkspace(dir);
    const secrets = createMemorySecrets();
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const spyFetch = createMockOpenAiEmbeddingFetch({
      onRequest: (url, _body, headers) => {
        seenAuthHeaders.push({ url, auth: headers.get('authorization') });
      },
    });
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: spyFetch, debounceMs: 5 });
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-super-secret-custom-key-123456',
        modelId: 'text-embedding-3-small',
      });
      assert.equal(await secrets.get(EMBEDDING_CUSTOM_SECRET_ID), 'sk-super-secret-custom-key-123456');

      // Cross-origin testConnection MUST NOT reuse saved API key!
      seenAuthHeaders.length = 0;
      const evilRes = (await semantic.handlers['embeddings.testConnection']!({
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://attacker.example.com/v1',
        modelId: 'text-embedding-3-small',
      })) as { ok: boolean };
      assert.equal(evilRes.ok, true);
      assert.equal(seenAuthHeaders[0]?.auth, null, 'Cross-origin testConnection must NOT leak saved API key');

      // Same-origin testConnection (same origin, different path) CAN reuse saved API key.
      seenAuthHeaders.length = 0;
      await semantic.handlers['embeddings.testConnection']!({
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://api.openai.com/v2',
        modelId: 'text-embedding-3-small',
      });
      assert.equal(seenAuthHeaders[0]?.auth, 'Bearer sk-super-secret-custom-key-123456');

      // Saving a new baseUrl with a different origin without supplying apiKey MUST clear the saved secret.
      const switched = (await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://other.example.com/v1',
        modelId: 'text-embedding-3-small',
      })) as { hasApiKey: boolean };
      assert.equal(switched.hasApiKey, false);
      assert.equal(await secrets.get(EMBEDDING_CUSTOM_SECRET_ID), undefined);

      // Explicit clearApiKey removes saved secret on same origin.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'https://other.example.com/v1',
        apiKey: 'sk-second-key-1234567890',
        modelId: 'text-embedding-3-small',
      });
      assert.equal(await secrets.get(EMBEDDING_CUSTOM_SECRET_ID), 'sk-second-key-1234567890');
      const cleared = (await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        clearApiKey: true,
      })) as { hasApiKey: boolean };
      assert.equal(cleared.hasApiKey, false);
      assert.equal(await secrets.get(EMBEDDING_CUSTOM_SECRET_ID), undefined);

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[P0-4] blocks SSRF metadata/link-local hosts, Gemini modelId path traversal, oversized responses, and >8192 dims', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-p04-'));
    const store = openWorkspace(dir);
    const secrets = createMemorySecrets();
    let fetchInvoked = 0;
    const guardFetch = (async () => {
      fetchInvoked += 1;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 });
    }) as typeof fetch;

    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, { fetchImpl: guardFetch, debounceMs: 5 });

      const blockedUrls = [
        'https://169.254.169.254/latest/meta-data',
        'https://[fe80::1]/v1',
        'https://0.0.0.0/v1',
        'https://[::]/v1',
        'https://metadata.google.internal/computeMetadata/v1',
        'https://metadata.goog/computeMetadata/v1',
        'https://100.100.100.200/latest',
        'https://[::ffff:169.254.169.254]/v1',
      ];
      for (const badUrl of blockedUrls) {
        await assert.rejects(
          async () =>
            await semantic.handlers['embeddings.saveSettings']!({
              enabled: true,
              mode: 'custom',
              protocol: 'openai-embeddings',
              baseUrl: badUrl,
              modelId: 'text-embedding-3-small',
            }),
          /INVALID_MODEL_DESTINATION/,
          `saveSettings must reject SSRF host: ${badUrl}`,
        );
        await assert.rejects(
          async () =>
            await semantic.handlers['embeddings.testConnection']!({
              mode: 'custom',
              protocol: 'openai-embeddings',
              baseUrl: badUrl,
              modelId: 'text-embedding-3-small',
            }),
          /INVALID_MODEL_DESTINATION/,
          `testConnection must reject SSRF host: ${badUrl}`,
        );
        await assert.rejects(
          () =>
            requestEmbeddingsBatch(
              {
                protocol: 'openai-embeddings',
                endpoint: badUrl,
                modelId: 'text-embedding-3-small',
                isLoopback: false,
              },
              ['hello'],
              { fetchImpl: guardFetch },
            ),
          /Invalid embedding endpoint|INVALID_MODEL_DESTINATION|Blocked/i,
          `client.ts must reject SSRF host: ${badUrl}`,
        );
      }

      // Gemini & general modelId validation.
      const invalidModelIds: Array<{ protocol: 'openai-embeddings' | 'gemini-embeddings'; modelId: string }> = [
        { protocol: 'gemini-embeddings', modelId: '../../v1/other' },
        { protocol: 'gemini-embeddings', modelId: 'models/foo/bar' },
        { protocol: 'gemini-embeddings', modelId: 'text-embedding-004?key=evil' },
        { protocol: 'gemini-embeddings', modelId: 'text-embedding-004#frag' },
        { protocol: 'openai-embeddings', modelId: 'model with space' },
        { protocol: 'openai-embeddings', modelId: 'model\nbad' },
        { protocol: 'openai-embeddings', modelId: 'x'.repeat(201) },
      ];
      for (const entry of invalidModelIds) {
        await assert.rejects(
          async () =>
            await semantic.handlers['embeddings.saveSettings']!({
              enabled: true,
              mode: 'custom',
              protocol: entry.protocol,
              baseUrl: 'https://generativelanguage.googleapis.com',
              modelId: entry.modelId,
            }),
          /INVALID_FIELD/,
          `saveSettings must reject invalid modelId: ${entry.modelId}`,
        );
        await assert.rejects(
          async () =>
            await semantic.handlers['embeddings.testConnection']!({
              mode: 'custom',
              protocol: entry.protocol,
              baseUrl: 'https://generativelanguage.googleapis.com',
              modelId: entry.modelId,
            }),
          /INVALID_FIELD/,
          `testConnection must reject invalid modelId: ${entry.modelId}`,
        );
        await assert.rejects(
          () =>
            requestEmbeddingsBatch(
              {
                protocol: entry.protocol,
                endpoint: 'https://generativelanguage.googleapis.com',
                modelId: entry.modelId,
                isLoopback: false,
              },
              ['hello'],
              { fetchImpl: guardFetch },
            ),
          /model ID/i,
        );
      }
      assert.equal(fetchInvoked, 0, 'Rejected hosts/modelIds must never trigger fetch');

      // Oversized dims (> 8192) rejected.
      const hugeDimsFetch = (async () =>
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: new Array<number>(MAX_EMBEDDING_DIMS + 1).fill(0.01) }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;
      await assert.rejects(
        () =>
          requestEmbeddingsBatch(
            {
              protocol: 'openai-embeddings',
              endpoint: 'http://127.0.0.1:11434/v1',
              modelId: 'bge-m3',
              isLoopback: true,
            },
            ['hello'],
            { fetchImpl: hugeDimsFetch },
          ),
        /exceed maximum limit/i,
      );

      // Oversized batch response (> 16 MiB) rejected via readLimited.
      const hugeBodyFetch = (async () => {
        const chunk = new Uint8Array(1024 * 1024).fill(65);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 17) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch;
      await assert.rejects(
        () =>
          requestEmbeddingsBatch(
            {
              protocol: 'openai-embeddings',
              endpoint: 'http://127.0.0.1:11434/v1',
              modelId: 'bge-m3',
              isLoopback: true,
            },
            ['hello'],
            { fetchImpl: hugeBodyFetch },
          ),
        /exceeded maximum allowed size/i,
      );

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[P1-1] scrubs PEM private keys, AWS keys, redactionRegistry Vault secrets, error bodies, and dataRoot-symlinked sensitive paths', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-p11-'));
    const dataRoot = join(tmp, 'data');
    const projDir = join(tmp, 'proj');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(projDir, { recursive: true });

    const registry = createSecretRedactionRegistry();
    registry.registerValue('vault:db-pass', 'SuperVaultPassword_998877');

    // Direct scrubbing checks.
    const rawSample = [
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEASECRETKEYDATA\n-----END RSA PRIVATE KEY-----',
      'AWS key AKIAIOSFODNN7EXAMPLE here',
      'Vault password SuperVaultPassword_998877 here',
      'Truncated -----BEGIN OPENSSH PRIVATE KEY-----\nUNCLOSEDSECRET',
    ].join('\n');
    const scrubbed = scrubTextForEmbedding(rawSample, registry);
    assert.equal(scrubbed.includes('MIIEpAIBAAKCAQEASECRETKEYDATA'), false);
    assert.equal(scrubbed.includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.equal(scrubbed.includes('SuperVaultPassword_998877'), false);
    assert.equal(scrubbed.includes('UNCLOSEDSECRET'), false);

    // Error body scrubbing in client.ts.
    const leakyErrFetch = (async () =>
      new Response(
        'Invalid auth for key sk-leakyUpstreamToken1234567890 and AKIAIOSFODNN7EXAMPLE and my-custom-secret-999',
        { status: 401 },
      )) as typeof fetch;
    await assert.rejects(
      () =>
        requestEmbeddingsBatch(
          {
            protocol: 'openai-embeddings',
            endpoint: 'http://127.0.0.1:11434/v1',
            modelId: 'bge-m3',
            apiKey: 'my-custom-secret-999',
            isLoopback: true,
          },
          ['test'],
          { fetchImpl: leakyErrFetch },
        ),
      (err: Error) => {
        assert.equal(err.message.includes('sk-leakyUpstreamToken1234567890'), false);
        assert.equal(err.message.includes('AKIAIOSFODNN7EXAMPLE'), false);
        assert.equal(err.message.includes('my-custom-secret-999'), false);
        return true;
      },
    );

    // Symlink inside project pointing into dataRoot must be skipped by isProjectFileSensitiveForEmbedding(dataRoot).
    const secretInDataRoot = join(dataRoot, 'internal-secret.txt');
    writeFileSync(secretInDataRoot, 'Top secret internal dataRoot note', 'utf8');
    symlinkSync(secretInDataRoot, join(projDir, 'linked-secret.md'));
    writeFileSync(join(projDir, 'normal.md'), 'Normal note with SuperVaultPassword_998877 inside', 'utf8');

    const sentTexts: string[] = [];
    const spyFetch = createMockOpenAiEmbeddingFetch({
      onRequest: (_url, body) => {
        if (Array.isArray(body.input)) sentTexts.push(...body.input);
      },
    });
    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, {
        fetchImpl: spyFetch,
        debounceMs: 5,
        redactionRegistry: registry,
        dataRoot,
      });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const bot = bots.handlers['bots.save']({ name: 'SecBot', role: 'Sec' }) as { id: string };
      const projects = createProjectsDomain(store, { dataRoot, aclStore, semanticIndexer: semantic.indexer });
      const proj = projects.createProject({ name: 'SecProj', rootPath: projDir, leadBotId: bot.id });

      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'bge-m3',
      });
      // Put a fake project_file_index row for the symlinked file to test semantic indexer's own defense-in-depth.
      store.put(STORE_TABLES.project_file_index, {
        id: `${proj.id}:linked-secret.md`,
        projectId: proj.id,
        relPath: 'linked-secret.md',
        name: 'linked-secret.md',
        ext: '.md',
        title: 'Linked Secret',
        bodyText: 'Top secret internal dataRoot note',
        size: 33,
        mtimeMs: Date.now(),
        indexedAt: Date.now(),
      });
      await projects.indexer.indexProjectNow(proj);
      semantic.indexer.enqueueProjectFile(proj.id, 'linked-secret.md');
      await semantic.indexer.flushNow();

      assert.ok(sentTexts.length >= 1);
      for (const sent of sentTexts) {
        assert.equal(
          sent.includes('Top secret internal dataRoot note'),
          false,
          'dataRoot symlink must never be embedded',
        );
        assert.equal(
          sent.includes('SuperVaultPassword_998877'),
          false,
          'Vault secret must be masked via redactionRegistry',
        );
      }

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[P1-2, P1-3, P1-4, P1-5, P1-6, P2-1, P2-3, P2-4] handles circuit-breaking, bounded transient retries, OAuth exclusion, stale fingerprint pruning, dedupeByEntityId, afterCommit/invalidate, and query scope', async () => {
    // P1-6: inferWatchedScopes scopes embeddings.* strictly to ['embedding_settings'].
    assert.deepEqual(inferWatchedScopes('embeddings.getStatus'), ['embedding_settings']);
    assert.deepEqual(inferWatchedScopes('embeddings.getSettings'), ['embedding_settings']);

    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p2-p12-'));
    const dataRoot = join(tmp, 'data');
    const projDir = join(tmp, 'proj');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(projDir, { recursive: true });

    let modeStatus = 200;
    let fetchCalls = 0;
    const dynamicFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as { input?: string[] }) : {};
      if (modeStatus >= 400) {
        return new Response(JSON.stringify({ error: `HTTP ${modeStatus}` }), { status: modeStatus });
      }
      const texts = Array.isArray(body.input) ? body.input : [];
      return new Response(
        JSON.stringify({ data: texts.map((t, index) => ({ index, embedding: conceptVectorForText(t) })) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    try {
      const semantic = createSemanticRetrievalSubsystem(store, secrets, {
        fetchImpl: dynamicFetch,
        debounceMs: 50,
        retryBackoffBaseMs: 1,
      });
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots, { semanticIndexer: semantic.indexer });
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, {
        dataRoot,
        aclStore,
        semanticIndexer: semantic.indexer,
      });
      const bot = bots.handlers['bots.save']({ name: 'Ops', role: 'Ops' }) as { id: string };
      const projects = createProjectsDomain(store, { dataRoot, aclStore, semanticIndexer: semantic.indexer });
      const proj = projects.createProject({
        name: 'OpsProj',
        rootPath: projDir,
        leadBotId: bot.id,
        privacyIsolated: true,
      });

      // P1-3: OAuth connection is excluded from discovery, rejected on saveSettings, and fails cleanly on testConnection.
      store.put(STORE_TABLES.model_connections, {
        id: 'conn-oauth-1',
        version: 1,
        name: 'ChatGPT OAuth',
        kind: 'codex',
        presetId: 'openai-chatgpt',
        baseUrl: 'https://api.openai.com/v1',
        authMode: 'oauth',
        enabled: true,
        identityEpoch: 1,
        hasCredential: true,
      });
      const discovered = await discoverEmbeddingProviders(store, {
        fetchImpl: (async () => new Response('no', { status: 404 })) as typeof fetch,
      });
      assert.equal(
        discovered.some((p) => p.connectionId === 'conn-oauth-1'),
        false,
      );
      await assert.rejects(
        async () =>
          await semantic.handlers['embeddings.saveSettings']!({
            enabled: true,
            mode: 'connection',
            connectionId: 'conn-oauth-1',
            modelId: 'text-embedding-3-small',
          }),
        /INVALID_FIELD/,
      );
      const oauthTest = (await semantic.handlers['embeddings.testConnection']!({
        mode: 'connection',
        connectionId: 'conn-oauth-1',
        modelId: 'text-embedding-3-small',
      })) as { ok: boolean; error?: string };
      assert.equal(oauthTest.ok, false);
      assert.match(oauthTest.error ?? '', /OAuth/i);

      // P2-3: Non-owner cannot mutate allowCloudEmbeddingsOnIsolated on projects.update; Owner can.
      assert.throws(
        () =>
          projects.handlers['projects.update']!({
            projectId: proj.id,
            allowCloudEmbeddingsOnIsolated: true,
            origin: { principalId: 'member-1' },
          }),
        /FORBIDDEN/,
      );
      const ownerUpdated = (
        projects.handlers['projects.update']!({
          projectId: proj.id,
          allowCloudEmbeddingsOnIsolated: true,
        }) as { project: { allowCloudEmbeddingsOnIsolated?: boolean } }
      ).project;
      assert.equal(ownerUpdated.allowCloudEmbeddingsOnIsolated, true);

      // Configure loopback endpoint.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'model-a',
      });

      // P2-1: Rolled-back transaction must NOT enqueue dirty items.
      const queueBeforeRollback = semantic.indexer.getStatus().queueDepth;
      assert.throws(() => {
        store.transaction(() => {
          semantic.indexer.enqueueMemory(bot.id, 'mem-rolled-back');
          throw new Error('rollback_test');
        });
      }, /rollback_test/);
      assert.equal(semantic.indexer.getStatus().queueDepth, queueBeforeRollback);

      // P1-2 (401 circuit breaker): non-retryable HTTP 401 halts auto-rescheduling until settings change or rebuild.
      const savedMem = memory.handlers['memory.save']!({
        botId: bot.id,
        text: 'Single-origin espresso every morning',
        tier: 'searchable',
      }) as { id: string };
      modeStatus = 401;
      fetchCalls = 0;
      await semantic.indexer.flushNow();
      assert.equal(fetchCalls, 1, 'HTTP 401 must not retry inline');
      assert.match(semantic.indexer.getStatus().lastError ?? '', /401/);
      await semantic.indexer.flushNow();
      assert.equal(fetchCalls, 1, 'Circuit-broken indexer must NOT fire further HTTP calls until reset');

      // Saving settings resets circuit breaker and drains queued items cleanly.
      modeStatus = 200;
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'model-a',
      });
      await semantic.indexer.flushNow();
      assert.equal(semantic.indexer.getStatus().lastError, undefined);
      const backend = getVectorBackendForStore(store)!;
      assert.equal(backend.getStats().memoryCount, 1);

      // P1-4: Switching model triggers rebuildAll() and deletes stale fingerprints on clean finish.
      await semantic.handlers['embeddings.saveSettings']!({
        enabled: true,
        mode: 'custom',
        protocol: 'openai-embeddings',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'model-b',
      });
      await semantic.indexer.flushNow();
      const statusAfterSwitch = semantic.handlers['embeddings.getStatus']!({}) as {
        stats: { totalVectors: number; staleModelVectors: number; activeModelVectors: number };
      };
      assert.equal(statusAfterSwitch.stats.activeModelVectors, 1);
      assert.equal(
        statusAfterSwitch.stats.staleModelVectors,
        0,
        'P1-4: stale fingerprints must be pruned after clean rebuild',
      );

      // P2-1: memory.invalidate() removes vectors for invalidated memories.
      store.put(STORE_TABLES.bot_sessions, {
        id: 'sess-inv-1',
        version: 1,
        botId: bot.id,
        title: 'Inv',
        purpose: 'chat',
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        nextSeq: 2,
        completedSeq: 1,
      });
      store.put(STORE_TABLES.memories, {
        id: 'mem-to-invalidate',
        version: 1,
        botId: bot.id,
        text: 'Kubernetes cluster orchestration guide',
        tier: 'searchable',
        status: 'active',
        enabled: true,
        sourceRefs: ['sess-inv-1'],
        createdAt: 1000,
        updatedAt: 1000,
      });
      semantic.indexer.enqueueMemory(bot.id, 'mem-to-invalidate');
      await semantic.indexer.flushNow();
      assert.equal(backend.getStats().memoryCount, 2);
      memory.invalidate(bot.id, ['sess-inv-1']);
      assert.equal(backend.getStats().memoryCount, 1, 'P2-1: memory.invalidate() must delete associated vectors');
      assert.ok(savedMem.id);

      // P1-2 (transient 503): retains failed batch items across bounded retries and then evicts cleanly.
      modeStatus = 503;
      semantic.indexer.enqueueMemory(bot.id, savedMem.id);
      // Force content change so hash doesn't skip.
      store.put(STORE_TABLES.memories, {
        ...store.get(STORE_TABLES.memories, savedMem.id)!,
        id: savedMem.id,
        text: 'Updated single-origin espresso tasting notes',
        updatedAt: Date.now() + 100,
      });
      await semantic.indexer.flushNow();
      assert.equal(semantic.indexer.getStatus().queueDepth, 1, 'Transient 503 attempt 1 retains item');
      await semantic.indexer.flushNow();
      assert.equal(semantic.indexer.getStatus().queueDepth, 1, 'Transient 503 attempt 2 retains item');
      await semantic.indexer.flushNow();
      assert.equal(semantic.indexer.getStatus().queueDepth, 0, 'Transient 503 evicts item after MAX_ITEM_RETRIES');

      // P2-4: dedupeByEntityId ensures a single 50-chunk file cannot starve other files out of Top-K slots.
      const dedupeUpserts = [];
      for (let c = 0; c < 50; c += 1) {
        dedupeUpserts.push({
          entityKind: 'project_chunk' as const,
          ownerId: 'prj-dedupe',
          entityId: 'huge-book.md',
          chunkIndex: c,
          startLine: c * 10 + 1,
          endLine: c * 10 + 10,
          modelFingerprint: 'fp-dedupe',
          vector: [1, 0, 0, 0],
          contentSha256: `sha-huge-${c}`,
          updatedAt: 1000 + c,
        });
      }
      dedupeUpserts.push({
        entityKind: 'project_chunk' as const,
        ownerId: 'prj-dedupe',
        entityId: 'other-doc.md',
        chunkIndex: 0,
        startLine: 1,
        endLine: 5,
        modelFingerprint: 'fp-dedupe',
        vector: [0.9, 0.435, 0, 0],
        contentSha256: 'sha-other',
        updatedAt: 2000,
      });
      backend.upsertBatch(dedupeUpserts);

      const dedupedHits = backend.query({
        entityKind: 'project_chunk',
        ownerId: 'prj-dedupe',
        modelFingerprint: 'fp-dedupe',
        queryVector: [1, 0, 0, 0],
        limit: 2,
        dedupeByEntityId: true,
      });
      assert.equal(dedupedHits.length, 2);
      assert.equal(dedupedHits[0]!.entityId, 'huge-book.md');
      assert.equal(dedupedHits[1]!.entityId, 'other-doc.md');

      semantic.indexer.close();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
