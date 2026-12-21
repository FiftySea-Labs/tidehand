import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';

export const MAX_SESSION_HISTORY_FILES = 200;
export const MAX_SESSION_HISTORY_FOLDERS = 50;
export const MAX_SESSIONS_PER_OWNER = 50;

export interface SessionFileHistoryEntry {
  sessionId: string;
  ownerKind: 'bot' | 'project';
  ownerId: string;
  paths: string[];
  folders: string[];
  updatedAt: number;
}

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

function normalizeRelPath(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned.split('/').includes('..')) return undefined;
  return cleaned;
}

function isExcludedPath(relPath: string, excludedSubdirs?: readonly string[]): boolean {
  if (!excludedSubdirs || excludedSubdirs.length === 0) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  for (const rawSub of excludedSubdirs) {
    const sub = rawSub.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
    if (!sub) continue;
    if (norm === sub || norm.startsWith(`${sub}/`)) return true;
  }
  return false;
}

function isContainedInWorkspace(workspaceRoot: string, candidateAbs: string): string | undefined {
  try {
    if (!existsSync(candidateAbs)) return undefined;
    const realRoot = realpathSync(workspaceRoot);
    const realTarget = realpathSync(candidateAbs);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    if (!statSync(realTarget).isFile()) return undefined;
    return rel.replace(/\\/g, '/');
  } catch {
    return undefined;
  }
}

export function readSessionFileHistory(store: Store, sessionId: string): SessionFileHistoryEntry | undefined {
  const db = getDb(store);
  if (!db || !sessionId) return undefined;
  const row = db
    .prepare(
      'SELECT session_id, owner_kind, owner_id, paths_json, folders_json, updated_at FROM session_file_history WHERE session_id = ?',
    )
    .get(sessionId) as
    | {
        session_id?: string;
        owner_kind?: string;
        owner_id?: string;
        paths_json?: string;
        folders_json?: string;
        updated_at?: number;
      }
    | undefined;
  if (!row?.session_id) return undefined;
  try {
    const paths = JSON.parse(String(row.paths_json ?? '[]')) as string[];
    const folders = JSON.parse(String(row.folders_json ?? '[]')) as string[];
    return {
      sessionId: row.session_id,
      ownerKind: row.owner_kind === 'project' ? 'project' : 'bot',
      ownerId: String(row.owner_id ?? ''),
      paths: Array.isArray(paths) ? paths : [],
      folders: Array.isArray(folders) ? folders : [],
      updatedAt: Number(row.updated_at ?? 0),
    };
  } catch {
    return undefined;
  }
}

function appendUniqueCapped(
  list: readonly string[],
  incoming: readonly string[],
  cap: number,
): { next: string[]; changed: boolean } {
  let changed = false;
  const next = [...list];
  for (const item of incoming) {
    const idx = next.indexOf(item);
    if (idx === next.length - 1 && idx >= 0) continue;
    if (idx >= 0) next.splice(idx, 1);
    next.push(item);
    changed = true;
  }
  if (next.length > cap) {
    next.splice(0, next.length - cap);
    changed = true;
  }
  return { next, changed };
}

/**
 * Records verified relative file paths and folder paths touched during a session.
 * Skips disk writes when nothing changed, and evicts the oldest sessions past 50 per owner.
 */
