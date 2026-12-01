/**
 * Node-side build commit resolver for Electron main, headless server, and dev/test runners.
 *
 * Resolution order:
 * 1. Explicit caller override;
 * 2. Compile-time `__TIDEHAND_GIT_COMMIT__` injected by Vite during build/packaging;
 * 3. Standard CI / override environment variables;
 * 4. One-time best-effort `git rev-parse --short=7 HEAD` in non-packaged Node runtimes (e.g. `tsx` dev);
 * 5. Safe `'unknown'` fallback so packaged or git-less environments never fail.
 */

import { execFileSync } from 'node:child_process';
import { getInjectedGitCommit, normalizeGitCommit, UNKNOWN_GIT_COMMIT } from '../../shared/build-info';

const ENV_COMMIT_KEYS = [
  'TIDEHAND_GIT_COMMIT',
  'GITHUB_SHA',
  'VERCEL_GIT_COMMIT_SHA',
] as const;

let cachedDevGitCommit: string | null | undefined;

export interface ResolveMainBuildCommitOptions {
  override?: string;
  isPackaged?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Disable process-wide git cache (intended for unit tests). */
  disableCache?: boolean;
  execGit?: () => string;
}

export function resolveMainBuildCommit(options: ResolveMainBuildCommitOptions = {}): string {
  const explicit = normalizeGitCommit(options.override);
  if (explicit) return explicit;

  const injected = getInjectedGitCommit();
  if (injected) return injected;

  const env = options.env ?? process.env;
  for (const key of ENV_COMMIT_KEYS) {
    const fromEnv = normalizeGitCommit(env[key]);
    if (fromEnv) return fromEnv;
  }

  if (options.isPackaged) {
    return UNKNOWN_GIT_COMMIT;
  }

  if (!options.disableCache && !options.execGit && cachedDevGitCommit !== undefined) {
    return cachedDevGitCommit ?? UNKNOWN_GIT_COMMIT;
  }

  let resolved: string | undefined;
  try {
    const raw = options.execGit
      ? options.execGit()
      : execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
          cwd: options.cwd ?? process.cwd(),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    resolved = normalizeGitCommit(raw);
  } catch {
    resolved = undefined;
  }

  if (!options.disableCache && !options.execGit) {
    cachedDevGitCommit = resolved ?? null;
  }

  return resolved ?? UNKNOWN_GIT_COMMIT;
}
