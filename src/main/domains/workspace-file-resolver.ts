import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseLocalFileTarget } from '@tidehand/composer-kit';
import type { Store } from '../../shared/host';
import { isSensitivePath } from '../policy/sensitive-paths';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { classifyAttachment } from './attachments';
import { optionalText, text } from './common';
import { isInlinePlayableAudio, isInlinePlayableVideo, type UnifiedFilePreviewKind } from './file-preview';
import { resolveScopedBotSessionFile, resolveSessionFilePath } from './session-file-history';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';
import type { ApprovedWorkspaceRoot } from './workspace-files-ops';

export interface WorkspaceResolveFileCandidate {
  displayPath: string;
  relativePath: string;
}

export interface WorkspaceResolveFileResult {
  found: boolean;
  entryKind?: 'file' | 'directory';
  ambiguous?: boolean;
  candidates?: WorkspaceResolveFileCandidate[];
  /** Ephemeral read-only handle issued exclusively for Owner external files outside bound roots. */
  fileToken?: string;
  /** Local filesystem absolute path (stripped by remote projector for non-local callers). */
  path?: string;
  relativePath?: string;
  displayPath?: string;
  name?: string;
  mimeType?: string;
  bytes?: number;
  mtimeMs?: number;
  previewKind?: UnifiedFilePreviewKind;
  isExternal?: boolean;
  lineStart?: number;
  lineEnd?: number;
  col?: number;
  source?:
    | 'workspace_exact'
    | 'approved_root_exact'
    | 'session_history'
    | 'session_folder'
    | 'workspace_bfs_unique'
    | 'owner_history'
    | 'owner_external_readonly';
  reason?: 'NOT_FOUND' | 'OUT_OF_SCOPE' | 'SENSITIVE_BLOCKED' | 'AMBIGUOUS' | 'WORKSPACE_NOT_BOUND';
}

interface OwnerExternalFileTokenEntry {
  token: string;
  botId: string;
  principalId: string;
  realPath: string;
  displayPath: string;
  name: string;
  entryKind: 'file' | 'directory';
  dev: number;
  ino: number;
  mtimeMs: number;
  expiresAt: number;
}

const OWNER_TOKEN_TTL_MS = 15 * 60 * 1000;
const OWNER_TOKEN_CAP = 256;
const ownerExternalTokens = new Map<string, OwnerExternalFileTokenEntry>();

const BFS_MAX_DEPTH = 8;
const BFS_MAX_DIRS = 4_000;
const BFS_TIME_BUDGET_MS = 250;
const BFS_MAX_CANDIDATES = 6;
const BFS_CACHE_TTL_MS = 30_000;
const BFS_CACHE_CAP = 500;
const BFS_MAX_CONCURRENT = 2;

const BFS_IGNORED_DIRS = new Set([
  '.git',
  '.tidehand',
  '.worktree',
  '.worktrees',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'target',
  'Pods',
  'DerivedData',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
]);

const HARD_BLOCKED_POSIX_ROOTS = ['/etc', '/proc', '/sys', '/dev', '/root', '/var/log'];

const HARD_BLOCKED_HOME_REL_PREFIXES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.m2/settings.xml',
  '.config/containers/auth.json',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  '.mozilla/firefox',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
];

const OFFICE_EXTS = new Set(['.xlsx', '.csv', '.tsv', '.docx', '.pptx']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTS = new Set(['.html', '.htm']);

interface BfsCacheEntry {
  result: BoundedBfsResult;
  expiresAt: number;
}

export type BoundedBfsResult =
  | { status: 'unique'; relPath: string; absPath: string }
  | { status: 'ambiguous'; candidates: Array<{ relPath: string; absPath: string }> }
  | { status: 'none' };

const bfsCache = new Map<string, BfsCacheEntry>();
let activeBfsCount = 0;

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function isWithinOrEqual(base: string, candidate: string): boolean {
  const normBase = normalizePosix(resolve(base)).replace(/\/+$/, '');
  const normCand = normalizePosix(resolve(candidate)).replace(/\/+$/, '');
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const lb = normBase.toLowerCase();
    const lc = normCand.toLowerCase();
    return lc === lb || lc.startsWith(`${lb}/`);
  }
  return normCand === normBase || normCand.startsWith(`${normBase}/`);
}

export interface PreviewPathPolicyOptions {
  dataRoot?: string;
  workspacePath?: string;
}

/**
 * Dual-layer sensitive path blocklist checked both before and after `realpathSync`.
 * Blocks system directories, cloud/SSH/package credentials, browser profiles,
 * macOS Keychains/Cookies, and TideHand internal `dataRoot`/vault/sibling-BOT files.
 */