export function recordSessionFileHistory(
  store: Store,
  params: {
    sessionId: string;
    ownerKind: 'bot' | 'project';
    ownerId: string;
    filePaths?: readonly string[];
    folderPaths?: readonly string[];
    nowMs?: number;
  },
): boolean {
  const db = getDb(store);
  if (!db || !params.sessionId || !params.ownerId) return false;

  const cleanFiles = (params.filePaths ?? []).map(normalizeRelPath).filter((p): p is string => Boolean(p));
  const cleanFolders = (params.folderPaths ?? []).map(normalizeRelPath).filter((p): p is string => Boolean(p));
  if (cleanFiles.length === 0 && cleanFolders.length === 0) return false;

  const existing = readSessionFileHistory(store, params.sessionId);
  const filesRes = appendUniqueCapped(existing?.paths ?? [], cleanFiles, MAX_SESSION_HISTORY_FILES);
  const foldersRes = appendUniqueCapped(existing?.folders ?? [], cleanFolders, MAX_SESSION_HISTORY_FOLDERS);
  if (existing && !filesRes.changed && !foldersRes.changed) return false;

  const updatedAt = params.nowMs ?? Date.now();
  db.prepare(
    `INSERT INTO session_file_history (session_id, owner_kind, owner_id, paths_json, folders_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id) DO UPDATE SET
       owner_kind = excluded.owner_kind,
       owner_id = excluded.owner_id,
       paths_json = excluded.paths_json,
       folders_json = excluded.folders_json,
       updated_at = excluded.updated_at`,
  ).run(
    params.sessionId,
    params.ownerKind,
    params.ownerId,
    JSON.stringify(filesRes.next),
    JSON.stringify(foldersRes.next),
    updatedAt,
  );

  // Enforce bounded 50 sessions per owner (evict oldest rows).
  db.prepare(
    `DELETE FROM session_file_history
     WHERE owner_kind = ? AND owner_id = ? AND session_id NOT IN (
       SELECT session_id FROM session_file_history
       WHERE owner_kind = ? AND owner_id = ?
       ORDER BY updated_at DESC
       LIMIT ?
     )`,
  ).run(params.ownerKind, params.ownerId, params.ownerKind, params.ownerId, MAX_SESSIONS_PER_OWNER);

  return true;
}

export function deleteSessionFileHistory(store: Store, sessionId: string): void {
  const db = getDb(store);
  if (!db || !sessionId) return;
  db.prepare('DELETE FROM session_file_history WHERE session_id = ?').run(sessionId);
}

