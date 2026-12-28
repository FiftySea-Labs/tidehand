import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import { isProjectMetadataRelPath } from '../policy/project-scope';
import { OWNER_PRINCIPAL_ID, type RemoteAclStore } from '../remote/acl';
import {
  buildWorkspaceContainsExcludedPredicate,
  buildWorkspaceExclusionPredicate,
  resolveEffectiveBotWorkspacePathInStore,
  resolveExclusionsForPrincipalInStore,
} from './workspace-files-scope';
import { integer, optionalText, text } from './common';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';
import {
  createWorkspaceFileOpsHandlers,
  validateWorkspaceEntryName,
  type WorkspaceFilePreviewPayload,
} from './workspace-files-ops';
import { createWorkspaceWatcher } from './workspace-watcher';
import { resolveScopedBotSessionFile } from './session-file-history';
import {
  allocateUniqueRootLabel,
  createBoundWorkspaceFileResolver,
  resolveApprovedExternalTokenPath,
  type WorkspaceResolveFileResult,
} from './workspace-file-resolver';
import { STORE_TABLES } from '../../shared/store-tables';

export { validateWorkspaceEntryName, type WorkspaceFilePreviewPayload, type WorkspaceResolveFileResult };

const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.vite',
  '.next',
  '.worktree',
  '.DS_Store',
  '.turbo',
  'coverage',
]);
const ALWAYS_HIDDEN_OS_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const MAX_DEPTH = 4;
const MAX_SCAN_ENTRIES = 250;
const MAX_QUERY_SCAN_ENTRIES = 4_000;
const MAX_LIGHT_EDIT_BYTES = 256 * 1024;
const MAX_LIST_DIR_ENTRIES = 1_000;
const DEFAULT_LIST_DIR_ENTRIES = 500;

function normalizeSearchText(value: string): string {
  return value.normalize('NFC').replace(/\\/g, '/').toLowerCase();
}

function basenameMatchRank(name: string, normalizedQuery: string): number {
  const normName = normalizeSearchText(name);
  if (normName === normalizedQuery) return 0;
  const dot = normName.lastIndexOf('.');
  const stem = dot > 0 ? normName.slice(0, dot) : normName;
  if (stem === normalizedQuery) return 1;
  if (normName.startsWith(normalizedQuery)) return 2;
  return 3;
}

function pathMatchRank(displayPath: string, normalizedQuery: string): number {
  const normPath = normalizeSearchText(displayPath);
  if (normPath === normalizedQuery) return 0;
  if (normPath.endsWith(`/${normalizedQuery}`)) return 1;
  if (normPath.startsWith(normalizedQuery)) return 2;
  return 3;
}

export type WorkspaceFileEntry = {
  path: string;
  displayPath: string;
  name: string;
  rootLabel: string;
  size: number;
  mtimeMs?: number;
  kind: 'file' | 'directory';
  depth?: number;
  writable?: boolean;
  isRoot?: boolean;
};

export interface CreateWorkspaceFilesOptions {
  dataRoot?: string;
  aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  trashItem?: (targetPath: string) => Promise<void>;
  notifyWorkspaceChanged?: () => void;
}

type GrantRow = Item & {
  executor?: { kind?: string; id?: string };
  toolName?: string;
  resourcePath?: string;
  revoked?: boolean;
};

async function resolveApprovedRootsAsync(
  store: Store,
  botId: string,
  workspacePath?: string,
): Promise<Array<{ root: string; label: string; writable: boolean }>> {
  const seen = new Set<string>();
  const usedLabels = new Set<string>();
  const roots: Array<{ root: string; label: string; writable: boolean }> = [];

  const pushRoot = async (candidate: string | undefined, writable: boolean) => {
    if (!candidate) return;
    try {
      const real = await realpath(candidate);
      const info = await stat(real);
      if (!info.isDirectory()) return;
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: allocateUniqueRootLabel(usedLabels, real), writable });
    } catch {
      // Ignore inaccessible or deleted directories.
    }
  };

  await pushRoot(workspacePath, true);
  for (const grant of store.list<GrantRow>(STORE_TABLES.grants)) {
    if (grant.revoked) continue;
    if (grant.executor?.kind === 'bot' && grant.executor?.id === botId && grant.toolName === 'read_file') {
      await pushRoot(grant.resourcePath, false);
    }
  }
  return roots;
}

function resolveApprovedRoots(
  store: Store,
  botId: string,
  workspacePath?: string,
): Array<{ root: string; label: string; writable: boolean }> {
  const seen = new Set<string>();
  const usedLabels = new Set<string>();
  const roots: Array<{ root: string; label: string; writable: boolean }> = [];

  const pushRoot = (candidate: string | undefined, writable: boolean) => {
    if (!candidate) return;
    try {
      const real = realpathSync(candidate);
      if (!statSync(real).isDirectory()) return;
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: allocateUniqueRootLabel(usedLabels, real), writable });
    } catch {
      // Ignore inaccessible or deleted directories.
    }
  };

  pushRoot(workspacePath, true);
  for (const grant of store.list<GrantRow>(STORE_TABLES.grants)) {
    if (grant.revoked) continue;
    if (grant.executor?.kind === 'bot' && grant.executor?.id === botId && grant.toolName === 'read_file') {
      pushRoot(grant.resourcePath, false);
    }
  }
  return roots;
}