export function isHardBlockedPreviewPath(
  candidateAbs: string,
  relHint?: string,
  options?: PreviewPathPolicyOptions,
): boolean {
  const trimmed = candidateAbs.trim();
  if (!trimmed || trimmed.includes('\0')) return true;

  if (relHint && isSensitiveWorkspacePath(relHint)) return true;
  if (isSensitivePath(trimmed, options?.dataRoot, options?.workspacePath)) return true;

  const resolved = resolve(trimmed);
  const posix = normalizePosix(resolved);
  const lowerPosix = posix.toLowerCase();
  const leaf = basename(resolved);
  if (isSensitiveWorkspacePath(leaf)) return true;

  if (process.platform !== 'win32') {
    for (const sysRoot of HARD_BLOCKED_POSIX_ROOTS) {
      if (isWithinOrEqual(sysRoot, resolved) || isWithinOrEqual(`/private${sysRoot}`, resolved)) {
        return true;
      }
    }
  } else {
    const winBlocked = [
      process.env.SystemRoot,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramData,
    ].filter((v): v is string => Boolean(v));
    for (const root of winBlocked) {
      if (isWithinOrEqual(root, resolved)) return true;
    }
  }

  const home = homedir();
  if (home) {
    for (const rel of HARD_BLOCKED_HOME_REL_PREFIXES) {
      const blockedAbs = join(home, rel);
      if (isWithinOrEqual(blockedAbs, resolved)) return true;
    }
  }

  // Block `.git/config` and `.tidehand/` case-insensitively anywhere on disk.
  if (lowerPosix.endsWith('/.git/config') || lowerPosix.includes('/.tidehand/')) {
    return true;
  }

  return false;
}

export function inferQuickPreviewKind(name: string, mimeType: string): UnifiedFilePreviewKind {
  const ext = extname(name).toLowerCase();
  const classified = classifyAttachment(name);
  if (classified.kind === 'image') return 'image';
  if (isInlinePlayableVideo(name, mimeType || classified.mimeType)) return 'video';
  if (isInlinePlayableAudio(name, mimeType || classified.mimeType)) return 'audio';
  if (ext === '.pdf' || classified.mimeType === 'application/pdf') return 'pdf';
  if (ext === '.epub') return 'epub';
  if (OFFICE_EXTS.has(ext)) {
    if (ext === '.docx') return 'docx';
    if (ext === '.pptx') return 'pptx';
    return 'sheet';
  }
  if (HTML_EXTS.has(ext)) return 'html';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (classified.kind === 'text') return 'text';
  return 'unsupported';
}

function pruneOwnerExternalTokens(nowMs: number): void {
  for (const [token, entry] of ownerExternalTokens) {
    if (entry.expiresAt <= nowMs) ownerExternalTokens.delete(token);
  }
  while (ownerExternalTokens.size >= OWNER_TOKEN_CAP) {
    const oldest = ownerExternalTokens.keys().next().value;
    if (!oldest) break;
    ownerExternalTokens.delete(oldest);
  }
}

export function issueOwnerExternalFileToken(params: {
  botId: string;
  principalId: string;
  realPath: string;
  displayPath: string;
  entryKind?: 'file' | 'directory';
  statInfo: { dev: number; ino: number; mtimeMs: number };
}): string {
  const entryKind = params.entryKind ?? 'file';
  const nowMs = Date.now();
  pruneOwnerExternalTokens(nowMs);
  for (const existing of ownerExternalTokens.values()) {
    if (
      existing.botId === params.botId &&
      existing.principalId === params.principalId &&
      existing.realPath === params.realPath &&
      existing.entryKind === entryKind &&
      existing.dev === params.statInfo.dev &&
      existing.ino === params.statInfo.ino
    ) {
      existing.mtimeMs = Math.round(params.statInfo.mtimeMs);
      existing.expiresAt = nowMs + OWNER_TOKEN_TTL_MS;
      return existing.token;
    }
  }
  const token = `ext_${randomUUID().replace(/-/g, '')}`;
  ownerExternalTokens.set(token, {
    token,
    botId: params.botId,
    principalId: params.principalId,
    realPath: params.realPath,
    displayPath: params.displayPath,
    name: basename(params.realPath),
    entryKind,
    dev: params.statInfo.dev,
    ino: params.statInfo.ino,
    mtimeMs: Math.round(params.statInfo.mtimeMs),
    expiresAt: nowMs + OWNER_TOKEN_TTL_MS,
  });
  return token;
}