export function deleteOwnerFileHistory(store: Store, ownerKind: 'bot' | 'project', ownerId: string): void {
  const db = getDb(store);
  if (!db || !ownerId) return;
  db.prepare('DELETE FROM session_file_history WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId);
}

/**
 * Resolves a bare filename or partial relative path against:
 * 1. Direct workspace exact match;
 * 2. Current session recorded file paths (suffix / basename match, most recent first);
 * 3. Current session recorded folders (`join(folder, query)`);
 * 4. Up to 50 most recent sessions for the same owner.
 *
 * Every candidate is verified via `realpathSync` containment inside `workspaceRoot`
 * and filtered against `excludedSubdirs`.
 */
export function resolveSessionFilePath(
  store: Store,
  params: {
    workspaceRoot: string;
    ownerKind: 'bot' | 'project';
    ownerId: string;
    sessionId?: string;
    query: string;
    excludedSubdirs?: readonly string[];
    allowOwnerFallback?: boolean;
  },
): { resolvedPath: string; source: 'workspace_exact' | 'session_history' | 'session_folder' | 'owner_history' } | null {
  const cleanQuery = normalizeRelPath(params.query);
  if (!cleanQuery || !params.workspaceRoot) return null;

  const tryRel = (relCandidate: string): string | undefined => {
    if (isExcludedPath(relCandidate, params.excludedSubdirs)) return undefined;
    const verified = isContainedInWorkspace(params.workspaceRoot, resolve(params.workspaceRoot, relCandidate));
    if (!verified || isExcludedPath(verified, params.excludedSubdirs)) return undefined;
    return verified;
  };

  // 1. Exact workspace match
  const exact = tryRel(cleanQuery);
  if (exact) return { resolvedPath: exact, source: 'workspace_exact' };

  const matchesQuery = (recorded: string): boolean => {
    if (recorded === cleanQuery) return true;
    if (recorded.endsWith(`/${cleanQuery}`)) return true;
    if (!cleanQuery.includes('/') && basename(recorded) === cleanQuery) return true;
    return false;
  };

  // 2 & 3. Current session file paths & folders (most recent first)
  if (params.sessionId) {
    const cur = readSessionFileHistory(store, params.sessionId);
    if (cur) {
      for (let i = cur.paths.length - 1; i >= 0; i -= 1) {
        const p = cur.paths[i]!;
        if (!matchesQuery(p)) continue;
        const verified = tryRel(p);
        if (verified) return { resolvedPath: verified, source: 'session_history' };
      }
      for (let i = cur.folders.length - 1; i >= 0; i -= 1) {
        const folder = cur.folders[i]!;
        const verified = tryRel(join(folder, cleanQuery).replace(/\\/g, '/'));
        if (verified) return { resolvedPath: verified, source: 'session_folder' };
      }
    }
  }

  // 4. Fallback to recent 50 sessions of the same owner (disabled for isolated non-owner principals)
  if (params.allowOwnerFallback === false) return null;
  const db = getDb(store);
  if (!db) return null;
  const ownerRows = db
    .prepare(
      `SELECT session_id, paths_json, folders_json
       FROM session_file_history
       WHERE owner_kind = ? AND owner_id = ?
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(params.ownerKind, params.ownerId, MAX_SESSIONS_PER_OWNER) as Array<{
    session_id?: string;
    paths_json?: string;
    folders_json?: string;
  }>;

  for (const row of ownerRows) {
    if (params.sessionId && row.session_id === params.sessionId) continue;
    let paths: string[] = [];
    let folders: string[] = [];
    try {
      paths = JSON.parse(String(row.paths_json ?? '[]')) as string[];
      folders = JSON.parse(String(row.folders_json ?? '[]')) as string[];
    } catch {
      continue;
    }
    for (let i = paths.length - 1; i >= 0; i -= 1) {
      const p = paths[i]!;
      if (!matchesQuery(p)) continue;
      const verified = tryRel(p);
      if (verified) return { resolvedPath: verified, source: 'owner_history' };
    }
    for (let i = folders.length - 1; i >= 0; i -= 1) {
      const folder = folders[i]!;
      const verified = tryRel(join(folder, cleanQuery).replace(/\\/g, '/'));
      if (verified) return { resolvedPath: verified, source: 'owner_history' };
    }
  }

  return null;
}

/**
 * End-to-end handler helper for `workspace.resolveSessionFile`: enforces `chat_isolated`
 * session ownership for non-owner principals, merges matching principal `excludedSubdirs`,
 * and verifies resolved containment inside `primaryRoot`.
 */
export function resolveScopedBotSessionFile(
  store: Store,
  params: {
    botId: string;
    principalId: string;
    sessionId?: string;
    query: string;
    primaryRoot: string;
    exclusionSets: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>;
    isExcluded?: (absPath: string) => boolean;
  },
): { found: false } | { found: true; path: string; relativePath: string; source: string } {
  const isOwner = params.principalId === OWNER_PRINCIPAL_ID;
  if (!isOwner && params.sessionId) {
    const sess = store.get<Item & { botId?: string; ownerPrincipalId?: string; visibility?: string }>(
      STORE_TABLES.bot_sessions,
      params.sessionId,
    );
    if (!sess || sess.botId !== params.botId) return { found: false };
    const sessOwner = sess.ownerPrincipalId ?? OWNER_PRINCIPAL_ID;
    if (sess.visibility !== 'shared' && sessOwner !== params.principalId) return { found: false };
  }
  const matchingExcludedSubdirs: string[] = [];
  for (const entry of params.exclusionSets) {
    try {
      if (realpathSync(entry.rootPath) === params.primaryRoot) {
        matchingExcludedSubdirs.push(...entry.excludedSubdirs);
      }
    } catch {
      // Ignore unavailable exclusion roots.
    }
  }
  const resolved = resolveSessionFilePath(store, {
    workspaceRoot: params.primaryRoot,
    ownerKind: 'bot',
    ownerId: params.botId,
    sessionId: params.sessionId,
    query: params.query,
    excludedSubdirs: matchingExcludedSubdirs,
    allowOwnerFallback: isOwner,
  });
  if (!resolved) return { found: false };
  const fullAbs = join(params.primaryRoot, resolved.resolvedPath);
  if (params.isExcluded?.(fullAbs)) return { found: false };
  return { found: true, path: fullAbs, relativePath: resolved.resolvedPath, source: resolved.source };
}
