import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isSensitivePath, isSensitiveWorkspacePath } from './sensitive-paths';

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

const REDACTED_POSIX_USERS_RE = /^\/Users\/<user>(?:\/(.*))?$/;
const REDACTED_POSIX_HOME_RE = /^\/home\/<user>(?:\/(.*))?$/;
const REDACTED_WIN_USERS_RE = /^([A-Za-z]):\/Users\/<user>(?:\/(.*))?$/;

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function isPathWithinOrEqual(base: string, candidate: string): boolean {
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
 * Restores an OS-home placeholder emitted by outbound text redaction
 * (`/Users/<user>/...`, `/home/<user>/...`, or `C:/Users/<user>/...`) back to
 * the host's real `homedir()` when the placeholder prefix family matches the
 * host home directory and the relative tail contains no `..` traversal.
 *
 * Callers MUST still run all sensitive-path, realpath containment, project-scope,
 * and principal ACL checks on the returned path.
 */
export function expandRedactedHomePath(cleanPath: string, currentHome = homedir()): string {
  if (!cleanPath || !currentHome || !cleanPath.includes('<user>')) return cleanPath;
  const normHome = normalizePosix(currentHome).replace(/\/+$/, '');
  let tail: string | undefined;

  const macMatch = REDACTED_POSIX_USERS_RE.exec(cleanPath);
  if (macMatch && normHome.startsWith('/Users/')) {
    tail = macMatch[1] ?? '';
  } else {
    const linuxMatch = REDACTED_POSIX_HOME_RE.exec(cleanPath);
    if (linuxMatch && normHome.startsWith('/home/')) {
      tail = linuxMatch[1] ?? '';
    } else {
      const winMatch = REDACTED_WIN_USERS_RE.exec(cleanPath);
      if (winMatch && normHome.toLowerCase().startsWith(`${winMatch[1]!.toLowerCase()}:/users/`)) {
        tail = winMatch[2] ?? '';
      }
    }
  }

  if (tail === undefined) return cleanPath;
  if (tail.includes('\0') || tail.split(/[/\\]/).some((seg) => seg === '..')) return cleanPath;
  return tail ? join(currentHome, tail) : currentHome;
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
      if (isPathWithinOrEqual(sysRoot, resolved) || isPathWithinOrEqual(`/private${sysRoot}`, resolved)) {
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
      if (isPathWithinOrEqual(root, resolved)) return true;
    }
  }

  const home = homedir();
  if (home) {
    for (const rel of HARD_BLOCKED_HOME_REL_PREFIXES) {
      const blockedAbs = join(home, rel);
      if (isPathWithinOrEqual(blockedAbs, resolved)) return true;
    }
  }

  // Block `.git/config` and `.tidehand/` case-insensitively anywhere on disk.
  if (lowerPosix.endsWith('/.git/config') || lowerPosix.includes('/.tidehand/')) {
    return true;
  }

  return false;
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
