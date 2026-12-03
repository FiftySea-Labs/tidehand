import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const ACP_IDLE_RELEASE_THRESHOLD_MS = 90 * 60_000;
export const ACP_SHORT_SCHEDULE_EXEMPT_MS = 60 * 60_000;
const MAX_ANCESTOR_WALK = 64;

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.env(\.[^\\/]+)?$/i,
  /(^|[\\/])id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /(^|[\\/])Library[\\/]Keychains([\\/]|$)/i,
];

function isSubpath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function isSensitiveCredentialPath(filePath: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(filePath));
}

/**
 * Resolves a target path safely by walking up existing ancestors (up to 64 levels)
 * to expand symlinks while failing closed on dangling/circular symlinks and URL schemes.
 */
export function resolveTargetPathFailClosed(rawTarget: string, cwd: string): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);

  // Reject dangling symlinks explicitly.
  try {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink() && !existsSync(candidate)) {
      return null;
    }
  } catch {
    // Non-existent path: walk ancestors below.
  }

  let probe = candidate;
  const tailSegments: string[] = [];
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth++) {
    if (existsSync(probe)) {
      try {
        const realBase = realpathSync(probe);
        return tailSegments.length > 0 ? resolve(realBase, ...tailSegments) : realBase;
      } catch {
        return null;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) return null;
    const base = probe.slice(parent.length).replace(/^[\\/]+/, '');
    if (base) tailSegments.unshift(base);
    probe = parent;
  }
  return null;
}

/**
 * Monotonic generation-guarded directory authorization for ACP plugin engines.
 * Prevents TOCTOU revocation races by comparing `directoryGeneration` before and after
 * path resolution and strictly separating host-managed internal directories from user grants.
 */
export class AcpDirectoryGuard {
  private generation = 0;
  private writableDirs: string[] = [];
  private readOnlyDirs: string[] = [];
  private hostLibraryRoot?: string;

  constructor(cwd: string, options?: { writableDirs?: string[]; readOnlyDirs?: string[]; hostLibraryRoot?: string }) {
    this.setGrants([cwd, ...(options?.writableDirs ?? [])], options?.readOnlyDirs ?? [], options?.hostLibraryRoot);
  }

  get directoryGeneration(): number {
    return this.generation;
  }

