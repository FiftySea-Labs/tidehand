import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type Item, type RunRequest, type Store } from '../../shared/host';
import { buildStaticSafeGitArgs } from './git-savepoints';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';

export type FlowPreRunGuardMode = 'none' | 'workspace_changed' | 'git_dirty' | 'file_exists';

export type FlowPreRunGuard = {
  mode: FlowPreRunGuardMode;
  path?: string;
  applyOnManual?: boolean;
};

type GuardBaseline = Item & {
  fingerprint: string;
  updatedAt: number;
};

const VALID_MODES = new Set<FlowPreRunGuardMode>(['none', 'workspace_changed', 'git_dirty', 'file_exists']);
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.worktree',
  'dist',
  'out',
  '.next',
  '.vite',
  '.turbo',
  'coverage',
]);
const MAX_SCAN_FILES = 400;
const MAX_SCAN_DEPTH = 5;

/**
 * Validates and normalizes declarative F10-safe zero-token pre-run guard settings.
 */
export function normalizePreRunGuard(value: unknown): FlowPreRunGuard | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HostError('INVALID_FIELD', { field: 'preRunGuard' });
  }
  const raw = value as Record<string, unknown>;
  const mode =
    typeof raw.mode === 'string' && VALID_MODES.has(raw.mode as FlowPreRunGuardMode)
      ? (raw.mode as FlowPreRunGuardMode)
      : undefined;
  if (!mode) throw new HostError('INVALID_FIELD', { field: 'preRunGuard.mode' });
  if (mode === 'none') return { mode: 'none' };

  let relPath: string | undefined;
  if (mode === 'file_exists') {
    const text = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!text || text.length > 512 || isAbsolute(text) || text.split(/[\\/]/).includes('..')) {
      throw new HostError('INVALID_FIELD', { field: 'preRunGuard.path' });
    }
    const normalized = text.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || isSensitiveWorkspacePath(normalized)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { field: 'preRunGuard.path' });
    }
    relPath = normalized;
  }

  return {
    mode,
    ...(relPath ? { path: relPath } : {}),
    ...(raw.applyOnManual === true ? { applyOnManual: true } : {}),
  };
}

function runGitReadOnly(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', [...buildStaticSafeGitArgs(), '-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

/**
 * Computes a bounded deterministic fingerprint of a workspace directory.
 * Uses `git rev-parse HEAD` + `git status --porcelain=v1` for Git repos,
 * or bounded file metadata hashing for non-Git directories.
 */
export function computeWorkspaceFingerprint(workspacePath: string): string {
  const realRoot = realpathSync(workspacePath);
  const hash = createHash('sha256');

  const isGit = runGitReadOnly(realRoot, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (isGit) {
    const head = runGitReadOnly(realRoot, ['rev-parse', 'HEAD'])?.trim() ?? 'NO_HEAD';
    const status = runGitReadOnly(realRoot, ['status', '--porcelain=v1', '-uall']) ?? '';
    hash.update('git:').update(head).update('\n').update(status);
    // Also incorporate mtime/size of dirty files so edits to already-modified files advance the fingerprint.
    const dirtyLines = status.split('\n').filter(Boolean).slice(0, 200);
    for (const line of dirtyLines) {
      const rel = line.slice(3).trim();
      if (!rel || isSensitiveWorkspacePath(rel)) continue;
      const full = resolve(realRoot, rel);
      if (!within(realRoot, full) || !existsSync(full)) continue;
      try {
        const st = statSync(full);
        hash.update(`|${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        // Ignore unreadable transient entries.
      }
    }
    return hash.digest('hex');
  }

  const entries: string[] = [];
  function walk(dir: string, depth: number) {
    if (depth > MAX_SCAN_DEPTH || entries.length >= MAX_SCAN_FILES) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= MAX_SCAN_FILES) break;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        walk(join(dir, item.name), depth + 1);
      } else if (item.isFile()) {
        const full = join(dir, item.name);
        const rel = relative(realRoot, full).replace(/\\/g, '/');
        if (isSensitiveWorkspacePath(rel)) continue;
        try {
          const st = statSync(full);
          entries.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // Skip transient entries.
        }
      }
    }
  }
  walk(realRoot, 0);
  hash.update('fs:').update(entries.join('\n'));
  return hash.digest('hex');
}

export interface PreRunGuardEvaluation {
  skip: boolean;
  reason?: string;
  fingerprint?: string;
}

/**
 * Evaluates a Flow's declarative zero-token pre-run guard before any model invocation.
 */
export function evaluatePreRunGuard(
  store: Store,
  flowId: string,
  workspacePath: string | undefined,
  guard: FlowPreRunGuard | undefined,
  trigger: RunRequest['trigger'],
): PreRunGuardEvaluation {
  if (!guard || guard.mode === 'none') return { skip: false };
  // Manual runs bypass the guard unless explicitly opted in; trial runs always execute.
  if (trigger === 'schedule_trial') return { skip: false };
  if (trigger === 'flow_manual' && guard.applyOnManual !== true) return { skip: false };
  if (!workspacePath) return { skip: false };

  let realRoot: string;
  try {
    realRoot = realpathSync(workspacePath);
    if (!statSync(realRoot).isDirectory()) return { skip: false };
  } catch {
    return { skip: false };
  }

  if (guard.mode === 'workspace_changed') {
    const fingerprint = computeWorkspaceFingerprint(realRoot);
    const previous = store.get<GuardBaseline>('flow_guard_state', flowId);
    if (previous?.fingerprint === fingerprint) {
      return {
        skip: true,
        reason: 'Workspace unchanged since last successful run (0 tokens)',
        fingerprint,
      };
    }
    return { skip: false, fingerprint };
  }

  if (guard.mode === 'git_dirty') {
    const status = runGitReadOnly(realRoot, ['status', '--porcelain=v1']);
    if (status === undefined) {
      return { skip: true, reason: 'Workspace is not a Git repository (0 tokens)' };
    }
    if (status.trim().length === 0) {
      return { skip: true, reason: 'Git working tree has no pending changes (0 tokens)' };
    }
    return { skip: false };
  }

  if (guard.mode === 'file_exists' && guard.path) {
    const candidate = resolve(realRoot, guard.path);
    if (!within(realRoot, candidate)) {
      return { skip: true, reason: 'Guard path is outside workspace (0 tokens)' };
    }
    const rel = relative(realRoot, candidate).replace(/\\/g, '/');
    if (isSensitiveWorkspacePath(rel)) {
      return { skip: true, reason: 'Guard path blocked by sensitivity policy (0 tokens)' };
    }
    // Check nearest existing ancestor realpath to prevent symlink traversal probing.
    let probe = existsSync(candidate) ? candidate : dirname(candidate);
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      const realProbe = realpathSync(probe);
      if (!within(realRoot, realProbe)) {
        return { skip: true, reason: 'Guard path escapes workspace via symlink (0 tokens)' };
      }
    } catch {
      return { skip: true, reason: `Target path not found: ${guard.path} (0 tokens)` };
    }
    if (!existsSync(candidate)) {
      return { skip: true, reason: `Target file not found: ${guard.path} (0 tokens)` };
    }
    return { skip: false };
  }

  return { skip: false };
}

export function recordGuardBaseline(store: Store, flowId: string, fingerprint: string | undefined): void {
  if (!fingerprint) return;
  store.put<GuardBaseline>('flow_guard_state', {
    id: flowId,
    fingerprint,
    updatedAt: Date.now(),
  });
}
