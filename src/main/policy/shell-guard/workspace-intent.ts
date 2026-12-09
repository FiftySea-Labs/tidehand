import { isAbsolute, resolve } from 'node:path';
import { NETWORK_FETCH_BINS, type ShellSegment } from './parser';

const EXTRA_NETWORK_BINS: ReadonlySet<string> = new Set([
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'telnet',
  'ftp',
  'dig',
  'nslookup',
  'ping',
  'traceroute',
  'whois',
  'gh',
  'aws',
  'gcloud',
  'az',
  'kubectl',
  'docker',
]);

const GIT_NETWORK_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'push',
  'pull',
  'fetch',
  'clone',
  'ls-remote',
  'remote',
  'submodule',
]);

const JS_PKG_NETWORK_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'install',
  'i',
  'add',
  'update',
  'up',
  'upgrade',
  'publish',
  'login',
  'logout',
  'whoami',
  'audit',
  'outdated',
  'dlx',
  'create',
]);

const OTHER_PKG_NETWORK_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'install',
  'download',
  'upgrade',
  'publish',
  'get',
  'update',
  'add',
]);

const INLINE_SCRIPT_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(['-c']),
  node: new Set(['-e', '--eval', '-p', '--print']),
  ruby: new Set(['-e']),
  perl: new Set(['-e', '-E']),
  php: new Set(['-r']),
  bash: new Set(['-c']),
  sh: new Set(['-c']),
  zsh: new Set(['-c']),
  osascript: new Set(['-e']),
  pwsh: new Set(['-c', '-command']),
  powershell: new Set(['-c', '-command']),
};