  setGrants(writableDirs: string[], readOnlyDirs: string[] = [], hostLibraryRoot?: string): number {
    const resolveGrantDir = (dir: string) => {
      if (existsSync(dir)) {
        try {
          return realpathSync(dir);
        } catch {
          return resolve(dir);
        }
      }
      return resolveTargetPathFailClosed(dir, '/') ?? resolve(dir);
    };
    const normalize = (list: string[]) => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const dir of list) {
        if (!dir || typeof dir !== 'string') continue;
        const resolved = resolveGrantDir(dir);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          out.push(resolved);
        }
      }
      return out;
    };
    this.writableDirs = normalize(writableDirs);
    this.readOnlyDirs = normalize(readOnlyDirs);
    this.hostLibraryRoot = hostLibraryRoot ? resolveGrantDir(hostLibraryRoot) : undefined;
    this.generation += 1;
    return this.generation;
  }

  /**
   * Returns user-authorized extra directories for ACP handshake while omitting
   * host-managed internal library slots so focus switches never invalidate prompt caches.
   */
  userHandshakeDirs(): string[] {
    if (!this.hostLibraryRoot) return [...this.writableDirs];
    return this.writableDirs.filter((dir) => dir !== this.hostLibraryRoot);
  }

  /**
   * Verifies a write target against current writable grants with TOCTOU generation re-check.
   */
  verifyWritePath(
    rawTarget: string,
    cwd: string,
    beforeCommit?: () => void,
  ): { allowed: boolean; resolvedPath?: string; reason?: string; generation: number } {
    const snapGen = this.generation;
    const snapWritable = [...this.writableDirs];
    const snapReadOnly = [...this.readOnlyDirs];
    const snapLibrary = this.hostLibraryRoot;

    const resolved = resolveTargetPathFailClosed(rawTarget, cwd);
    if (!resolved) {
      return { allowed: false, reason: 'PATH_UNRESOLVABLE_OR_DANGLING_SYMLINK', generation: snapGen };
    }
    if (isSensitiveCredentialPath(resolved)) {
      return { allowed: false, resolvedPath: resolved, reason: 'SENSITIVE_CREDENTIAL_PATH', generation: snapGen };
    }
    if (snapLibrary && isSubpath(snapLibrary, resolved)) {
      return { allowed: false, resolvedPath: resolved, reason: 'READ_ONLY_LIBRARY_ROOT', generation: snapGen };
    }
    if (snapReadOnly.some((ro) => isSubpath(ro, resolved))) {
      return { allowed: false, resolvedPath: resolved, reason: 'READ_ONLY_DIRECTORY', generation: snapGen };
    }
    const withinWritable = snapWritable.some((dir) => isSubpath(dir, resolved));
    if (!withinWritable) {
      return { allowed: false, resolvedPath: resolved, reason: 'OUTSIDE_WRITABLE_DIRS', generation: snapGen };
    }

    // Hook for async/concurrent race simulation before final decision.
    beforeCommit?.();

    // Fail closed if directory grants changed while validating.
    if (this.generation !== snapGen) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: 'DIRECTORY_GRANT_REVOKED_RACE',
        generation: this.generation,
      };
    }
    return { allowed: true, resolvedPath: resolved, generation: snapGen };
  }

  /**
   * Verifies a read target against current writable, read-only, or library grants
   * while blocking sensitive credential paths and TOCTOU grant revocation races.
   */
  verifyReadPath(
    rawTarget: string,
    cwd: string,
    beforeCommit?: () => void,
  ): { allowed: boolean; resolvedPath?: string; reason?: string; generation: number } {
    const snapGen = this.generation;
    const snapWritable = [...this.writableDirs];
    const snapReadOnly = [...this.readOnlyDirs];
    const snapLibrary = this.hostLibraryRoot;

    const resolved = resolveTargetPathFailClosed(rawTarget, cwd);
    if (!resolved) {
      return { allowed: false, reason: 'PATH_UNRESOLVABLE_OR_DANGLING_SYMLINK', generation: snapGen };
    }
    if (isSensitiveCredentialPath(resolved)) {
      return { allowed: false, resolvedPath: resolved, reason: 'SENSITIVE_CREDENTIAL_PATH', generation: snapGen };
    }
    const withinAllowed =
      snapWritable.some((dir) => isSubpath(dir, resolved)) ||
      snapReadOnly.some((dir) => isSubpath(dir, resolved)) ||
      Boolean(snapLibrary && isSubpath(snapLibrary, resolved));
    if (!withinAllowed) {
      return { allowed: false, resolvedPath: resolved, reason: 'OUTSIDE_ALLOWED_DIRS', generation: snapGen };
    }

    beforeCommit?.();

    if (this.generation !== snapGen) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: 'DIRECTORY_GRANT_REVOKED_RACE',
        generation: this.generation,
      };
    }
    return { allowed: true, resolvedPath: resolved, generation: snapGen };
  }
}

/**
 * Determines whether an idle ACP runtime should be kept warm to preserve prompt caches.
 * Uses a 90-minute threshold and exempts sessions bound to active <= 60-minute schedules.
 */
export function shouldKeepAcpRuntimeWarm(params: {
  idleMs: number;
  shortestActiveScheduleIntervalMs?: number;
}): boolean {
  if (
    typeof params.shortestActiveScheduleIntervalMs === 'number' &&
    params.shortestActiveScheduleIntervalMs > 0 &&
    params.shortestActiveScheduleIntervalMs <= ACP_SHORT_SCHEDULE_EXEMPT_MS
  ) {
    return true;
  }
  return params.idleMs < ACP_IDLE_RELEASE_THRESHOLD_MS;
}
