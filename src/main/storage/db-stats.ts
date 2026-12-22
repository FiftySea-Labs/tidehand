import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceDbObjectStat, WorkspaceDbStats } from '../../shared/diagnostics';

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function normalizeDbStatObjectName(rawName: string): string {
  if (rawName === 'records_fts' || rawName.startsWith('records_fts_')) {
    return 'records_fts';
  }
  if (
    rawName === 'project_files_fts' ||
    rawName.startsWith('project_files_fts_') ||
    rawName === 'project_file_chunks_fts' ||
    rawName.startsWith('project_file_chunks_fts_')
  ) {
    return 'project_files_fts';
  }
  if (rawName === 'vector_embeddings' || rawName.startsWith('idx_vec_')) {
    return 'vector_embeddings';
  }
  return rawName;
}

/**
 * Collects zero-PII SQLite page utilization, on-disk WAL sizes, and Top-10 `dbstat`
 * table/index breakdowns for diagnostics and support bundles.
 */
export function collectWorkspaceDbStats(db: DatabaseSync, root?: string): WorkspaceDbStats {
  const pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 0);
  const pageCount = Number(
    (db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0,
  );
  const freelistCount = Number(
    (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0,
  );
  const autoVacuum = Number(
    (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0,
  );

  const sqliteBytes = root ? safeFileSize(join(root, 'workspace.sqlite')) : pageSize * pageCount;
  const walBytes = root ? safeFileSize(join(root, 'workspace.sqlite-wal')) : 0;
  const shmBytes = root ? safeFileSize(join(root, 'workspace.sqlite-shm')) : 0;

  let pendingFtsRows = 0;
  try {
    const pendingRow = db.prepare('SELECT COUNT(*) AS cnt FROM records_fts_pending').get() as
      | { cnt?: number }
      | undefined;
    pendingFtsRows = Number(pendingRow?.cnt ?? 0);
  } catch {
    // Table may not exist on pre-v18 fixtures.
  }

  let vectorCount = 0;
  let vectorBytes = 0;
  try {
    const vecRow = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(length(vector_blob)), 0) AS bytes FROM vector_embeddings')
      .get() as { cnt?: number; bytes?: number } | undefined;
    vectorCount = Number(vecRow?.cnt ?? 0);
    vectorBytes = Number(vecRow?.bytes ?? 0);
  } catch {
    // Table may not exist on pre-v22 fixtures.
  }

  let dbstatAvailable = false;
  const topObjects: WorkspaceDbObjectStat[] = [];
  try {
    const rawRows = db
      .prepare(
        'SELECT name, COUNT(*) AS pages, SUM(pgsize) AS total_bytes, SUM(unused) AS unused_bytes FROM dbstat GROUP BY name',
      )
      .all() as Array<{ name?: string; pages?: number; total_bytes?: number; unused_bytes?: number }>;
    dbstatAvailable = true;

    const merged = new Map<string, WorkspaceDbObjectStat>();
    for (const row of rawRows) {
      if (typeof row.name !== 'string' || !row.name) continue;
      const groupName = normalizeDbStatObjectName(row.name);
      const pages = Number(row.pages ?? 0);
      const totalBytes = Number(row.total_bytes ?? 0);
      const unusedBytes = Number(row.unused_bytes ?? 0);
      const prev = merged.get(groupName);
      if (prev) {
        prev.pages += pages;
        prev.totalBytes += totalBytes;
        prev.unusedBytes += unusedBytes;
      } else {
        merged.set(groupName, { name: groupName, pages, totalBytes, unusedBytes });
      }
    }
    topObjects.push(...[...merged.values()].sort((a, b) => b.totalBytes - a.totalBytes).slice(0, 10));
  } catch {
    // Graceful fallback when SQLite is compiled without ENABLE_DBSTAT_VTAB.
  }

  return {
    pageSize,
    pageCount,
    freelistCount,
    freelistBytes: freelistCount * pageSize,
    autoVacuum,
    sqliteBytes,
    walBytes,
    shmBytes,
    pendingFtsRows,
    vectorCount,
    vectorBytes,
    dbstatAvailable,
    topObjects,
  };
}