const WORKSPACE_SKILL_SHELL_RE = /(?:^|[\s"'`=/\\])\.(?:agents|claude)[/\\]skills(?:$|[\s"'`/\\])/i;
const WORKSPACE_SKILL_DIR_OR_PARENT_RE = /(?:^|[\s"'/\\=])(?:\.agents|\.claude)(?:$|[\s"'/\\])/i;
const INLINE_ABS_PATH_RE = /(?<![a-zA-Z0-9+.-]:)\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+/g;

function normalizeInterpreterBin(bin: string): string {
  const lower = bin.toLowerCase();
  if (INLINE_SCRIPT_FLAGS[lower]) return lower;
  const versioned = /^(python|ruby|perl|php)\d+(?:\.\d+)*$/i.exec(lower);
  if (versioned?.[1]) return versioned[1].toLowerCase();
  return lower;
}

function firstSubcommandArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!token || token === '--') continue;
    if (token.startsWith('-')) {
      if (token === '-C' || token === '-c' || token === '--prefix' || token === '--dir' || token === '-w') {
        i += 1;
      }
      continue;
    }
    return token.toLowerCase();
  }
  return undefined;
}

/**
 * Detects whether any parsed shell segment primarily intends outbound network
 * access so `workspace_auto` offline-sandbox auto-allow does not silently
 * execute commands that require network approval.
 */
export function detectShellNetworkIntent(segments: readonly ShellSegment[]): boolean {
  for (const seg of segments) {
    const bin = seg.bin.toLowerCase();
    if (NETWORK_FETCH_BINS.has(bin) || EXTRA_NETWORK_BINS.has(bin)) return true;
    const sub = firstSubcommandArg(seg.args);
    if (!sub) continue;
    if (bin === 'git' && GIT_NETWORK_SUBCOMMANDS.has(sub)) return true;
    if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') && JS_PKG_NETWORK_SUBCOMMANDS.has(sub)) {
      return true;
    }
    if (
      (bin === 'pip' ||
        bin === 'pip3' ||
        bin === 'uv' ||
        bin === 'poetry' ||
        bin === 'cargo' ||
        bin === 'go' ||
        bin === 'brew') &&
      OTHER_PKG_NETWORK_SUBCOMMANDS.has(sub)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a shell command or working directory references `.agents` / `.claude`
 * (including `.agents/skills` or `.claude/skills`), keeping workspace skill files
 * protected from unapproved shell mutations under `workspace_auto`.
 */
export function shellTouchesWorkspaceSkillPath(command: string, cwd?: string): boolean {
  if (WORKSPACE_SKILL_SHELL_RE.test(command) || WORKSPACE_SKILL_DIR_OR_PARENT_RE.test(command)) return true;
  if (cwd) {
    const normalizedCwd = cwd.replace(/\\/g, '/');
    if (WORKSPACE_SKILL_SHELL_RE.test(normalizedCwd) || WORKSPACE_SKILL_DIR_OR_PARENT_RE.test(normalizedCwd)) {
      return true;
    }
  }
  return false;
}

/**
 * Conservatively checks whether any parsed shell argument, raw word (including env assignments
 * and inline script payloads), or redirection references a path outside the bound workspace
 * (or allowed sandbox temp dir).
 */
export function shellSegmentsReferenceOutsideWorkspace(
  segments: readonly ShellSegment[],
  cwd: string,
  workspaceRoot: string,
  extraAllowedRoots: readonly string[] = [],
): boolean {
  const allowedRoots = [resolve(workspaceRoot), ...extraAllowedRoots.map((r) => resolve(r))];
  const isInsideAllowed = (absPath: string): boolean =>
    allowedRoots.some((root) => {
      const normalizedRoot = root.replace(/\/+$/, '') || '/';
      return absPath === normalizedRoot || absPath.startsWith(`${normalizedRoot}/`);
    });

  const isSafeDevicePath = (p: string): boolean =>
    p === '/dev/null' || p === '/dev/stdout' || p === '/dev/stderr' || p === '/dev/stdin';

  const inspectCandidate = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (isSafeDevicePath(trimmed)) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return false;
    if (/^(?:~|\$\{?HOME\}?)(?:$|\/)/u.test(trimmed)) return true;
    let expanded = trimmed;
    if (trimmed.includes('=')) {
      const eqIdx = trimmed.indexOf('=');
      if (trimmed.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed)) {
        expanded = trimmed.slice(eqIdx + 1);
      }
    }
    if (!expanded || expanded.startsWith('-')) return false;
    if (isSafeDevicePath(expanded)) return false;
    if (/^(?:~|\$\{?HOME\}?)(?:$|\/)/u.test(expanded)) return true;
    if (isAbsolute(expanded)) {
      return !isInsideAllowed(resolve(expanded));
    }
    if (expanded === '..' || expanded.startsWith('../') || expanded.includes('/../') || expanded.endsWith('/..')) {
      return !isInsideAllowed(resolve(cwd, expanded));
    }
    return false;
  };

  const inspectInlineScriptPayload = (payload: string): boolean => {
    if (/(?:^|[\s"'(=])(?:~\/|\$\{?HOME\}?|\.\.\/)/.test(payload)) return true;
    const withoutUrls = payload.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`)]+/g, ' ');
    INLINE_ABS_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_ABS_PATH_RE.exec(withoutUrls)) !== null) {
      const candidate = match[0];
      if (!candidate || isSafeDevicePath(candidate)) continue;
      if (!isInsideAllowed(resolve(candidate))) return true;
    }
    return false;
  };

  for (const seg of segments) {
    for (const redir of seg.outputRedirections) {
      if (inspectCandidate(redir)) return true;
    }
    for (const redir of seg.inputRedirections) {
      if (inspectCandidate(redir)) return true;
    }
    for (const rawWord of seg.rawWords) {
      if (inspectCandidate(rawWord)) return true;
    }
    const normalizedBin = normalizeInterpreterBin(seg.bin);
    const inlineFlags = INLINE_SCRIPT_FLAGS[normalizedBin];
    for (let i = 0; i < seg.args.length; i += 1) {
      const arg = seg.args[i]!;
      if (inspectCandidate(arg)) return true;
      if (inlineFlags && inlineFlags.has(arg.toLowerCase()) && seg.args[i + 1]) {
        if (inspectInlineScriptPayload(seg.args[i + 1]!)) return true;
      }
    }
  }
  return false;
}
