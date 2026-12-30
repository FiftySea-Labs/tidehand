import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Store } from '../../../shared/host';
import type {
  ProjectFileFtsEntry,
  ProjectFileFtsHit,
  ProjectFileIndexRecord,
  ProjectRecord,
  ProjectSearchKind,
  ProjectSearchResult,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { normalizeProjectRelPath } from '../../policy/project-scope';
import { findFirstTermIndex, matchesAllTerms, parseFtsQuery } from '../../storage/fts-query';
import { queryProjectFileIndexByProject } from '../../storage/indexed-queries';
import { deleteVectorEmbeddingsForEntity, deleteVectorEmbeddingsForOwner } from '../../storage/vector-store';
import type { SemanticIndexer } from '../semantic-indexer';
import {
  expandCompanionParentRelPaths,
  getProjectIndexInvalidationEpoch,
  indexRecordId,
  invalidateProjectIndexCache,
  listProjectFileRelPaths,
  markProjectIndexSynced,
  prepareIndexPayload,
} from './indexer-core';
import { searchProject, searchProjectHybrid } from './indexer-search';
import { getOrExtractProjectPdfSidecar } from './pdf-sidecar';

export {
  extractMatchedPageFromText,
  getPdfParsedSidecarPath,
  indexSingleProjectFile,
  invalidateProjectIndexCache,
  matchesSearchKinds,
  readPdfParsedSidecar,
  removeSingleProjectFileIndex,
  syncProjectIndex,
} from './indexer-core';
export {
  getProjectPropertiesSummary,
  listProjectBacklinks,
  searchProject,
  searchProjectHybrid,
  type SearchProjectHybridParams,
  type SearchProjectParams,
} from './indexer-search';

const YIELD_EVERY_FILES = 20;
const TX_BATCH_SIZE = 50;
const DEFAULT_INDEX_DEBOUNCE_MS = 500;
const MAX_AUTO_PDF_INDEX_BYTES = 15 * 1024 * 1024;
const MAX_AUTO_PDF_PER_SCAN = 3;
const AUTO_PDF_EXTRACT_TIMEOUT_MS = 8_000;

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function buildFallbackSnippet(entry: ProjectFileFtsEntry, terms: readonly string[]): string {
  for (const src of [entry.body, entry.frontmatterText, entry.title]) {
    const clean = src.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const hit = findFirstTermIndex(clean, terms);
    if (hit.index >= 0) {
      const start = Math.max(0, hit.index - 36);
      const end = Math.min(clean.length, start + 140);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    }
  }
  const fallback = (entry.body || entry.frontmatterText || entry.title).replace(/\s+/g, ' ').trim();
  return fallback.length > 140 ? `${fallback.slice(0, 139)}…` : fallback;
}

interface PendingIndexJob {
  project: ProjectRecord;
  fullScan: boolean;
  relPaths: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface CreateProjectIndexerOptions {
  dataRoot?: string;
  debounceMs?: number;
  now?: () => number;
  semanticIndexer?: SemanticIndexer;
}

/**
 * Host-local asynchronous FTS5 indexer for TideHand Projects.
 * - Never writes SQLite or cache files into user project directories.
 * - Skips unchanged files via `STORE_TABLES.project_file_index`.
 * - Yields every 20 files via `setImmediate` and batches writes in transactions
 *   to avoid event-loop stalls and FTS5 write amplification.
 */
export function createProjectIndexer(store: Store, options: CreateProjectIndexerOptions = {}) {
  const debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_INDEX_DEBOUNCE_MS);
  const nowFn = options.now ?? Date.now;
  const jobs = new Map<string, PendingIndexJob>();
  const runningProjects = new Set<string>();
  const memoryFts = new Map<string, ProjectFileFtsEntry>();
  const failedPdfFingerprints = new Set<string>();
  let closed = false;

  function upsertFts(entry: ProjectFileFtsEntry): void {
    if (store.upsertProjectFileFts) {
      store.upsertProjectFileFts(entry);
    } else {
      memoryFts.set(indexRecordId(entry.projectId, entry.relPath), entry);
    }
  }

  function deleteFts(projectId: string, relPath: string): void {
    if (store.deleteProjectFileFts) {
      store.deleteProjectFileFts(projectId, relPath);
    } else {
      memoryFts.delete(indexRecordId(projectId, relPath));
    }
  }

  function deleteAllFts(projectId: string): void {
    if (store.deleteAllProjectFilesFts) {
      store.deleteAllProjectFilesFts(projectId);
    } else {
      const prefix = `${projectId}:`;
      for (const key of [...memoryFts.keys()]) {
        if (key.startsWith(prefix)) memoryFts.delete(key);
      }
    }
  }

  function searchRawFts(params: { projectId?: string; query: string; limit: number }): ProjectFileFtsHit[] {
    if (store.searchProjectFilesFts) {
      return store.searchProjectFilesFts(params);
    }
    const parsed = parseFtsQuery(params.query);
    if (parsed.allTerms.length === 0) return [];
    const out: ProjectFileFtsHit[] = [];
    for (const entry of memoryFts.values()) {
      if (params.projectId && entry.projectId !== params.projectId) continue;
      const haystack = `${entry.title}\n${entry.frontmatterText}\n${entry.body}`;
      if (!matchesAllTerms(haystack, parsed.allTerms)) continue;
      out.push({
        projectId: entry.projectId,
        relPath: entry.relPath,
        title: entry.title,
        snippet: buildFallbackSnippet(entry, parsed.allTerms),
      });
      if (out.length >= params.limit) break;
    }
    return out;
  }

  function flushBatch(
    upserts: Array<{ record: ProjectFileIndexRecord; fts: ProjectFileFtsEntry }>,
    deletes: Array<{ projectId: string; relPath: string }>,
  ): void {
    if (upserts.length === 0 && deletes.length === 0) return;
    store.transaction(() => {
      for (const item of upserts) {
        store.put<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, item.record);
        upsertFts(item.fts);
        options.semanticIndexer?.enqueueProjectFile(item.record.projectId, item.record.relPath);
      }
      for (const del of deletes) {
        store.remove(STORE_TABLES.project_file_index, indexRecordId(del.projectId, del.relPath));
        deleteFts(del.projectId, del.relPath);
        deleteVectorEmbeddingsForEntity(store, 'project_chunk', del.projectId, del.relPath);
      }
    });
  }

  async function indexProjectNow(
    project: ProjectRecord,
  ): Promise<{ indexed: number; skipped: number; removed: number }> {
    if (closed || !existsSync(project.rootPath)) return { indexed: 0, skipped: 0, removed: 0 };
    let realRoot: string;
    try {
      realRoot = realpathSync(project.rootPath);
    } catch {
      return { indexed: 0, skipped: 0, removed: 0 };
    }

    const startEpoch = getProjectIndexInvalidationEpoch(store, project.id);
    const existingMap = new Map<string, ProjectFileIndexRecord>();
    for (const row of queryProjectFileIndexByProject<ProjectFileIndexRecord>(store, project.id)) {
      existingMap.set(row.relPath, row);
    }

    const diskRelPaths = listProjectFileRelPaths(realRoot);
    const diskSet = new Set(diskRelPaths);
    let indexed = 0;
    let skipped = 0;
    let removed = 0;
    const nowMs = nowFn();

    let pendingUpserts: Array<{ record: ProjectFileIndexRecord; fts: ProjectFileFtsEntry }> = [];
    let pendingDeletes: Array<{ projectId: string; relPath: string }> = [];

    for (let i = 0; i < diskRelPaths.length; i++) {
      if (closed) break;
      const rel = diskRelPaths[i]!;
      const existing = existingMap.get(rel);
      const outcome = prepareIndexPayload(project, realRoot, rel, existing, {
        dataRoot: options.dataRoot,
        nowMs,
      });
      if (outcome.action === 'skip') {
        skipped += 1;
      } else if (outcome.action === 'upsert' && outcome.record && outcome.fts) {
        pendingUpserts.push({ record: outcome.record, fts: outcome.fts });
        indexed += 1;
      } else if (outcome.action === 'delete' && existing) {
        pendingDeletes.push({ projectId: project.id, relPath: rel });
        removed += 1;
      }

      if (pendingUpserts.length + pendingDeletes.length >= TX_BATCH_SIZE) {
        flushBatch(pendingUpserts, pendingDeletes);
        pendingUpserts = [];
        pendingDeletes = [];
      }
      if ((i + 1) % YIELD_EVERY_FILES === 0) {
        await yieldImmediate();
      }
    }

    if (!closed) {
      for (const rel of existingMap.keys()) {
        if (!diskSet.has(rel)) {
          pendingDeletes.push({ projectId: project.id, relPath: rel });
          removed += 1;
          if (pendingUpserts.length + pendingDeletes.length >= TX_BATCH_SIZE) {
            flushBatch(pendingUpserts, pendingDeletes);
            pendingUpserts = [];
            pendingDeletes = [];
          }
        }
      }
    }

    flushBatch(pendingUpserts, pendingDeletes);
    if (!closed && getProjectIndexInvalidationEpoch(store, project.id) === startEpoch) {
      markProjectIndexSynced(project.id, nowMs, store, diskRelPaths.length, startEpoch);
    }

    // Best-effort low-priority extraction for unopened project PDFs (<= 15 MiB) so they become searchable automatically.
    if (!closed && options.dataRoot) {
      const pdfCandidates = queryProjectFileIndexByProject<ProjectFileIndexRecord>(store, project.id)
        .filter(
          (rec) =>
            rec.ext === '.pdf' &&
            !rec.pageCount &&
            rec.size <= MAX_AUTO_PDF_INDEX_BYTES &&
            !failedPdfFingerprints.has(`${project.id}:${rec.relPath}:${rec.mtimeMs}:${rec.size}`),
        )
        .slice(0, MAX_AUTO_PDF_PER_SCAN);
      for (const pdfRec of pdfCandidates) {
        if (closed) break;
        const fp = `${project.id}:${pdfRec.relPath}:${pdfRec.mtimeMs}:${pdfRec.size}`;
        const absPdf = join(realRoot, pdfRec.relPath);
        try {
          const realPdf = realpathSync(absPdf);
          const relCheck = relative(realRoot, realPdf);
          if (isAbsolute(relCheck) || relCheck.startsWith('..') || relCheck.startsWith(`..${sep}`)) {
            failedPdfFingerprints.add(fp);
            continue;
          }
          const st = statSync(realPdf);
          if (!st.isFile() || st.size > MAX_AUTO_PDF_INDEX_BYTES) continue;
          const sidecar = await getOrExtractProjectPdfSidecar({
            dataRoot: options.dataRoot,
            projectId: project.id,
            filePath: realPdf,
            extractOptions: { timeoutMs: AUTO_PDF_EXTRACT_TIMEOUT_MS },
          });
          if (closed) break;
          if (!sidecar.pageCount) {
            failedPdfFingerprints.add(fp);
          } else {
            const refreshed = prepareIndexPayload(project, realRoot, pdfRec.relPath, pdfRec, {
              dataRoot: options.dataRoot,
              nowMs: nowFn(),
              force: true,
            });
            if (refreshed.action === 'upsert' && refreshed.record && refreshed.fts) {
              flushBatch([{ record: refreshed.record, fts: refreshed.fts }], []);
            }
          }
        } catch {
          if (failedPdfFingerprints.size > 500) failedPdfFingerprints.clear();
          failedPdfFingerprints.add(fp);
        }
        await yieldImmediate();
      }
    }

    return { indexed, skipped, removed };
  }

  async function indexRelPathsNow(
    project: ProjectRecord,
    relPaths: readonly string[],
    opts?: { force?: boolean },
  ): Promise<void> {
    if (closed || relPaths.length === 0 || !existsSync(project.rootPath)) return;
    let realRoot: string;
    try {
      realRoot = realpathSync(project.rootPath);
    } catch {
      return;
    }

    const expanded = expandCompanionParentRelPaths(realRoot, relPaths);
    let pendingUpserts: Array<{ record: ProjectFileIndexRecord; fts: ProjectFileFtsEntry }> = [];
    let pendingDeletes: Array<{ projectId: string; relPath: string }> = [];
    let count = 0;
    const nowMs = nowFn();

    for (const rel of expanded) {
      if (closed) break;
      const existing = store.get<ProjectFileIndexRecord>(
        STORE_TABLES.project_file_index,
        indexRecordId(project.id, rel),
      );
      const outcome = prepareIndexPayload(project, realRoot, rel, existing, {
        dataRoot: options.dataRoot,
        nowMs,
        force: opts?.force,
      });
      if (outcome.action === 'upsert' && outcome.record && outcome.fts) {
        pendingUpserts.push({ record: outcome.record, fts: outcome.fts });
      } else if (outcome.action === 'delete' && existing) {
        pendingDeletes.push({ projectId: project.id, relPath: rel });
      }
      count += 1;
      if (pendingUpserts.length + pendingDeletes.length >= TX_BATCH_SIZE) {
        flushBatch(pendingUpserts, pendingDeletes);
        pendingUpserts = [];
        pendingDeletes = [];
      }
      if (count % YIELD_EVERY_FILES === 0) {
        await yieldImmediate();
      }
    }
    flushBatch(pendingUpserts, pendingDeletes);
    invalidateProjectIndexCache(project.id);
  }

  async function drainJob(projectId: string): Promise<void> {
    if (closed || runningProjects.has(projectId)) return;
    const job = jobs.get(projectId);
    if (!job) return;
    jobs.delete(projectId);
    runningProjects.add(projectId);
    try {
      if (job.fullScan) {
        await indexProjectNow(job.project);
      } else {
        await indexRelPathsNow(job.project, [...job.relPaths]);
      }
    } catch {
      // Best-effort background indexing; never crash host event loop.
    } finally {
      runningProjects.delete(projectId);
      if (!closed && jobs.has(projectId)) {
        const queued = jobs.get(projectId)!;
        if (!queued.timer) {
          queued.timer = setTimeout(() => {
            queued.timer = undefined;
            void drainJob(projectId);
          }, debounceMs);
          queued.timer.unref?.();
        }
      }
    }
  }

  function scheduleJob(project: ProjectRecord, relPaths: readonly string[], fullScan: boolean): void {
    if (closed) return;
    let job = jobs.get(project.id);
    if (!job) {
      job = { project, fullScan, relPaths: new Set() };
      jobs.set(project.id, job);
    } else {
      job.project = project;
      if (fullScan) job.fullScan = true;
    }
    if (!job.fullScan) {
      for (const rel of relPaths) {
        const clean = normalizeProjectRelPath(rel);
        if (clean) job.relPaths.add(clean);
      }
    }
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      job!.timer = undefined;
      void drainJob(project.id);
    }, debounceMs);
    job.timer.unref?.();
  }

  function scheduleFullIndex(project: ProjectRecord): void {
    scheduleJob(project, [], true);
  }

  function scheduleDelta(project: ProjectRecord, relPaths: readonly string[], fullRefresh = false): void {
    invalidateProjectIndexCache(project.id);
    if (fullRefresh || relPaths.length === 0) {
      scheduleJob(project, [], true);
    } else {
      scheduleJob(project, relPaths, false);
    }
  }

  async function indexFileNow(project: ProjectRecord, relPath: string, opts?: { force?: boolean }): Promise<void> {
    await indexRelPathsNow(project, [relPath], opts);
  }

  function removeProjectIndex(projectId: string): void {
    const job = jobs.get(projectId);
    if (job?.timer) clearTimeout(job.timer);
    jobs.delete(projectId);
    invalidateProjectIndexCache(projectId);
    store.transaction(() => {
      for (const row of queryProjectFileIndexByProject<ProjectFileIndexRecord>(store, projectId)) {
        store.remove(STORE_TABLES.project_file_index, row.id);
      }
      deleteAllFts(projectId);
      deleteVectorEmbeddingsForOwner(store, 'project_chunk', projectId);
    });
  }

  function search(
    params: import('../../../shared/projects').ProjectSearchOptions & {
      principalId?: string;
      aclVersion?: number;
      project: ProjectRecord;
      query: string;
      kinds?: readonly ProjectSearchKind[];
      limit?: number;
      dirPrefix?: string;
      ext?: string;
      dateFrom?: string;
      dateTo?: string;
      properties?: Record<string, string>;
      excludedSubdirs?: readonly string[];
    },
  ): ProjectSearchResult {
    return searchProject(store, params.project, {
      mode: params.mode,
      cursor: params.cursor,
      principalId: params.principalId,
      aclVersion: params.aclVersion,
      dirPrefixes: params.dirPrefixes,
      recentPaths: params.recentPaths,
      query: params.query,
      kinds: params.kinds,
      limit: params.limit,
      dirPrefix: params.dirPrefix,
      ext: params.ext,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      properties: params.properties,
      excludedSubdirs: params.excludedSubdirs,
      dataRoot: options.dataRoot,
      searchFtsOverride: searchRawFts,
    });
  }

  async function searchHybrid(params: {
    principalId?: string;
    project: ProjectRecord;
    query: string;
    kinds?: readonly ProjectSearchKind[];
    limit?: number;
    dirPrefix?: string;
    ext?: string;
    dateFrom?: string;
    dateTo?: string;
    properties?: Record<string, string>;
    excludedSubdirs?: readonly string[];
  }): Promise<ProjectSearchResult> {
    return await searchProjectHybrid(store, params.project, {
      principalId: params.principalId,
      query: params.query,
      kinds: params.kinds,
      limit: params.limit,
      dirPrefix: params.dirPrefix,
      ext: params.ext,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      properties: params.properties,
      excludedSubdirs: params.excludedSubdirs,
      dataRoot: options.dataRoot,
      searchFtsOverride: searchRawFts,
      semanticIndexer: options.semanticIndexer,
    });
  }

  function isSemanticSearchEnabled(): boolean {
    return options.semanticIndexer?.isEnabledSync() === true;
  }

  function enqueueSemanticFile(projectId: string, relPath: string): void {
    options.semanticIndexer?.enqueueProjectFile(projectId, relPath);
  }

  function enqueueSemanticProject(projectId: string): void {
    options.semanticIndexer?.enqueueProjectFull(projectId);
  }

  function close(): void {
    closed = true;
    for (const job of jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
    }
    jobs.clear();
  }

  return {
    scheduleFullIndex,
    scheduleDelta,
    indexProjectNow,
    indexFileNow,
    removeProjectIndex,
    search,
    searchHybrid,
    isSemanticSearchEnabled,
    enqueueSemanticFile,
    enqueueSemanticProject,
    close,
  };
}

export type ProjectIndexer = ReturnType<typeof createProjectIndexer>;