/**
 * Resolves and re-verifies a short-lived Owner external read-only file token.
 * Rejects non-owner callers, bot mismatches, expired tokens, moved/swapped inodes,
 * and paths that fail the hard sensitive blocklist.
 */
export function resolveOwnerExternalFileToken(params: {
  token: string;
  botId: string;
  principalId: string;
  dataRoot?: string;
  workspacePath?: string;
}): { realPath: string; displayPath: string; name: string } | null {
  if (params.principalId !== OWNER_PRINCIPAL_ID) return null;
  const nowMs = Date.now();
  pruneOwnerExternalTokens(nowMs);
  const entry = ownerExternalTokens.get(params.token);
  if (!entry || entry.expiresAt <= nowMs) return null;
  if (entry.botId !== params.botId || entry.principalId !== params.principalId) return null;
  const policyOpts: PreviewPathPolicyOptions = { dataRoot: params.dataRoot, workspacePath: params.workspacePath };
  if (isHardBlockedPreviewPath(entry.realPath, undefined, policyOpts)) return null;
  try {
    const real = realpathSync(entry.realPath);
    if (real !== entry.realPath || isHardBlockedPreviewPath(real, undefined, policyOpts)) return null;
    const info = statSync(real);
    if (entry.entryKind === 'directory' ? !info.isDirectory() : !info.isFile()) return null;
    if (info.dev !== entry.dev || info.ino !== entry.ino) return null;
    entry.expiresAt = nowMs + OWNER_TOKEN_TTL_MS;
    return { realPath: real, displayPath: entry.displayPath, name: entry.name };
  } catch {
    return null;
  }
}

export function allocateUniqueRootLabel(usedLabels: Set<string>, candidateDir: string): string {
  const base = basename(candidateDir) || candidateDir;
  if (!usedLabels.has(base)) {
    usedLabels.add(base);
    return base;
  }
  for (let i = 2; i < 1000; i += 1) {
    const suffixed = `${base} (${i})`;
    if (!usedLabels.has(suffixed)) {
      usedLabels.add(suffixed);
      return suffixed;
    }
  }
  usedLabels.add(candidateDir);
  return candidateDir;
}

export function resolveApprovedExternalTokenPath(
  botId: string,
  fileToken: string,
  principalId: string,
  requireWritable: boolean,
  policyOpts?: PreviewPathPolicyOptions,
): {
  realPath: string;
  relPath: string;
  displayPath: string;
  matchedRoot: { root: string; label: string; writable: boolean };
  isRoot: boolean;
  isExternal: true;
} {
  if (requireWritable) throw new Error('RESOURCE_OUT_OF_SCOPE');
  const ext = resolveOwnerExternalFileToken({
    token: fileToken,
    botId,
    principalId,
    dataRoot: policyOpts?.dataRoot,
    workspacePath: policyOpts?.workspacePath,
  });
  if (!ext) throw new Error('FILE_NOT_FOUND');
  const parent = ext.realPath.slice(0, Math.max(1, ext.realPath.lastIndexOf(sep)));
  return {
    realPath: ext.realPath,
    relPath: '',
    displayPath: ext.displayPath,
    matchedRoot: { root: parent, label: basename(parent) || 'external', writable: false },
    isRoot: false,
    isExternal: true,
  };
}

/**
 * Bound handler factory for `workspace.resolveFile` extracted out of `workspace-files.ts`
 * so the parent domain file stays concise and cohesive.
 */
export function createBoundWorkspaceFileResolver(deps: {
  store: Store;
  dataRoot?: string;
  getBot: (id: string) => { workspacePath?: string; permissionPolicy?: string };
  extractPrincipalId: (input?: Record<string, unknown>) => string;
  resolveEffectiveBotWorkspacePath: (
    botId: string,
    principalId: string,
    workspacePath?: string,
    sessionId?: string,
  ) => string | undefined;
  resolveApprovedRootsAsync: (
    botId: string,
    workspacePath?: string,
    includeReadGrants?: boolean,
  ) => Promise<ApprovedWorkspaceRoot[]>;
  isOwnerPrincipal: (principalId: string) => boolean;
  resolveExclusionsForPrincipal: (
    principalId: string,
  ) => ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>;
  buildExclusionPredicate: (principalId: string) => ((candidatePath: string) => boolean) | undefined;
}): (input: Record<string, unknown>) => Promise<WorkspaceResolveFileResult> {
  return async (input) => {
    const botId = text(input.botId, 'botId', 200);
    const query = text(input.query, 'query', 4096);
    const bot = deps.getBot(botId);
    const principalId = deps.extractPrincipalId(input);
    const isOwner = deps.isOwnerPrincipal(principalId);
    const sessionId = optionalText(input.sessionId, 'sessionId', 200);
    const roots = await deps.resolveApprovedRootsAsync(
      botId,
      deps.resolveEffectiveBotWorkspacePath(botId, principalId, bot.workspacePath, sessionId),
      isOwner,
    );
    return resolveWorkspaceFileTarget({
      store: deps.store,
      dataRoot: deps.dataRoot,
      botId,
      sessionId,
      query,
      principalId,
      isOwner,
      roots,
      permissionPolicy: typeof bot.permissionPolicy === 'string' ? bot.permissionPolicy : undefined,
      isRemote: Boolean(input.origin),
      exclusionSets: deps.resolveExclusionsForPrincipal(principalId),
      isExcluded: deps.buildExclusionPredicate(principalId),
    });
  };
}

