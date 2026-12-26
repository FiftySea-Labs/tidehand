import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, parse, resolve } from 'node:path';
import { HostError } from '../../shared/host';
import { within } from '../platform/safe-fs';
import { isSensitiveCredentialPath } from '../policy/sensitive-paths';
import { listManagedSkillsBaseDirs, resolveManagedSkillsRoot } from '../policy/storage-layout';
import { ALLOWED_SKILL_COMPANION_EXTENSIONS } from '../skills/frontmatter';
import { isSensitiveWorkspacePath } from './turn-changes';

export function managedSkillsRoot(dataRoot?: string): string {
  if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE', { reason: 'Managed skills directory is unavailable.' });
  const root = resolveManagedSkillsRoot(dataRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return realpathSync(root);
}

/**
 * Returns the canonical managed skills base directory containing `realTargetPath`
 * (supporting both the separated assets root and legacy `<dataRoot>/skills`).
 */
export function resolveContainingManagedSkillsBase(realTargetPath: string, dataRoot: string): string {
  return (
    listManagedSkillsBaseDirs(dataRoot).find(
      (base) => existsSync(base) && within(realpathSync(base), realTargetPath),
    ) ?? resolveManagedSkillsRoot(dataRoot)
  );
}

export function validateCompanionRelativePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized || isAbsolute(normalized) || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: 'Path must be a safe relative path inside the skill directory.',
    });
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: rawPath,
        reason: 'Hidden segments and path traversal are forbidden.',
      });
    }
  }
  if (normalized.toLowerCase() === 'skill.md') {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: 'Pass SKILL.md via the top-level content field.',
    });
  }
  if (isSensitiveWorkspacePath(normalized)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { path: rawPath, reason: 'Sensitive file names are forbidden.' });
  }
  const ext = extname(normalized).toLowerCase();
  if (!ALLOWED_SKILL_COMPANION_EXTENSIONS.has(ext)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: `Unsupported file extension "${ext || '(none)'}". Only non-executable text files are allowed.`,
    });
  }
  return normalized;
}

function stripDarwinPrivatePrefix(p: string): string {
  return process.platform === 'darwin' && p.startsWith('/private/') ? p.slice('/private'.length) : p;
}

/**
 * Purely lexical scope check verifying whether an absolute path falls within already
 * authorized roots, the executor's bound workspace, or explicitly attached run read files,
 * without touching the filesystem on unbound paths.
 */
export function isLexicallyWithinAuthorizedScope(
  candidatePath: string,
  roots: readonly { root: string }[],
  ownWorkspacePath: string | undefined,
  runReadFilePaths: readonly string[],
): boolean {
  const normCandidate = resolve(candidatePath);
  const candidateAliases = [normCandidate, stripDarwinPrivatePrefix(normCandidate)];
  for (const entry of roots) {
    const rootAliases = [entry.root, stripDarwinPrivatePrefix(entry.root)];
    if (candidateAliases.some((cand) => rootAliases.some((r) => within(r, cand)))) {
      return true;
    }
  }
  if (ownWorkspacePath) {
    const wsResolved = resolve(ownWorkspacePath);
    const wsAliases = [wsResolved, stripDarwinPrivatePrefix(wsResolved)];
    if (candidateAliases.some((cand) => wsAliases.some((r) => within(r, cand)))) {
      return true;
    }
  }
  for (const allowed of runReadFilePaths) {
    const allowedResolved = resolve(allowed);
    const allowedAliases = [allowedResolved, stripDarwinPrivatePrefix(allowedResolved)];
    if (candidateAliases.some((cand) => allowedAliases.includes(cand))) {
      return true;
    }
  }
  return false;
}

const BROAD_SYSTEM_ROOTS = new Set([
  '/etc',
  '/system',
  '/usr',
  '/var',
  '/private/etc',
  '/private/var',
  '/bin',
  '/sbin',
  '/library',
  '/applications',
  '/users',
  '/home',
]);

/**
 * Purely lexical sensitivity check for unbound external skill paths so credential directories,
 * secret filenames, filesystem/home/system roots, and internal TideHand dataRoot paths are
 * rejected before any filesystem probing or owner approval prompt.
 */
export function isLexicallySensitiveExternalPath(
  candidatePath: string,
  dataRoot?: string,
  ownWorkspacePath?: string,
): boolean {
  const norm = resolve(candidatePath);
  if (norm === parse(norm).root) return true;
  const trimmed = norm.replace(/\\/g, '/').replace(/\/+$/u, '') || '/';
  const lowerTrimmed = trimmed.toLowerCase();
  if (
    BROAD_SYSTEM_ROOTS.has(lowerTrimmed) ||
    lowerTrimmed.startsWith('/etc/') ||
    lowerTrimmed.startsWith('/private/etc/')
  ) {
    return true;
  }
  const homeResolved = resolve(homedir());
  const homeAliases = [homeResolved, stripDarwinPrivatePrefix(homeResolved)].map(
    (h) => h.replace(/\\/g, '/').replace(/\/+$/u, '') || '/',
  );
  if (homeAliases.includes(trimmed) || homeAliases.includes(stripDarwinPrivatePrefix(trimmed))) {
    return true;
  }
  if (isSensitiveCredentialPath(norm) || isSensitiveWorkspacePath(norm)) return true;
  if (dataRoot) {
    const dataCandidates = [resolve(dataRoot)];
    try {
      dataCandidates.push(realpathSync(dataRoot));
    } catch {
      // Ignore unavailable dataRoot realpath.
    }
    const wsCandidates: string[] = [];
    if (ownWorkspacePath) {
      wsCandidates.push(resolve(ownWorkspacePath));
      try {
        wsCandidates.push(realpathSync(ownWorkspacePath));
      } catch {
        // Ignore unavailable workspace realpath.
      }
    }
    const normAliases = [norm, stripDarwinPrivatePrefix(norm)];
    const insideDataRoot = normAliases.some((cand) =>
      dataCandidates.some((dr) => within(dr, cand) || within(stripDarwinPrivatePrefix(dr), cand)),
    );
    if (insideDataRoot) {
      const insideOwnWs = normAliases.some((cand) =>
        wsCandidates.some((ws) => within(ws, cand) || within(stripDarwinPrivatePrefix(ws), cand)),
      );
      if (!insideOwnWs) return true;
    }
  }
  return false;
}
