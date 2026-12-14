import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';

/**
 * Canonical sensitive path and credential file predicates shared across
 * workspace inspection, turn-change snapshots, skill packaging, and harness sandboxes.
 */

export const SENSITIVE_HOME_CREDENTIAL_DIRS = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.config/gcloud',
  '.config/gh',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.terraform.d',
  'Library/Keychains',
] as const;

export const SENSITIVE_HOME_CREDENTIAL_FILES = [
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.docker/config.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.vault-token',
  '.pgpass',
  '.my.cnf',
] as const;

export const SENSITIVE_WORKSPACE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.gnupg',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.terraform.d',
]);

export const SENSITIVE_CREDENTIAL_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.terraform.d',
]);

export const SENSITIVE_FILE_PATTERN =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|\.vault-token|\.pgpass|\.my\.cnf|antigravity-oauth-token|acp_token\.json|id_rsa(?:\.[^\\/]+)?|id_ed25519(?:\.[^\\/]+)?|id_ecdsa(?:\.[^\\/]+)?|id_dsa(?:\.[^\\/]+)?|credentials\.json|application_default_credentials\.json|service-account[^\\/]*\.json|kubeconfig|secrets\.ya?ml|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;

const SSH_PRIVATE_KEY_BASENAME_RE =
  /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|id_ecdsa_sk|id_ed25519_sk|authorized_keys|environment|rc)(?:\..+)?$/i;
const SSH_PRIVATE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;

const SENSITIVE_CREDENTIAL_DIR_AND_DB_PATTERNS: readonly RegExp[] = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.terraform\.d([\\/]|$)/i,
  /(^|[\\/])\.config[\\/](?:gh|gcloud)([\\/]|$)/i,
  /(^|[\\/])\.docker[\\/]config\.json$/i,
  /(^|[\\/])\.claude[\\/]settings(?:\.local)?\.json$/i,
  /(^|[\\/])\.gemini([\\/]|$)/i,
  /(^|[\\/])tidehand\.db(-wal|-shm)?$/i,
  /(^|[\\/])Library[\\/]Keychains([\\/]|$)/i,
];

export const SENSITIVE_SHELL_RE =
  /(?:(?:~\/|\/|^|\s|['"])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.terraform\.d|\.config\/gh|\.config\/gcloud|\.gemini|\.netrc|\.npmrc|\.pypirc|\.vault-token|\.pgpass|\.my\.cnf|\.env(?:\.[a-zA-Z0-9_-]+)?|\.git\/hooks|\.docker\/config\.json|\.claude\/settings(?:\.local)?\.json|Library\/Keychains|antigravity-oauth-token|acp_token\.json|credentials\.json|application_default_credentials\.json|id_rsa|id_ed25519|id_ecdsa|id_dsa|tidehand\.db(?:-wal|-shm)?)\b|\.(?:pem|key|p12|pfx|keystore|jks)(?:\b|$|['"\s]))/iu;

/**
 * Returns true if a workspace-relative path enters sensitive config/credential directories
 * or matches well-known secret filenames (`.env`, private keys, credentials, keystores).
 */
export function isSensitiveWorkspacePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const lowerSeg = segments[i]!.toLowerCase();
    const lowerNext = segments[i + 1]?.toLowerCase();
    if (SENSITIVE_WORKSPACE_DIR_SEGMENTS.has(lowerSeg)) return true;
    if (lowerSeg === '.config' && (lowerNext === 'gh' || lowerNext === 'gcloud')) return true;
  }
  const lowerBase = (segments[segments.length - 1] ?? '').toLowerCase();
  if (isSafeDotenvTemplateBasename(lowerBase)) return false;
  return SENSITIVE_FILE_PATTERN.test(normalized);
}

/**
 * Returns true if a path targets OS/CLI credential stores or secret files
 * (used by ACP directory guards and sandbox checks).
 */
export function isSensitiveCredentialPath(filePath: string): boolean {
  if (SENSITIVE_CREDENTIAL_DIR_AND_DB_PATTERNS.some((re) => re.test(filePath))) return true;
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const lowerBase = (segments[segments.length - 1] ?? '').toLowerCase();
  if (isSafeDotenvTemplateBasename(lowerBase)) return false;
  return SENSITIVE_FILE_PATTERN.test(filePath);
}

/**
 * Returns true strictly for non-secret OpenSSH metadata files inside a `.ssh`
 * directory (`config`, `config.d/*`, `known_hosts`, `known_hosts.old`, and
 * public keys `*.pub`). All private keys and unrelated files return false.
 */
export function isSafeSshConfigOrPublicKeyPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  let sshIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.toLowerCase() === '.ssh') {
      sshIdx = i;
      break;
    }
  }
  if (sshIdx < 0 || sshIdx >= segments.length - 1) return false;
  const ancestors = segments.slice(0, sshIdx);
  for (let i = 0; i < ancestors.length; i += 1) {
    const lowerAnc = ancestors[i]!.toLowerCase();
    if (SENSITIVE_CREDENTIAL_DIR_SEGMENTS.has(lowerAnc)) return false;
    if (lowerAnc === 'library' && ancestors[i + 1]?.toLowerCase() === 'keychains') return false;
  }
  const tail = segments.slice(sshIdx + 1);
  if (tail.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.'))) return false;

  if (tail.length === 1) {
    const file = tail[0]!;
    const lower = file.toLowerCase();
    if (lower === 'config' || lower === 'known_hosts' || lower === 'known_hosts.old') return true;
    if (lower.endsWith('.pub') && !SSH_PRIVATE_KEY_EXT_RE.test(lower)) return true;
    return false;
  }

  if (tail[0]!.toLowerCase() === 'config.d') {
    const leaf = tail[tail.length - 1]!;
    const lowerLeaf = leaf.toLowerCase();
    if (SSH_PRIVATE_KEY_EXT_RE.test(lowerLeaf)) return false;
    if (SENSITIVE_FILE_PATTERN.test(lowerLeaf)) return false;
    if (!lowerLeaf.endsWith('.pub') && SSH_PRIVATE_KEY_BASENAME_RE.test(lowerLeaf)) return false;
    return true;
  }

  return false;
}

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.vault-token',
  '.pgpass',
  '.my.cnf',
  'credentials.json',
  'application_default_credentials.json',
  'kubeconfig',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'tidehand.db',
  'tidehand.db-wal',
  'tidehand.db-shm',
]);