export function clearOwnerExternalFileTokensForTest(): void {
  ownerExternalTokens.clear();
  bfsCache.clear();
}

function formatTildeDisplayPath(absPath: string): string {
  const home = homedir();
  if (home && isWithinOrEqual(home, absPath)) {
    const rel = relative(home, absPath).split(sep).join('/');
    return rel ? `~/${rel}` : '~';
  }
  return absPath;
}

function matchesSuffixQuery(relPosix: string, cleanQuery: string): boolean {
  const normRel = relPosix.normalize('NFC');
  const normQuery = cleanQuery.normalize('NFC');
  if (normRel === normQuery) return true;
  if (normRel.endsWith(`/${normQuery}`)) return true;
  if (!normQuery.includes('/') && basename(normRel) === normQuery) return true;
  return false;
}

/**
 * Bounded async BFS unique-suffix file search within `rootReal`.
 * Never enters `.git`/`.tidehand`/`node_modules` etc., respects `isExcluded` and
 * `isHardBlockedPreviewPath`, enforces 250ms / 4000-dir / depth-8 budgets, and
 * returns `unique` ONLY when the walk completes exhaustively with exactly 1 match.
 */
export async function findUniqueFileByBoundedBfs(
  rootReal: string,
  rawQuery: string,
  options?: {
    isExcluded?: (absPath: string) => boolean;
    excludedFingerprint?: string;
  },
): Promise<BoundedBfsResult> {
  const cleanQuery = rawQuery
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleanQuery || cleanQuery.includes('..') || cleanQuery.includes('\0')) {
    return { status: 'none' };
  }

  const nowMs = Date.now();
  const cacheKey = `${rootReal}\0${cleanQuery}\0${options?.excludedFingerprint ?? ''}`;
  const cached = bfsCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    return cached.result;
  }
  if (cached) bfsCache.delete(cacheKey);

  if (activeBfsCount >= BFS_MAX_CONCURRENT) {
    return { status: 'none' };
  }

  activeBfsCount += 1;
  const deadline = nowMs + BFS_TIME_BUDGET_MS;
  const candidates: Array<{ relPath: string; absPath: string }> = [];
  const seenRealFiles = new Set<string>();
  const visitedDirs = new Set<string>([rootReal]);
  let dirsScanned = 0;
  let complete = true;

  try {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];
    let head = 0;

    while (head < queue.length) {
      if (Date.now() > deadline || dirsScanned >= BFS_MAX_DIRS) {
        complete = false;
        break;
      }
      const { dir, depth } = queue[head++]!;
      dirsScanned += 1;

      let entries: Array<{
        name: string;
        isDirectory: () => boolean;
        isFile: () => boolean;
        isSymbolicLink: () => boolean;
      }>;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const name = entry.name;
        if (!name || name === '.DS_Store' || name === 'Thumbs.db') continue;
        if (BFS_IGNORED_DIRS.has(name)) continue;

        const childAbs = join(dir, name);
        if (options?.isExcluded?.(childAbs)) continue;

        let childReal = childAbs;
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          try {
            childReal = await realpath(childAbs);
            if (!within(rootReal, childReal)) continue;
            if (options?.isExcluded?.(childReal)) continue;
            const st = await stat(childReal);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }

        const relPosix = relative(rootReal, childReal).split(sep).join('/');
        if (!relPosix || relPosix.startsWith('..')) continue;

        if (isDir) {
          if (depth + 1 <= BFS_MAX_DEPTH && !visitedDirs.has(childReal)) {
            visitedDirs.add(childReal);
            queue.push({ dir: childReal, depth: depth + 1 });
          }
          continue;
        }

        if (!isFile) continue;
        if (!matchesSuffixQuery(relPosix, cleanQuery)) continue;
        if (isHardBlockedPreviewPath(childReal, relPosix)) continue;
        if (seenRealFiles.has(childReal)) continue;
        seenRealFiles.add(childReal);
        candidates.push({ relPath: relPosix, absPath: childReal });
        if (candidates.length >= BFS_MAX_CANDIDATES) {
          complete = false;
          break;
        }
      }

      if (candidates.length >= BFS_MAX_CANDIDATES) break;
    }

    let result: BoundedBfsResult;
    if (candidates.length === 1 && complete) {
      result = { status: 'unique', relPath: candidates[0]!.relPath, absPath: candidates[0]!.absPath };
    } else if (candidates.length > 1) {
      result = { status: 'ambiguous', candidates: candidates.slice(0, 5) };
    } else {
      result = { status: 'none' };
    }

    while (bfsCache.size >= BFS_CACHE_CAP) {
      const oldest = bfsCache.keys().next().value;
      if (!oldest) break;
      bfsCache.delete(oldest);
    }
    bfsCache.set(cacheKey, { result, expiresAt: Date.now() + BFS_CACHE_TTL_MS });
    return result;
  } finally {
    activeBfsCount -= 1;
  }
}