function resolveScopedRootsForDisplayPath(
  requestedPath: string,
  roots: ReadonlyArray<{ root: string; label: string; writable: boolean }>,
): { candidatePath: string; scopedRoots: ReadonlyArray<{ root: string; label: string; writable: boolean }> } {
  if (isAbsolute(requestedPath) || roots.length <= 1) {
    return { candidatePath: requestedPath, scopedRoots: roots };
  }
  const cleaned = requestedPath.replace(/^\/+/, '');
  const slash = cleaned.indexOf('/');
  const prefix = slash >= 0 ? cleaned.slice(0, slash) : cleaned;
  const matchRoot = roots.find((r) => r.label === prefix);
  if (!matchRoot) {
    return { candidatePath: cleaned, scopedRoots: roots };
  }
  return {
    candidatePath: slash >= 0 ? cleaned.slice(slash + 1) : '',
    scopedRoots: [matchRoot],
  };
}

function resolveDirectoryTargetInRoots(
  requestedPath: string,
  roots: ReadonlyArray<{ root: string; label: string; writable: boolean }>,
  requireWritable: boolean,
): { realPath: string; relPath: string; matchedRoot: { root: string; label: string; writable: boolean } } {
  if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    const primary = roots[0]!;
    if (requireWritable && !primary.writable) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    return { realPath: primary.root, relPath: '', matchedRoot: primary };
  }

  const { candidatePath, scopedRoots } = resolveScopedRootsForDisplayPath(trimmed, roots);
  const primary = scopedRoots[0]!;
  const candidate = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : candidatePath
      ? resolve(primary.root, candidatePath)
      : primary.root;

  let realPath: string;
  let info: import('node:fs').Stats;
  try {
    realPath = realpathSync(candidate);
    info = statSync(realPath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isDirectory()) throw new HostError('INVALID_DIRECTORY');

  const matchedRoot = scopedRoots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  if (requireWritable && !matchedRoot.writable) throw new HostError('RESOURCE_OUT_OF_SCOPE');

  const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (relPath.startsWith('..') || (relPath && isSensitiveWorkspacePath(relPath))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
  return { realPath, relPath, matchedRoot };
}

function resolveTargetInRoots(
  requestedPath: string,
  roots: ReadonlyArray<{ root: string; label: string; writable: boolean }>,
  requireWritable: boolean,
): { realPath: string; relPath: string; matchedRoot: { root: string; label: string; writable: boolean } } {
  const { candidatePath, scopedRoots } = resolveScopedRootsForDisplayPath(requestedPath, roots);
  const primary = scopedRoots[0];
  let candidate: string;
  if (isAbsolute(candidatePath)) {
    candidate = resolve(candidatePath);
  } else {
    if (!primary) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    candidate = resolve(primary.root, candidatePath);
  }

  let realPath: string;
  if (existsSync(candidate)) {
    try {
      realPath = realpathSync(candidate);
    } catch {
      throw new HostError('RESOURCE_UNREADABLE');
    }
  } else if (requireWritable) {
    let probe = dirname(candidate);
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    let realProbe: string;
    try {
      realProbe = realpathSync(probe);
    } catch {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    const primaryMatch = scopedRoots.find((r) => r.writable && within(r.root, realProbe));
    if (!primaryMatch || !within(primaryMatch.root, candidate)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    realPath = candidate;
  } else {
    throw new HostError('RESOURCE_UNREADABLE');
  }

  const matchedRoot = scopedRoots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  if (requireWritable && !matchedRoot.writable) throw new HostError('RESOURCE_OUT_OF_SCOPE');

  const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (!relPath || relPath.startsWith('..') || isSensitiveWorkspacePath(relPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
  return { realPath, relPath, matchedRoot };
}

/**
 * Enumerates, previews, and light-edits files strictly within a BOT's bound
 * workspace and explicitly authorized read_file folders, blocking symlink
 * escapes and sensitive credential paths.
 */
const ENTRY_STAT_CONCURRENCY = 8;

export type ResolvedDirEntry = {
  name: string;
  real: string;
  rel: string;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
  mtimeMs: number;
};

/**
 * Resolves `realpath` + `stat` for visible directory entries with bounded concurrency,
 * truncating to `remainingBudget` before issuing filesystem I/O so huge flat directories
 * never trigger unbounded `realpath`/`stat` spikes.
 */
export async function resolveEntriesConcurrently(
  root: string,
  currentDir: string,
  entries: Array<{ name: string }>,
  remainingBudget?: number,
  includeHidden = false,
  isExcluded?: (candidatePath: string) => boolean,
): Promise<{ resolved: ResolvedDirEntry[]; truncatedByBudget: boolean }> {
  const visible = entries.filter((entry) => {
    if (ALWAYS_HIDDEN_OS_NAMES.has(entry.name)) return false;
    if (isExcluded?.(join(currentDir, entry.name))) return false;
    if (includeHidden) return true;
    return !IGNORED_NAMES.has(entry.name) && !entry.name.startsWith('.');
  });
  if (!visible.length) return { resolved: [], truncatedByBudget: false };
  const hasBudget = typeof remainingBudget === 'number' && Number.isFinite(remainingBudget);
  const budgetCap = hasBudget ? Math.max(0, Math.floor(remainingBudget)) : visible.length;
  const truncatedByBudget = hasBudget && visible.length > budgetCap;
  const bounded = truncatedByBudget ? visible.slice(0, budgetCap) : visible;
  if (!bounded.length) return { resolved: [], truncatedByBudget };
  const results: Array<ResolvedDirEntry | null> = new Array(bounded.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(ENTRY_STAT_CONCURRENCY, bounded.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < bounded.length) {
        const idx = cursor++;
        const entry = bounded[idx]!;
        const candidate = join(currentDir, entry.name);
        try {
          const real = await realpath(candidate);
          if (!within(root, real)) continue;
          if (isExcluded?.(real)) continue;
          const info = await stat(real);
          const rel = relative(root, real).replace(/\\/g, '/');
          if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
          results[idx] = {
            name: entry.name,
            real,
            rel,
            isDirectory: info.isDirectory(),
            isFile: info.isFile(),
            size: info.size,
            mtimeMs: Math.round(info.mtimeMs),
          };
        } catch {
          // Skip broken symlinks or inaccessible entries.
        }
      }
    }),
  );
  return {
    resolved: results.filter((entry): entry is ResolvedDirEntry => entry !== null),
    truncatedByBudget,
  };
}

export function createWorkspaceFiles(
  store: Store,
  getBot: (botId: string) => { id: string; workspacePath?: string },
  options?: CreateWorkspaceFilesOptions,
) {
  const watcher = createWorkspaceWatcher(options?.notifyWorkspaceChanged);

  function extractPrincipalId(input?: Record<string, unknown>): string {
    if (!input) return OWNER_PRINCIPAL_ID;
    const origin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const fromOrigin = typeof origin?.principalId === 'string' ? origin.principalId.trim() : '';
    if (fromOrigin) return fromOrigin;
    const explicit = typeof input.principalId === 'string' ? input.principalId.trim() : '';
    return explicit || OWNER_PRINCIPAL_ID;
  }

  function resolveEffectiveBotWorkspacePath(
    botId: string,
    principalId: string,
    rawWorkspacePath?: string,
    sessionId?: string,
  ): string | undefined {
    return resolveEffectiveBotWorkspacePathInStore({
      store,
      aclStore: options?.aclStore,
      botId,
      principalId,
      rawWorkspacePath,
      sessionId,
    });
  }

  const buildExclusionPredicate = (principalId: string) =>
    buildWorkspaceExclusionPredicate(resolveExclusionsForPrincipalInStore(store, options?.aclStore, principalId));
  const buildContainsExcludedPredicate = (principalId: string) =>
    buildWorkspaceContainsExcludedPredicate(
      resolveExclusionsForPrincipalInStore(store, options?.aclStore, principalId),
    );

  function buildDisplayPath(
    roots: ReadonlyArray<{ root: string; label: string; writable: boolean }>,
    rootLabel: string,
    relPath: string,
  ): string {
    if (roots.length <= 1) return relPath;
    return relPath ? `${rootLabel}/${relPath}` : rootLabel;
  }

  function resolveApprovedPath(
    botId: string,
    requestedPath: string,
    requireWritable = false,
    opts?: { fileToken?: string; principalId?: string },
  ): {
    realPath: string;
    relPath: string;
    displayPath: string;
    matchedRoot: { root: string; label: string; writable: boolean };
    isRoot: boolean;
    isExternal?: boolean;
  } {
    if (opts?.fileToken) {
      try {
        return resolveApprovedExternalTokenPath(
          botId,
          opts.fileToken,
          opts.principalId ?? OWNER_PRINCIPAL_ID,
          requireWritable,
        );
      } catch (err) {
        throw new HostError(
          err instanceof Error && err.message === 'RESOURCE_OUT_OF_SCOPE' ? 'RESOURCE_OUT_OF_SCOPE' : 'FILE_NOT_FOUND',
        );
      }
    }
    const bot = getBot(botId);
    const roots = resolveApprovedRoots(store, botId, bot.workspacePath);
    if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
    const trimmed = requestedPath.trim();
    if (!trimmed) {
      const primary = roots[0]!;
      if (requireWritable && !primary.writable) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      return {
        realPath: primary.root,
        relPath: '',
        displayPath: roots.length > 1 ? primary.label : '',
        matchedRoot: primary,
        isRoot: true,
      };
    }
    const { candidatePath, scopedRoots } = resolveScopedRootsForDisplayPath(trimmed, roots);
    if (!candidatePath && scopedRoots.length === 1) {
      const matchedRoot = scopedRoots[0]!;
      if (requireWritable && !matchedRoot.writable) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      return {
        realPath: matchedRoot.root,
        relPath: '',
        displayPath: roots.length > 1 ? matchedRoot.label : '',
        matchedRoot,
        isRoot: true,
      };
    }
    const resolved = resolveTargetInRoots(trimmed, roots, requireWritable);
    return {
      ...resolved,
      displayPath: buildDisplayPath(roots, resolved.matchedRoot.label, resolved.relPath),
      isRoot: resolved.realPath === resolved.matchedRoot.root,
    };
  }
  const handlers: Handlers = {
    'workspace.listFiles': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const isExcluded = buildExclusionPredicate(principalId);
      const query = normalizeSearchText(optionalText(input.query, 'query', 160) ?? '');
      const limit = input.limit === undefined ? 40 : integer(input.limit, 'limit', 1, 100);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = await resolveApprovedRootsAsync(store, botId, effectiveWsPath);
      if (!roots.length) return { roots: [], items: [] as WorkspaceFileEntry[] };

      const isPathQuery = query.includes('/');
      const scanCap = query ? MAX_QUERY_SCAN_ENTRIES : MAX_SCAN_ENTRIES;
      const basenameMatches: WorkspaceFileEntry[] = [];
      const pathMatches: WorkspaceFileEntry[] = [];
      let exactBasenameCount = 0;
      let scanned = 0;

      const shouldStop = () => scanned >= scanCap || (query && !isPathQuery ? exactBasenameCount >= limit : false);

      const walk = async (root: string, rootLabel: string, writable: boolean, currentDir: string, depth: number) => {
        if (depth > MAX_DEPTH || shouldStop()) return;
        let entries: import('node:fs').Dirent[];
        try {
          entries = await readdir(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const { resolved } = await resolveEntriesConcurrently(
          root,
          currentDir,
          entries,
          scanCap - scanned,
          false,
          isExcluded,
        );
        for (const entry of resolved) {
          if (shouldStop()) break;
          scanned++;
          if (entry.isDirectory) {
            if (depth < MAX_DEPTH) await walk(root, rootLabel, writable, entry.real, depth + 1);
            continue;
          }
          if (!entry.isFile) continue;
          const displayPath = roots.length > 1 ? `${rootLabel}/${entry.rel}` : entry.rel;
          const item: WorkspaceFileEntry = {
            path: entry.real,
            displayPath,
            name: entry.name,
            rootLabel,
            size: entry.size,
            mtimeMs: entry.mtimeMs,
            kind: 'file',
            writable,
          };
          if (!query) {
            basenameMatches.push(item);
          } else if (!isPathQuery && normalizeSearchText(entry.name).includes(query)) {
            basenameMatches.push(item);
            if (normalizeSearchText(entry.name) === query) {
              exactBasenameCount++;
            }
          } else if (normalizeSearchText(displayPath).includes(query)) {
            pathMatches.push(item);
          }
        }
      };

      for (const entry of roots) await walk(entry.root, entry.label, entry.writable, entry.root, 0);
      basenameMatches.sort((a, b) => {
        if (query) {
          const rankDiff = basenameMatchRank(a.name, query) - basenameMatchRank(b.name, query);
          if (rankDiff !== 0) return rankDiff;
        }
        return a.displayPath.localeCompare(b.displayPath);
      });
      pathMatches.sort((a, b) => {
        if (query) {
          const rankDiff = pathMatchRank(a.displayPath, query) - pathMatchRank(b.displayPath, query);
          if (rankDiff !== 0) return rankDiff;
        }
        return a.displayPath.localeCompare(b.displayPath);
      });

      return {
        roots: roots.map((r) => r.label),
        items: [...basenameMatches, ...pathMatches].slice(0, limit),
      };
    },

    'workspace.tree': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const isExcluded = buildExclusionPredicate(principalId);
      const query = normalizeSearchText(optionalText(input.query, 'query', 160) ?? '');
      const maxDepth = input.maxDepth === undefined ? 3 : integer(input.maxDepth, 'maxDepth', 1, MAX_DEPTH);
      const limit = input.limit === undefined ? 120 : integer(input.limit, 'limit', 1, 250);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = await resolveApprovedRootsAsync(store, botId, effectiveWsPath);
      if (!roots.length) return { roots: [], items: [] as WorkspaceFileEntry[], truncated: false };

      const isPathQuery = query.includes('/');
      const scanCap = query ? MAX_QUERY_SCAN_ENTRIES : MAX_SCAN_ENTRIES;
      const basenameMatches: WorkspaceFileEntry[] = [];
      const pathMatches: WorkspaceFileEntry[] = [];
      let scanned = 0;
      let truncated = false;

      const shouldStop = () =>
        scanned >= scanCap ||
        (query
          ? isPathQuery
            ? pathMatches.length >= limit
            : basenameMatches.length >= limit
          : basenameMatches.length >= limit);

      const walk = async (root: string, rootLabel: string, writable: boolean, currentDir: string, depth: number) => {
        if (depth > maxDepth || shouldStop()) {
          if (shouldStop()) truncated = true;
          return;
        }
        let entries: import('node:fs').Dirent[];
        try {
          entries = await readdir(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        // Directories first, then alphabetical files.
        entries.sort((a, b) => {
          const aDir = a.isDirectory() ? 0 : 1;
          const bDir = b.isDirectory() ? 0 : 1;
          return aDir - bDir || a.name.localeCompare(b.name);
        });
        const { resolved, truncatedByBudget } = await resolveEntriesConcurrently(
          root,
          currentDir,
          entries,
          scanCap - scanned,
          false,
          isExcluded,
        );
        if (truncatedByBudget) truncated = true;
        for (const entry of resolved) {
          if (shouldStop()) {
            truncated = true;
            break;
          }
          scanned++;
          const displayPath = roots.length > 1 ? `${rootLabel}/${entry.rel}` : entry.rel;
          const normName = query ? normalizeSearchText(entry.name) : '';
          const normPath = query ? normalizeSearchText(displayPath) : '';
          const basenameHit = !query || (!isPathQuery && normName.includes(query));
          const pathHit = Boolean(query) && !basenameHit && normPath.includes(query);
          if (entry.isDirectory) {
            if (basenameHit || pathHit) {
              const dirItem: WorkspaceFileEntry = {
                path: entry.real,
                displayPath,
                name: entry.name,
                rootLabel,
                size: 0,
                mtimeMs: entry.mtimeMs,
                kind: 'directory',
                depth,
                writable,
              };
              if (basenameHit) basenameMatches.push(dirItem);
              else if (pathMatches.length < limit) pathMatches.push(dirItem);
              else truncated = true;
            }
            if (depth < maxDepth) await walk(root, rootLabel, writable, entry.real, depth + 1);
            continue;
          }
          if (!entry.isFile) continue;
          if (basenameHit || pathHit) {
            const fileItem: WorkspaceFileEntry = {
              path: entry.real,
              displayPath,
              name: entry.name,
              rootLabel,
              size: entry.size,
              mtimeMs: entry.mtimeMs,
              kind: 'file',
              depth,
              writable,
            };
            if (basenameHit) basenameMatches.push(fileItem);
            else if (pathMatches.length < limit) pathMatches.push(fileItem);
            else truncated = true;
          }
        }
      };

      for (const entry of roots) await walk(entry.root, entry.label, entry.writable, entry.root, 0);
      const merged = [...basenameMatches, ...pathMatches];
      if (merged.length > limit) truncated = true;
      return {
        roots: roots.map((r) => r.label),
        items: merged.slice(0, limit),
        truncated,
      };
    },

    'workspace.listDir': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const isExcluded = buildExclusionPredicate(principalId);
      const rawDirPath = optionalText(input.dirPath, 'dirPath', 4096) ?? '';
      const includeHidden = input.includeHidden === true;
      const limit =
        input.limit === undefined ? DEFAULT_LIST_DIR_ENTRIES : integer(input.limit, 'limit', 1, MAX_LIST_DIR_ENTRIES);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = await resolveApprovedRootsAsync(store, botId, effectiveWsPath);
      if (!roots.length) {
        return {
          roots: [] as Array<{ label: string; writable: boolean }>,
          dirPath: '',
          entries: [] as WorkspaceFileEntry[],
          truncated: false,
        };
      }

      const rootSummaries = roots.map((r) => ({ label: r.label, writable: r.writable }));
      if (!rawDirPath && roots.length > 1) {
        const rootEntries: WorkspaceFileEntry[] = await Promise.all(
          roots.map(async (entry) => {
            let mtimeMs = 0;
            try {
              mtimeMs = Math.round((await stat(entry.root)).mtimeMs);
            } catch {
              // Ignore transient stat error.
            }
            return {
              path: entry.root,
              displayPath: entry.label,
              name: entry.label,
              rootLabel: entry.label,
              size: 0,
              mtimeMs,
              kind: 'directory',
              writable: entry.writable,
              isRoot: true,
            };
          }),
        );
        return {
          roots: rootSummaries,
          dirPath: '',
          entries: rootEntries,
          truncated: false,
        };
      }

      const target = resolveDirectoryTargetInRoots(rawDirPath, roots, false);
      if (isExcluded?.(target.realPath)) {
        throw new HostError('FILE_NOT_FOUND');
      }
      let rawEntries: import('node:fs').Dirent[];
      try {
        rawEntries = await readdir(target.realPath, { withFileTypes: true });
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      rawEntries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

      const { resolved, truncatedByBudget } = await resolveEntriesConcurrently(
        target.matchedRoot.root,
        target.realPath,
        rawEntries,
        limit,
        includeHidden,
        isExcluded,
      );
      const items: WorkspaceFileEntry[] = resolved
        .filter((entry) => entry.isDirectory || entry.isFile)
        .map((entry) => ({
          path: entry.real,
          displayPath: buildDisplayPath(roots, target.matchedRoot.label, entry.rel),
          name: entry.name,
          rootLabel: target.matchedRoot.label,
          size: entry.isFile ? entry.size : 0,
          mtimeMs: entry.mtimeMs,
          kind: entry.isDirectory ? 'directory' : 'file',
          writable: target.matchedRoot.writable,
        }));

      items.sort((a, b) => {
        const aDir = a.kind === 'directory' ? 0 : 1;
        const bDir = b.kind === 'directory' ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

      return {
        roots: rootSummaries,
        dirPath: buildDisplayPath(roots, target.matchedRoot.label, target.relPath),
        entries: items,
        truncated: truncatedByBudget,
      };
    },

    ...createWorkspaceFileOpsHandlers({
      getApprovedRoots: (botId, input) => {
        const principalId = extractPrincipalId(input);
        const sessionId = optionalText(input?.sessionId, 'sessionId', 200);
        const effectiveWsPath = resolveEffectiveBotWorkspacePath(
          botId,
          principalId,
          getBot(botId).workspacePath,
          sessionId,
        );
        return resolveApprovedRoots(store, botId, effectiveWsPath);
      },
      isExcludedForInput: (_botId, candidatePath, input) => {
        const isExcluded = buildExclusionPredicate(extractPrincipalId(input));
        return Boolean(isExcluded?.(candidatePath));
      },
      containsExcludedForInput: (_botId, candidatePath, input) => {
        const containsExcluded = buildContainsExcludedPredicate(extractPrincipalId(input));
        return Boolean(containsExcluded?.(candidatePath));
      },
      resolveTargetInRoots,
      resolveDirectoryTargetInRoots,
      buildDisplayPath,
      dataRoot: options?.dataRoot,
      trashItem: options?.trashItem,
      notifyWorkspaceChanged: options?.notifyWorkspaceChanged,
      resolveFileForInput: createBoundWorkspaceFileResolver({
        store,
        getBot: (id) => getBot(id) as { workspacePath?: string; permissionMode?: string },
        extractPrincipalId,
        resolveEffectiveBotWorkspacePath,
        resolveApprovedRootsAsync: (id, ws) => resolveApprovedRootsAsync(store, id, ws),
        resolveExclusionsForPrincipal: (pid) => resolveExclusionsForPrincipalInStore(store, options?.aclStore, pid),
        buildExclusionPredicate,
      }),
    }),

    'workspace.watchStart': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = resolveApprovedRoots(store, botId, effectiveWsPath);
      if (!roots.length) return { watchId: '', active: false };
      const origin = input.origin && typeof input.origin === 'object' ? (input.origin as Data) : undefined;
      const originDeviceId =
        typeof origin?.deviceId === 'string' && origin.deviceId.trim() ? origin.deviceId.trim() : undefined;
      const ownerKey = originDeviceId
        ? `remote:${originDeviceId}`
        : optionalText(input._watchOwnerKey, '_watchOwnerKey', 128);
      return watcher.start(roots[0]!.root, ownerKey);
    },

    'workspace.watchStop': (input) => {
      const watchId = optionalText(input.watchId, 'watchId', 200) ?? '';
      return watcher.stop(watchId);
    },

    'workspace.resolveSessionFile': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const query = text(input.query, 'query', 1024);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = resolveApprovedRoots(store, botId, effectiveWsPath);
      if (!roots.length) return { found: false };
      return resolveScopedBotSessionFile(store, {
        botId,
        principalId,
        sessionId,
        query,
        primaryRoot: roots[0]!.root,
        exclusionSets: resolveExclusionsForPrincipalInStore(store, options?.aclStore, principalId),
        isExcluded: buildExclusionPredicate(principalId),
      });
    },

    'workspace.readFile': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const requested = text(input.path, 'path', 4096);
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const isExcluded = buildExclusionPredicate(principalId);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = resolveApprovedRoots(store, botId, effectiveWsPath);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
      const { realPath, relPath, matchedRoot } = resolveTargetInRoots(requested, roots, false);
      if (isExcluded?.(realPath)) {
        throw new HostError('FILE_NOT_FOUND');
      }
      let info: ReturnType<typeof statSync>;
      try {
        info = statSync(realPath);
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
      if (info.size > MAX_LIGHT_EDIT_BYTES) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_LIGHT_EDIT_BYTES });
      }
      const buf = readFileSync(realPath);
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) {
        throw new HostError('BINARY_FILE_UNSUPPORTED');
      }
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      return {
        path: realPath,
        displayPath: buildDisplayPath(roots, matchedRoot.label, relPath),
        name: basename(realPath),
        text: content,
        bytes: buf.length,
        writable: matchedRoot.writable,
      };
    },

    'workspace.writeFile': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const requested = text(input.path, 'path', 4096);
      if (typeof input.content !== 'string') throw new HostError('INVALID_FIELD', { field: 'content' });
      const bytes = Buffer.byteLength(input.content, 'utf8');
      if (bytes > MAX_LIGHT_EDIT_BYTES) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_LIGHT_EDIT_BYTES });
      }
      const bot = getBot(botId);
      const principalId = extractPrincipalId(input);
      const isExcluded = buildExclusionPredicate(principalId);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId);
      const roots = resolveApprovedRoots(store, botId, effectiveWsPath);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
      const { realPath, relPath, matchedRoot } = resolveTargetInRoots(requested, roots, true);
      if (isExcluded?.(realPath)) {
        throw new HostError('FILE_NOT_FOUND');
      }
      mkdirSync(dirname(realPath), { recursive: true });
      writeFileSync(realPath, input.content, 'utf8');
      options?.notifyWorkspaceChanged?.();
      return {
        ok: true,
        path: realPath,
        displayPath: buildDisplayPath(roots, matchedRoot.label, relPath),
        bytes,
      };
    },
  };

  /**
   * Lists workspace files and directories for `@` composer mention autocomplete,
   * returning relative display paths only (never raw host absolute paths) and
   * enforcing symlink & sensitive-path filtering.
   */
  async function listMentionEntries(
    botId: string,
    rawQuery = '',
    maxEntries = 600,
    principalId: string = OWNER_PRINCIPAL_ID,
    overrideProjectRoot?: { projectId: string; rootPath: string },
  ): Promise<{
    hasWorkspace: boolean;
    truncated: boolean;
    items: Array<{ kind: 'file' | 'dir'; relPath: string; name: string; size?: number }>;
  }> {
    let bot: { id: string; workspacePath?: string };
    try {
      bot = getBot(botId);
    } catch {
      return { hasWorkspace: false, truncated: false, items: [] };
    }
    const isExcluded = buildExclusionPredicate(principalId);
    let roots: Array<{ root: string; label: string; writable: boolean }>;
    if (overrideProjectRoot?.rootPath) {
      try {
        const realProjectRoot = await realpath(overrideProjectRoot.rootPath);
        roots = [{ root: realProjectRoot, label: basename(realProjectRoot) || 'project', writable: true }];
      } catch {
        return { hasWorkspace: false, truncated: false, items: [] };
      }
    } else {
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath);
      roots = await resolveApprovedRootsAsync(store, botId, effectiveWsPath);
    }
    if (!roots.length) return { hasWorkspace: false, truncated: false, items: [] };

    const q = normalizeSearchText(rawQuery.trim());
    const isPathQuery = q.includes('/');
    const scanCap = q ? MAX_QUERY_SCAN_ENTRIES : Math.min(1_200, Math.max(250, maxEntries * 2));
    type MentionItem = { kind: 'file' | 'dir'; relPath: string; name: string; size?: number };
    const basenameMatches: MentionItem[] = [];
    const pathMatches: MentionItem[] = [];
    let scanned = 0;
    let truncated = false;

    const shouldStop = () =>
      scanned >= scanCap ||
      (q
        ? isPathQuery
          ? pathMatches.length >= maxEntries
          : basenameMatches.length >= maxEntries
        : basenameMatches.length >= maxEntries);

    const walk = async (root: string, rootLabel: string, currentDir: string, depth: number) => {
      if (depth > MAX_DEPTH || shouldStop()) {
        if (shouldStop()) truncated = true;
        return;
      }
      let entries: import('node:fs').Dirent[];
      try {
        entries = await readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });
      const { resolved, truncatedByBudget } = await resolveEntriesConcurrently(
        root,
        currentDir,
        entries,
        scanCap - scanned,
        false,
        isExcluded,
      );
      if (truncatedByBudget) truncated = true;
      for (const entry of resolved) {
        if (shouldStop()) {
          truncated = true;
          break;
        }
        if (overrideProjectRoot && isProjectMetadataRelPath(entry.rel)) {
          continue;
        }
        scanned++;
        const displayPath = roots.length > 1 ? `${rootLabel}/${entry.rel}` : entry.rel;
        const basenameHit = !q || (!isPathQuery && normalizeSearchText(entry.name).includes(q));
        const pathHit = Boolean(q) && !basenameHit && normalizeSearchText(displayPath).includes(q);
        if (entry.isDirectory) {
          if (basenameHit || pathHit) {
            const item: MentionItem = { kind: 'dir', relPath: displayPath, name: entry.name };
            if (basenameHit) basenameMatches.push(item);
            else if (pathMatches.length < maxEntries) pathMatches.push(item);
            else truncated = true;
          }
          if (depth < MAX_DEPTH) await walk(root, rootLabel, entry.real, depth + 1);
          continue;
        }
        if (entry.isFile && (basenameHit || pathHit)) {
          const item: MentionItem = { kind: 'file', relPath: displayPath, name: entry.name, size: entry.size };
          if (basenameHit) basenameMatches.push(item);
          else if (pathMatches.length < maxEntries) pathMatches.push(item);
          else truncated = true;
        }
      }
    };

    for (const entry of roots) await walk(entry.root, entry.label, entry.root, 0);
    const merged = [...basenameMatches, ...pathMatches];
    if (merged.length > maxEntries) truncated = true;
    return { hasWorkspace: true, truncated, items: merged.slice(0, maxEntries) };
  }

  /**
   * Safely resolves a `@file` or `@dir` mention reference strictly within a BOT's
   * approved workspace/read grants. Returns bounded text or directory listing, or
   * `undefined` when out-of-scope, sensitive, or unreadable.
   */
  async function readMentionTarget(
    botId: string,
    kind: 'file' | 'dir',
    requestedRelPath: string,
    maxInlineBytes = 10_000,
    principalId: string = OWNER_PRINCIPAL_ID,
    overrideProjectRoot?: { projectId: string; rootPath: string },
  ): Promise<
    | { kind: 'file'; displayPath: string; bytes: number; excerpt?: string; truncated?: boolean; binary?: boolean }
    | { kind: 'dir'; displayPath: string; entries: string[]; truncated: boolean }
    | undefined
  > {
    let bot: { id: string; workspacePath?: string };
    try {
      bot = getBot(botId);
    } catch {
      return undefined;
    }
    const isExcluded = buildExclusionPredicate(principalId);
    let roots: Array<{ root: string; label: string; writable: boolean }>;
    if (overrideProjectRoot?.rootPath) {
      if (isProjectMetadataRelPath(requestedRelPath)) return undefined;
      try {
        const realProjectRoot = realpathSync(overrideProjectRoot.rootPath);
        roots = [{ root: realProjectRoot, label: basename(realProjectRoot) || 'project', writable: true }];
      } catch {
        return undefined;
      }
    } else {
      const effectiveWsPath = resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath);
      roots = resolveApprovedRoots(store, botId, effectiveWsPath);
    }
    if (!roots.length) return undefined;

    // Resolve multi-root prefixed displayPath (`rootLabel/rel`) or primary root relative path.
    let candidatePath = requestedRelPath.replace(/^\/+/, '');
    let scopedRoots = roots;
    if (roots.length > 1) {
      const slash = candidatePath.indexOf('/');
      if (slash > 0) {
        const prefix = candidatePath.slice(0, slash);
        const matchRoot = roots.find((r) => r.label === prefix);
        if (matchRoot) {
          scopedRoots = [matchRoot];
          candidatePath = candidatePath.slice(slash + 1);
        }
      }
    }

    let resolved: {
      realPath: string;
      relPath: string;
      matchedRoot: { root: string; label: string; writable: boolean };
    };
    try {
      resolved = resolveTargetInRoots(candidatePath, scopedRoots, false);
    } catch {
      return undefined;
    }
    if (isExcluded?.(resolved.realPath)) {
      return undefined;
    }

    try {
      const info = statSync(resolved.realPath);
      const displayPath = roots.length > 1 ? `${resolved.matchedRoot.label}/${resolved.relPath}` : resolved.relPath;
      if (kind === 'file') {
        if (!info.isFile()) return undefined;
        if (info.size > MAX_LIGHT_EDIT_BYTES) {
          return { kind: 'file', displayPath, bytes: info.size, truncated: true };
        }
        const buf = readFileSync(resolved.realPath);
        if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) {
          return { kind: 'file', displayPath, bytes: info.size, binary: true };
        }
        const fullText = new TextDecoder('utf-8', { fatal: false }).decode(buf);
        const truncated = fullText.length > maxInlineBytes;
        return {
          kind: 'file',
          displayPath,
          bytes: info.size,
          excerpt: truncated ? fullText.slice(0, maxInlineBytes) : fullText,
          truncated,
        };
      }

      if (!info.isDirectory()) return undefined;
      const entries: string[] = [];
      let dirTruncated = false;
      const collectDir = async (dirPath: string, depth: number) => {
        if (depth > 2 || entries.length >= 50) {
          if (entries.length >= 50) dirTruncated = true;
          return;
        }
        let rawEntries: import('node:fs').Dirent[];
        try {
          rawEntries = await readdir(dirPath, { withFileTypes: true });
        } catch {
          return;
        }
        rawEntries.sort((a, b) => a.name.localeCompare(b.name));
        const { resolved: safeEntries, truncatedByBudget } = await resolveEntriesConcurrently(
          resolved.matchedRoot.root,
          dirPath,
          rawEntries,
          50 - entries.length,
          false,
          isExcluded,
        );
        if (truncatedByBudget) dirTruncated = true;
        for (const item of safeEntries) {
          if (entries.length >= 50) {
            dirTruncated = true;
            break;
          }
          const subRel = relative(resolved.realPath, item.real).replace(/\\/g, '/');
          entries.push(item.isDirectory ? `${subRel}/` : subRel);
          if (item.isDirectory && depth < 2) {
            await collectDir(item.real, depth + 1);
          }
        }
      };
      await collectDir(resolved.realPath, 0);
      return { kind: 'dir', displayPath, entries, truncated: dirTruncated };
    } catch {
      return undefined;
    }
  }

  return {
    handlers,
    listMentionEntries,
    readMentionTarget,
    resolveApprovedPath,
    releaseOwner: (ownerKey: string) => watcher.releaseOwner(ownerKey),
    close: () => watcher.closeAll(),
  };
}
