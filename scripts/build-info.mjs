import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const UNKNOWN_GIT_COMMIT = 'unknown';

const COMMIT_ENV_KEYS = [
  'TIDEHAND_GIT_COMMIT',
  'EXPO_PUBLIC_GIT_COMMIT',
  'GITHUB_SHA',
  'EAS_BUILD_GIT_COMMIT_HASH',
  'VERCEL_GIT_COMMIT_SHA',
];

/**
 * Normalizes a raw git commit string into a canonical 7-char lowercase short hash
 * (or a safe trimmed label up to 16 chars when non-hex), returning undefined for
 * empty or sentinel values.
 */
export function normalizeGitCommit(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'n/a') return undefined;
  if (/^[0-9a-f]{7,40}$/.test(lower)) {
    return lower.slice(0, 7);
  }
  const safe = trimmed.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 16);
  return safe || undefined;
}

/**
 * Resolves the git commit hash at build time without throwing when `.git` is
 * unavailable or git is not installed.
 */
export function resolveGitCommit(options = {}) {
  const env = options.env ?? process.env;
  for (const key of COMMIT_ENV_KEYS) {
    const fromEnv = normalizeGitCommit(env[key]);
    if (fromEnv) return fromEnv;
  }

  const cwd = options.cwd ?? resolve(import.meta.dirname, '..');
  const execGit =
    options.execGit ??
    (() =>
      execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }));

  try {
    const fromGit = normalizeGitCommit(execGit());
    if (fromGit) return fromGit;
  } catch {
    // Fallback cleanly when building outside a git checkout or without git installed.
  }

  return UNKNOWN_GIT_COMMIT;
}

/**
 * Resolves application version (from package.json) and git commit for build-time
 * injection into Electron main, preload, renderer, and headless server bundles.
 */
export function resolveBuildInfo(options = {}) {
  const rootDir = options.rootDir ?? resolve(import.meta.dirname, '..');
  let appVersion = '0.1.0';
  try {
    const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      appVersion = pkg.version.trim();
    }
  } catch {
    // Keep safe fallback version if package.json cannot be read.
  }

  return {
    appVersion,
    gitCommit: resolveGitCommit({ cwd: rootDir, env: options.env, execGit: options.execGit }),
  };
}

/**
 * Produces Vite `define` compile-time constants for build version and git commit.
 */
export function createViteBuildDefines(buildInfo) {
  return {
    __TIDEHAND_APP_VERSION__: JSON.stringify(buildInfo.appVersion),
    __TIDEHAND_GIT_COMMIT__: JSON.stringify(buildInfo.gitCommit),
  };
}