function buildDisplayPathForRoot(
  roots: ReadonlyArray<ApprovedWorkspaceRoot>,
  rootLabel: string,
  relPath: string,
): string {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return roots.length > 1 ? (norm ? `${rootLabel}/${norm}` : rootLabel) : norm || rootLabel;
}

function inspectResolvedFileMetadata(realPath: string): {
  entryKind: 'file' | 'directory';
  name: string;
  mimeType?: string;
  bytes?: number;
  mtimeMs?: number;
  previewKind?: UnifiedFilePreviewKind;
} | null {
  try {
    const info = statSync(realPath);
    const name = basename(realPath);
    if (info.isDirectory()) {
      return {
        entryKind: 'directory',
        name,
        mtimeMs: Math.round(info.mtimeMs),
      };
    }
    if (!info.isFile()) return null;
    const classified = classifyAttachment(name);
    return {
      entryKind: 'file',
      name,
      mimeType: classified.mimeType,
      bytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      previewKind: inferQuickPreviewKind(name, classified.mimeType),
    };
  } catch {
    return null;
  }
}

/**
 * 7-stage unified workspace file resolver shared by Desktop local, Desktop remote,
 * and Mobile clients (`workspace.resolveFile`).
 *
 * Security invariants:
 * - Non-owner callers are strictly confined to authorized workspace roots, filtered
 *   against `excludedSubdirs` + `.tidehand/`, disabled from `owner_history` and
 *   `owner_external_readonly`, and receive uniform `NOT_FOUND` with zero host absolute paths.
 * - Sensitive credential and system paths are blocked before and after `realpathSync`.
 */
function wasExternalPathTouchedInSession(
  store: Store,
  botId: string,
  sessionId: string | undefined,
  targetRealPath: string,
): boolean {
  if (!sessionId) return false;
  const db = (store as Store & { readonly db?: import('node:sqlite').DatabaseSync }).db;
  if (!db) return false;
  try {
    const rows = db
      .prepare(
        `SELECT payload FROM records
         WHERE scope = 'runs' AND json_extract(payload, '$.request.executor.id') = ?
           AND json_extract(payload, '$.request.target.sessionId') = ?
         ORDER BY updated_at DESC
         LIMIT 25`,
      )
      .all(botId, sessionId) as Array<{ payload?: string }>;
    for (const row of rows) {
      if (!row.payload) continue;
      let parsed: { steps?: Array<{ input?: unknown }> };
      try {
        parsed = JSON.parse(row.payload) as { steps?: Array<{ input?: unknown }> };
      } catch {
        continue;
      }
      for (const step of parsed.steps ?? []) {
        const input = step?.input;
        if (!input || typeof input !== 'object') continue;
        const rec = input as Record<string, unknown>;
        for (const key of ['path', 'file_path', 'filePath', 'targetPath', 'sourcePath']) {
          const val = rec[key];
          if (typeof val !== 'string' || !val.trim()) continue;
          const rawCandidate = val.trim();
          const expanded = rawCandidate.startsWith('~/')
            ? join(homedir(), rawCandidate.slice(2))
            : isAbsolute(rawCandidate)
              ? rawCandidate
              : undefined;
          if (!expanded) continue;
          try {
            if (realpathSync(expanded) === targetRealPath) return true;
          } catch {
            // Ignore stale tool path.
          }
        }
      }
    }
  } catch {
    // Ignore SQLite schema variations in minimal unit-test stores.
  }
  return false;
}