const SAFE_DOTENV_TEMPLATE_SUFFIXES = ['example', 'template', 'sample'] as const;

function isSafeDotenvTemplateBasename(lowerBase: string): boolean {
  return (
    lowerBase.startsWith('.env.') && SAFE_DOTENV_TEMPLATE_SUFFIXES.some((suffix) => lowerBase.endsWith(`.${suffix}`))
  );
}

const MAX_SYMLINK_RESOLUTION_DEPTH = 16;

export function resolveRealOrParentStrict(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_RESOLUTION_DEPTH) {
    throw new Error('ELOOP: symlink depth exceeded');
  }
  const normalized = normalize(resolve(targetPath));
  let cursor = normalized;
  const tail: string[] = [];
  while (cursor) {
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(cursor);
    } catch {
      stat = undefined;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        try {
          const resolvedCursor = realpathSync(cursor);
          return tail.length > 0 ? normalize(resolve(resolvedCursor, ...tail)) : resolvedCursor;
        } catch {
          // Dangling symlink: resolve its link target instead of falling back to parent dir.
          const linkTarget = readlinkSync(cursor);
          const resolvedLink = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cursor), linkTarget);
          const nextTarget = tail.length > 0 ? resolve(resolvedLink, ...tail) : resolvedLink;
          return resolveRealOrParentStrict(nextTarget, depth + 1);
        }
      }
      const resolvedCursor = realpathSync(cursor);
      return tail.length > 0 ? normalize(resolve(resolvedCursor, ...tail)) : resolvedCursor;
    }
    const next = dirname(cursor);
    if (!next || next === cursor) break;
    tail.unshift(cursor.slice(next.length).replace(/^[/\\]+/, ''));
    cursor = next;
  }
  return normalized;
}

export function resolveRealOrParent(targetPath: string): string {
  const normalized = normalize(resolve(targetPath));
  try {
    return resolveRealOrParentStrict(normalized);
  } catch {
    // Fall back to normalized absolute path if filesystem inspection fails.
    return normalized;
  }
}

/**
 * Checks whether a path resides strictly inside the bound workspace directory,
 * resolving symlinks (including dangling symlinks) to prevent workspace escape.
 */
export function isWithinWorkspace(targetPath: string, workspacePath: string): boolean {
  try {
    const resolvedTarget = resolveRealOrParentStrict(targetPath);
    const resolvedRoot = resolveRealOrParentStrict(workspacePath);
    const rel = relative(resolvedRoot, resolvedTarget);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  } catch {
    // Fail closed on symlink loops or unreadable symlink targets.
    return false;
  }
}

/**
 * Hard-denies paths touching OS credentials, SSH/GPG keys, dotenv secrets,
 * Git hooks, or TideHand's own application data internals (while permitting
 * normal project files inside the BOT's own managed workspace directory).
 */
export function isSensitivePath(
  targetPath: string,
  dataRoot?: string,
  workspacePath?: string,
  allowedReadFiles?: readonly string[],
  options?: { allowSafeSshConfig?: boolean },
): boolean {
  const resolved = resolveRealOrParent(targetPath);
  if (allowedReadFiles?.length) {
    for (const allowed of allowedReadFiles) {
      if (resolveRealOrParent(allowed) === resolved) return false;
    }
  }
  const inOwnWorkspace = workspacePath ? isWithinWorkspace(resolved, workspacePath) : false;
  if (dataRoot && isWithinWorkspace(resolved, dataRoot) && !inOwnWorkspace) return true;

  const segments = resolved.split(/[/\\]+/u).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]!.toLowerCase() === 'library' && segments[i + 1]!.toLowerCase() === 'keychains') {
      return true;
    }
  }

  if (options?.allowSafeSshConfig && isSafeSshConfigOrPublicKeyPath(resolved)) {
    return false;
  }

  const base = segments[segments.length - 1] ?? '';
  const lowerBase = base.toLowerCase();

  if (SENSITIVE_BASENAMES.has(lowerBase)) return true;
  if (!isSafeDotenvTemplateBasename(lowerBase) && SENSITIVE_FILE_PATTERN.test(resolved)) {
    return true;
  }

  for (let i = 0; i < segments.length; i += 1) {
    const lowerSeg = segments[i]!.toLowerCase();
    const lowerNext = segments[i + 1]?.toLowerCase();
    if (SENSITIVE_CREDENTIAL_DIR_SEGMENTS.has(lowerSeg)) return true;
    if (lowerSeg === '.config' && (lowerNext === 'gh' || lowerNext === 'gcloud')) return true;
    if (lowerSeg === '.docker' && lowerNext === 'config.json') return true;
    if (lowerSeg === '.claude' && (lowerNext === 'settings.json' || lowerNext === 'settings.local.json')) return true;
    if (lowerSeg === '.git' && lowerNext === 'hooks') return true;
  }

  return false;
}