export async function resolveWorkspaceFileTarget(params: {
  store: Store;
  dataRoot?: string;
  botId: string;
  sessionId?: string;
  query: string;
  principalId: string;
  isOwner?: boolean;
  roots: ReadonlyArray<ApprovedWorkspaceRoot>;
  permissionPolicy?: string;
  isRemote?: boolean;
  exclusionSets: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>;
  isExcluded?: (absPath: string) => boolean;
}): Promise<WorkspaceResolveFileResult> {
  const isOwner = params.isOwner ?? params.principalId === OWNER_PRINCIPAL_ID;
  const parsed = parseLocalFileTarget(params.query);
  if (!parsed) {
    return { found: false, reason: 'NOT_FOUND' };
  }

  const anchorFields = {
    ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
    ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
    ...(parsed.col !== undefined ? { col: parsed.col } : {}),
  };

  // Reject sensitive relative segments up front.
  if (!parsed.isAbsolute && !parsed.isHomeRelative && isSensitiveWorkspacePath(parsed.cleanPath)) {
    return { found: false, reason: isOwner ? 'SENSITIVE_BLOCKED' : 'NOT_FOUND' };
  }

  const primaryRoot = params.roots[0];
  const pathPolicyOpts: PreviewPathPolicyOptions = {
    dataRoot: params.dataRoot,
    workspacePath: primaryRoot?.root,
  };
  const expandedAbsCandidate = parsed.isHomeRelative
    ? join(homedir(), parsed.cleanPath.slice(1).replace(/^\/+/, ''))
    : parsed.isAbsolute
      ? resolve(parsed.cleanPath)
      : undefined;

  if (expandedAbsCandidate && isHardBlockedPreviewPath(expandedAbsCandidate, undefined, pathPolicyOpts)) {
    return { found: false, reason: isOwner ? 'SENSITIVE_BLOCKED' : 'NOT_FOUND' };
  }

  const finalizeInRoot = (
    realPath: string,
    matchedRoot: ApprovedWorkspaceRoot,
    source: NonNullable<WorkspaceResolveFileResult['source']>,
  ): WorkspaceResolveFileResult | null => {
    const relPosix = relative(matchedRoot.root, realPath).split(sep).join('/');
    if (relPosix.startsWith('..') || isAbsolute(relPosix)) return null;
    if (relPosix && isHardBlockedPreviewPath(realPath, relPosix, pathPolicyOpts)) {
      return { found: false, reason: isOwner ? 'SENSITIVE_BLOCKED' : 'NOT_FOUND' };
    }
    if (params.isExcluded?.(realPath)) {
      return { found: false, reason: 'NOT_FOUND' };
    }
    const meta = inspectResolvedFileMetadata(realPath);
    if (!meta) return null;
    const displayPath = buildDisplayPathForRoot(params.roots, matchedRoot.label, relPosix);
    return {
      found: true,
      ...meta,
      ...(params.isRemote ? {} : { path: realPath }),
      relativePath: relPosix,
      displayPath,
      source,
      ...anchorFields,
    };
  };

  // Stage 2 & 3: Exact match in primary workspace root or (owner-only) extra approved roots.
  if (primaryRoot) {
    if (expandedAbsCandidate) {
      if (existsSync(expandedAbsCandidate)) {
        try {
          const real = realpathSync(expandedAbsCandidate);
          if (isHardBlockedPreviewPath(real, undefined, pathPolicyOpts)) {
            return { found: false, reason: isOwner ? 'SENSITIVE_BLOCKED' : 'NOT_FOUND' };
          }
          const searchableRoots = isOwner ? params.roots : [primaryRoot];
          const matchedRoot = searchableRoots.find((r) => within(r.root, real));
          if (matchedRoot) {
            const finalized = finalizeInRoot(
              real,
              matchedRoot,
              matchedRoot.root === primaryRoot.root ? 'workspace_exact' : 'approved_root_exact',
            );
            if (finalized) return finalized;
          }
        } catch {
          // Continue to subsequent stages.
        }
      }
    } else {
      const cleanedRel = parsed.cleanPath.replace(/^(\.\/)+/, '');
      const relVariants = [cleanedRel];
      // Strip redundant leading root folder segment (e.g. `my-ws/reports/a.md` when root basename is `my-ws`).
      const slashIdx = cleanedRel.indexOf('/');
      if (slashIdx > 0) {
        const prefix = cleanedRel.slice(0, slashIdx);
        const tail = cleanedRel.slice(slashIdx + 1);
        if (tail && (prefix === primaryRoot.label || prefix === basename(primaryRoot.root))) {
          relVariants.push(tail);
        }
      }

      // Check primary root first.
      for (const relTry of relVariants) {
        const candidate = resolve(primaryRoot.root, relTry);
        if (!within(primaryRoot.root, candidate) || !existsSync(candidate)) continue;
        try {
          const real = realpathSync(candidate);
          if (!within(primaryRoot.root, real)) continue;
          const finalized = finalizeInRoot(real, primaryRoot, 'workspace_exact');
          if (finalized) return finalized;
        } catch {
          // Ignore unreadable candidate.
        }
      }

      // Check extra approved roots (owner-only; require unique match when relative).
      if (isOwner && params.roots.length > 1) {
        const rootHits: Array<{ real: string; root: ApprovedWorkspaceRoot }> = [];
        for (const extraRoot of params.roots.slice(1)) {
          const prefixMatch = cleanedRel.startsWith(`${extraRoot.label}/`)
            ? cleanedRel.slice(extraRoot.label.length + 1)
            : cleanedRel;
          const candidate = resolve(extraRoot.root, prefixMatch);
          if (!within(extraRoot.root, candidate) || !existsSync(candidate)) continue;
          try {
            const real = realpathSync(candidate);
            if (!within(extraRoot.root, real)) continue;
            if (params.isExcluded?.(real)) continue;
            rootHits.push({ real, root: extraRoot });
          } catch {
            // Ignore.
          }
        }
        if (rootHits.length === 1) {
          const finalized = finalizeInRoot(rootHits[0]!.real, rootHits[0]!.root, 'approved_root_exact');
          if (finalized) return finalized;
        }
      }

      // Stage 4: Current session file history (most recent first).
      const historyResolved = resolveScopedBotSessionFile(params.store, {
        botId: params.botId,
        principalId: params.principalId,
        sessionId: params.sessionId,
        query: cleanedRel,
        primaryRoot: primaryRoot.root,
        exclusionSets: params.exclusionSets,
        isExcluded: params.isExcluded,
      });
      if (historyResolved.found && historyResolved.source !== 'owner_history') {
        const finalized = finalizeInRoot(
          historyResolved.path,
          primaryRoot,
          historyResolved.source === 'session_folder' ? 'session_folder' : 'session_history',
        );
        if (finalized) return finalized;
      }

      // Stage 5: Bounded async BFS unique suffix search inside primary workspace root.
      if (!parsed.isExplicitDir) {
        const exclusionFp = params.exclusionSets
          .map((e) => `${e.rootPath}:${e.excludedSubdirs.join(',')}`)
          .sort()
          .join('|');
        const bfsRes = await findUniqueFileByBoundedBfs(primaryRoot.root, cleanedRel, {
          isExcluded: params.isExcluded,
          excludedFingerprint: exclusionFp,
        });
        if (bfsRes.status === 'unique') {
          const finalized = finalizeInRoot(bfsRes.absPath, primaryRoot, 'workspace_bfs_unique');
          if (finalized) return finalized;
        }
        if (bfsRes.status === 'ambiguous') {
          return {
            found: false,
            ambiguous: true,
            reason: 'AMBIGUOUS',
            candidates: bfsRes.candidates.map((c) => ({
              relativePath: c.relPath,
              displayPath: buildDisplayPathForRoot(params.roots, primaryRoot.label, c.relPath),
            })),
            ...anchorFields,
          };
        }
      }

      // Stage 6: Owner recent 50 sessions history fallback (strictly disabled for non-owner).
      if (isOwner && historyResolved.found && historyResolved.source === 'owner_history') {
        const finalized = finalizeInRoot(historyResolved.path, primaryRoot, 'owner_history');
        if (finalized) return finalized;
      }
    }
  }

  // Stage 7: Owner external read-only fallback (`trusted` BOTs or paths explicitly touched in current session runs).
  if (isOwner && expandedAbsCandidate && existsSync(expandedAbsCandidate)) {
    try {
      const real = realpathSync(expandedAbsCandidate);
      if (isHardBlockedPreviewPath(real, undefined, pathPolicyOpts)) {
        return { found: false, reason: 'SENSITIVE_BLOCKED' };
      }
      const allowOwnerExternal =
        params.permissionPolicy === 'trusted' ||
        wasExternalPathTouchedInSession(params.store, params.botId, params.sessionId, real);
      if (allowOwnerExternal) {
        const info = statSync(real);
        if (info.isDirectory()) {
          const displayPath = formatTildeDisplayPath(real);
          const fileToken = issueOwnerExternalFileToken({
            botId: params.botId,
            principalId: params.principalId,
            realPath: real,
            displayPath,
            entryKind: 'directory',
            statInfo: info,
          });
          return {
            found: true,
            entryKind: 'directory',
            ...(params.isRemote ? {} : { path: real }),
            displayPath,
            name: basename(real),
            mtimeMs: Math.round(info.mtimeMs),
            isExternal: true,
            fileToken,
            source: 'owner_external_readonly',
            ...anchorFields,
          };
        }
        if (info.isFile()) {
          const meta = inspectResolvedFileMetadata(real);
          if (meta) {
            const displayPath = formatTildeDisplayPath(real);
            const fileToken = issueOwnerExternalFileToken({
              botId: params.botId,
              principalId: params.principalId,
              realPath: real,
              displayPath,
              statInfo: { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs },
            });
            return {
              found: true,
              ...meta,
              fileToken,
              ...(params.isRemote ? {} : { path: real }),
              displayPath,
              isExternal: true,
              source: 'owner_external_readonly',
              ...anchorFields,
            };
          }
        }
      }
    } catch {
      // Fall through to NOT_FOUND / OUT_OF_SCOPE.
    }
  }

  if (!primaryRoot) {
    return { found: false, reason: isOwner ? 'WORKSPACE_NOT_BOUND' : 'NOT_FOUND' };
  }
  return { found: false, reason: 'NOT_FOUND' };
}

/**
 * Helper for `projects.files.resolve`: resolves relative/bare filenames in a Project
 * against exact path -> project session file history -> bounded unique BFS search.
 */
export async function resolveProjectRelativeFileTarget(params: {
  store: Store;
  projectId: string;
  projectRootReal: string;
  relPath: string;
  sessionId?: string;
  isOwner: boolean;
  excludedSubdirs?: readonly string[];
  isExcluded?: (absPath: string) => boolean;
}): Promise<
  | { found: true; relPath: string; entryKind: 'file' | 'directory'; source: string }
  | { found: false; ambiguous: true; candidates: WorkspaceResolveFileCandidate[] }
  | { found: false; ambiguous?: false }
> {
  const normalized = params.relPath
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!normalized || normalized.includes('..')) return { found: false };

  // 1. Exact path match inside project root.
  const exactAbs = resolve(params.projectRootReal, normalized);
  if (within(params.projectRootReal, exactAbs) && existsSync(exactAbs)) {
    try {
      const real = realpathSync(exactAbs);
      if (within(params.projectRootReal, real) && !params.isExcluded?.(real)) {
        const rel = relative(params.projectRootReal, real).split(sep).join('/');
        if (rel && !rel.startsWith('..') && !rel.startsWith('.tidehand/') && !rel.startsWith('.git/')) {
          const st = statSync(real);
          if (st.isFile() || st.isDirectory()) {
            return {
              found: true,
              relPath: rel,
              entryKind: st.isDirectory() ? 'directory' : 'file',
              source: 'project_exact',
            };
          }
        }
      }
    } catch {
      // Fall through to history & BFS.
    }
  }

  // 2. Project session file history (current session -> owner recent 50 sessions).
  const hist = resolveSessionFilePath(params.store, {
    workspaceRoot: params.projectRootReal,
    ownerKind: 'project',
    ownerId: params.projectId,
    sessionId: params.sessionId,
    query: normalized,
    excludedSubdirs: params.excludedSubdirs,
    allowOwnerFallback: params.isOwner,
  });
  if (hist) {
    const abs = join(params.projectRootReal, hist.resolvedPath);
    if (!params.isExcluded?.(abs)) {
      return {
        found: true,
        relPath: hist.resolvedPath,
        entryKind: 'file',
        source: hist.source,
      };
    }
  }

  // 3. Bounded async BFS unique suffix match inside project root.
  const bfsRes = await findUniqueFileByBoundedBfs(params.projectRootReal, normalized, {
    isExcluded: params.isExcluded,
    excludedFingerprint: (params.excludedSubdirs ?? []).join(','),
  });
  if (bfsRes.status === 'unique') {
    return {
      found: true,
      relPath: bfsRes.relPath,
      entryKind: 'file',
      source: 'project_bfs_unique',
    };
  }
  if (bfsRes.status === 'ambiguous') {
    return {
      found: false,
      ambiguous: true,
      candidates: bfsRes.candidates.map((c) => ({
        relativePath: c.relPath,
        displayPath: c.relPath,
      })),
    };
  }

  return { found: false };
}
