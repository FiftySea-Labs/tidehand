import { SAFE_GIT_SUBCOMMANDS, SAFE_READONLY_BINS, type ShellSegment } from './parser';
import { hasFileWritingGitTraceAssignment } from './process-and-env-rules';

const SAFE_GH_READONLY_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['view', 'list', 'diff', 'checks', 'status'])],
  ['issue', new Set(['view', 'list', 'status'])],
  ['run', new Set(['view', 'list'])],
  ['release', new Set(['view', 'list'])],
  ['repo', new Set(['view'])],
  ['workflow', new Set(['view', 'list'])],
  ['label', new Set(['list'])],
  ['gist', new Set(['view', 'list'])],
  ['search', new Set(['repos', 'issues', 'prs', 'code', 'commits'])],
  ['auth', new Set(['status'])],
]);

const DANGEROUS_GIT_LONG_OPTS = [
  '--output',
  '--ext-diff',
  '--open-files-in-pager',
  '--filters',
  '--textconv',
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--git-dir',
  '--work-tree',
  '--config-env',
] as const;

const GIT_CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
const GIT_CONFIG_WRITE_FLAGS = new Set([
  '--unset',
  '--unset-all',
  '--add',
  '--replace-all',
  '--remove-section',
  '--rename-section',
  '--edit',
  '-e',
]);

const MAX_FETCH_TARGET_CHARS = 4_096;

function parseNumericHostComponent(part: string): number | null {
  if (/^0[xX][0-9a-fA-F]+$/u.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/u.test(part)) return Number.parseInt(part, 8);
  if (part === '0') return 0;
  if (/^[1-9]\d*$/u.test(part)) return Number(part);
  return null;
}

function extractFetchHost(rawTarget: string): string {
  const nulIdx = rawTarget.indexOf('\0');
  const beforeNul = nulIdx >= 0 ? rawTarget.slice(0, nulIdx) : rawTarget;
  return beforeNul
    .replace(/^[a-z][\w+.-]*:\/\//iu, '')
    .replace(/[/?#].*$/u, '')
    .replace(/^[^@]*@/u, '')
    .replace(/:\d+$/u, '')
    .replace(/[\s\u0000-\u001f\u007f]/gu, '')
    .replace(/\.+$/u, '')
    .toLowerCase();
}

function parseIpv4Prefix(host: string): { a: number; b: number; unprovable?: boolean } | null {
  const numeric = /^(?:0[xX][0-9a-fA-F]+|\d+)$/u;
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((part) => numeric.test(part))) {
    const p0 = parseNumericHostComponent(parts[0]!);
    const p1 = parseNumericHostComponent(parts[1]!);
    if (p0 === null || p1 === null) return { a: -1, b: -1, unprovable: true };
    return { a: p0, b: parts.length === 2 ? (p1 >>> 16) & 255 : p1 };
  }
  if (numeric.test(host)) {
    const n = parseNumericHostComponent(host);
    if (n === null) return { a: -1, b: -1, unprovable: true };
    if (n >= 0 && n <= 0xffffffff) return { a: (n >>> 24) & 255, b: (n >>> 16) & 255 };
  }
  return null;
}

function isInternalHostForm(rawTarget: string): boolean {
  const host = extractFetchHost(rawTarget);
  if (!host) return true;
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.startsWith('[')
  ) {
    return true;
  }
  const ip = parseIpv4Prefix(host);
  if (ip === null) return false;
  if (ip.unprovable) return true;
  const { a, b } = ip;
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Alibaba Cloud metadata endpoint (100.100.100.200) and CGNAT range (100.64.0.0/10).
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Returns true when a URL or host token targets localhost, private RFC1918/CGNAT
 * addresses, link-local / cloud metadata endpoints, IPv6 literals, or obfuscated
 * percent-encoded / hex / octal / integer IP encodings.
 */
export function isInternalFetchTarget(rawTarget: string): boolean {
  if (!rawTarget || rawTarget.length > MAX_FETCH_TARGET_CHARS) return true;
  const forms: string[] = [rawTarget];
  let cur = rawTarget;
  for (let round = 0; round < 3 && /%[0-9a-fA-F]{2}/u.test(cur); round += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (decoded === cur) break;
    cur = decoded;
    forms.push(cur);
  }
  return forms.some(isInternalHostForm);
}

/**
 * Verifies a `SAFE_READONLY_BINS` invocation has no sneaky file-write, command-exec,
 * or process-environment-dump flags (e.g. `sort -o`, `rg --pre`, `jq -i`/`env`,
 * `uniq in out`, `ps -E`/`--environ`).
 */
export function isSafeReadonlyBinWithArgs(bin: string, args: readonly string[]): boolean {
  if (!SAFE_READONLY_BINS.has(bin)) return false;
  if (bin === 'sort') {
    if (
      args.some(
        (a) => a === '-o' || a.startsWith('-o') || a.startsWith('--output') || a.startsWith('--compress-program'),
      )
    ) {
      return false;
    }
  }
  if (bin === 'base64' || bin === 'tree') {
    if (args.some((a) => a === '-o' || a.startsWith('-o') || a === '--output' || a.startsWith('--output='))) {
      return false;
    }
  }
  if (bin === 'rg') {
    if (
      args.some(
        (a) => a === '--pre' || a.startsWith('--pre=') || a === '--hostname-bin' || a.startsWith('--hostname-bin='),
      )
    ) {
      return false;
    }
  }
  if (bin === 'jq' || bin === 'yq') {
    if (args.some((a) => a === '-i' || a === '--in-place' || a === '--inplace')) return false;
    if (args.some((a) => /(?<!\.)\b(?:env|strenv)\b|\$ENV\b/u.test(a))) return false;
  }
  if (bin === 'uniq') {
    const positionals = args.filter((a) => !a.startsWith('-'));
    if (positionals.length >= 2) return false;
  }
  if (bin === 'ps') {
    const dumpsEnv = args.some((a) => {
      if (a.startsWith('--')) return a.startsWith('--environ');
      if (a.startsWith('-')) return a.includes('E');
      return /^[A-Za-z]+$/u.test(a) && a.includes('e');
    });
    if (dumpsEnv) return false;
  }
  return true;
}

/**
 * Returns true strictly for allowlisted read-only `gh` subcommands without
 * `--web`/`-w` browser launches or `--show-token`/`-t` secret dumps.
 */
export function isSafeReadonlyGh(args: readonly string[]): boolean {
  const command = args[0];
  const sub = args[1];
  if (!command || command.startsWith('-') || !sub || sub.startsWith('-')) return false;
  const safeSubs = SAFE_GH_READONLY_SUBCOMMANDS.get(command.toLowerCase());
  if (!safeSubs?.has(sub.toLowerCase())) return false;
  return args.slice(2).every((tok) => {
    if (/^--web(?:$|=)/u.test(tok)) return false;
    if (/^--show-token(?:$|=)/u.test(tok)) return false;
    if (/^-[a-zA-Z]*[wt]/u.test(tok)) return false;
    return true;
  });
}

/**
 * Evaluates whether a `git` segment is strictly read-only, including safe
 * `git config --get/--get-all/--get-regexp/--list` queries while blocking
 * config writes, external `--file`, dangerous global options, and `ext::`/`fd::` helpers.
 */
export function isSafeReadonlyGit(
  args: readonly string[],
  isPathOutside: (candidate: string) => boolean,
  looksLikePath?: (token: string) => boolean,
): boolean {
  for (const tok of args) {
    if (/(?:^|=)(?:ext|fd)::/iu.test(tok)) return false;
    if (tok === '--no-index' || tok.startsWith('--no-index=')) return false;
    if (tok === '-o' || tok === '-O' || /^-o.+|^-O.+/u.test(tok)) return false;
    if (tok === '-c' || /^-c.+/u.test(tok)) return false;
    if (tok.startsWith('--')) {
      const name = tok.split('=')[0]!;
      if (name.length >= 3 && DANGEROUS_GIT_LONG_OPTS.some((full) => full.startsWith(name))) {
        return false;
      }
    }
    if (looksLikePath && looksLikePath(tok) && isPathOutside(tok)) {
      return false;
    }
  }

  let subIdx = 0;
  while (subIdx < args.length) {
    const tok = args[subIdx]!;
    if (!tok.startsWith('-')) break;
    if (tok === '-C') {
      const dir = args[subIdx + 1];
      if (!dir || isPathOutside(dir)) return false;
      subIdx += 2;
      continue;
    }
    if (tok === '--no-pager' || tok === '--no-optional-locks' || tok === '--bare') {
      subIdx += 1;
      continue;
    }
    return false;
  }
  const sub = args[subIdx]?.toLowerCase();
  if (!sub) return false;
  const subArgs = args.slice(subIdx + 1);

  if (sub === 'config') {
    let sawReadFlag = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const tok = subArgs[i]!;
      if (GIT_CONFIG_WRITE_FLAGS.has(tok)) return false;
      if (GIT_CONFIG_READ_FLAGS.has(tok)) {
        sawReadFlag = true;
        continue;
      }
      if (tok === '-f' || tok === '--file') {
        const fileTarget = subArgs[++i];
        if (!fileTarget || isPathOutside(fileTarget)) return false;
        continue;
      }
      if (tok.startsWith('--file=')) {
        const fileTarget = tok.slice('--file='.length);
        if (!fileTarget || isPathOutside(fileTarget)) return false;
      }
    }
    return sawReadFlag;
  }

  if (sub === 'reflog') {
    const action = subArgs.find((t) => !t.startsWith('-'))?.toLowerCase();
    return !action || !/^(?:expire|delete|drop)$/u.test(action);
  }

  if (sub === 'remote') {
    const action = subArgs.find((t) => !t.startsWith('-'))?.toLowerCase();
    if (!action) return true;
    if (/^(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)$/u.test(action)) return false;
    if (action === 'show') return subArgs.includes('-n');
    return action === 'get-url';
  }

  if (SAFE_GIT_SUBCOMMANDS.has(sub)) return true;

  if (sub === 'branch') {
    const readonlyBranchLongFlags = new Set([
      '--all',
      '--remotes',
      '--verbose',
      '--quiet',
      '--abbrev',
      '--no-abbrev',
      '--color',
      '--no-color',
      '--column',
      '--no-column',
      '--show-current',
      '--ignore-case',
      '--omit-empty',
      '--recurse-submodules',
    ]);
    const branchFilterValueFlags = new Set([
      '--contains',
      '--no-contains',
      '--merged',
      '--no-merged',
      '--points-at',
      '--sort',
      '--format',
    ]);
    let explicitListMode = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const a = subArgs[i]!;
      if (a === '--list' || a === '-l') {
        explicitListMode = true;
        continue;
      }
      if (
        a === '--delete' ||
        a === '--delete-merged' ||
        a.startsWith('--delete') ||
        a.startsWith('--move') ||
        a.startsWith('--copy') ||
        a.startsWith('--force') ||
        a === '--set-upstream-to' ||
        a.startsWith('--set-upstream-to=') ||
        a === '--unset-upstream' ||
        a.startsWith('--edit-description') ||
        a === '--track' ||
        a.startsWith('--track=') ||
        a === '--no-track' ||
        a.startsWith('--create-reflog')
      ) {
        return false;
      }
      if (a.startsWith('--')) {
        const eqIdx = a.indexOf('=');
        const flagName = eqIdx >= 0 ? a.slice(0, eqIdx) : a;
        if (branchFilterValueFlags.has(flagName)) {
          // Only consume the next token as an optional commit/pattern argument if it is not another flag
          // so `git branch --no-merged -D` or `git branch --merged -d` never skips `-d`/`-D`.
          if (eqIdx < 0 && subArgs[i + 1] !== undefined && !subArgs[i + 1]!.startsWith('-')) {
            i += 1;
          }
          continue;
        }
        if (readonlyBranchLongFlags.has(flagName)) {
          continue;
        }
        return false;
      }
      if (a.startsWith('-') && a.length > 1) {
        const flags = a.slice(1);
        if (/[dDmMcCfuUt]/u.test(flags)) return false;
        if (flags.includes('l')) explicitListMode = true;
        continue;
      }
      // A positional argument without `--list`/`-l` creates a new branch (write operation).
      if (!explicitListMode) return false;
    }
    return true;
  }
  if (sub === 'tag') {
    return subArgs.includes('-l') || subArgs.includes('--list') || subArgs.length === 0;
  }
  return false;
}

/**
 * Evaluates whether a `sed` invocation is strictly read-only: rejects `-i`/`--in-place`,
 * `-f`/`--file` scripts, and write (`w`/`W`) or command-execution (`e`) commands/flags.
 */
export function isSafeReadonlySed(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-i' || /^-[A-Za-z]*i/u.test(a) || a === '--in-place' || a.startsWith('--in-place=')) return false;
    if (a === '-f' || /^-[A-Za-z]*f/u.test(a) || a === '--file' || a.startsWith('--file=')) return false;
    // Detect sed `w`/`W` (write to file) or `e` (execute shell command) in script expressions,
    // including address-prefixed forms (`1w out`, `1e id`) and `s///w` / `s///e` substitution flags.
    if (
      /(?:^|[;}\s\d$,!])(?:w|W)\s+\S/u.test(a) ||
      /(?:^|[;}\s\d$,!])e(?:\s|$|;)/u.test(a) ||
      /(?:^|[;}\s\d$,!])s([^A-Za-z0-9\s])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[A-Za-z0-9]*[weW]/u.test(a)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates whether an `awk` invocation is strictly read-only: rejects `system()`,
 * `getline`, output redirections (`>`/`>>`), and pipe-to-command (`|`) syntax.
 */
export function isSafeReadonlyAwk(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === '-f' || a === '--file' || a.startsWith('--file=') || a === '-i' || a === '--include') return false;
    if (/\bsystem\s*\(|\bgetline\b|[>|]/u.test(a)) return false;
  }
  return true;
}

/**
 * Detects commands that dump the entire process environment (potentially leaking
 * injected tokens/secrets), which must require `prompt-each-time` confirmation
 * and never be auto-remembered in session approvals.
 */
export function isFullEnvironmentDumpSegment(seg: ShellSegment): boolean {
  const bin = seg.bin;
  if (!bin) {
    // `unwrapCommand` strips `env` when bare (`env` with no following command leaves `bin === ''`).
    return seg.rawWords.length > 0 && seg.rawWords.every((w) => w === 'env' || w.startsWith('-'));
  }
  if (bin === 'env') {
    return seg.args.every((a) => a.startsWith('-'));
  }
  if (bin === 'printenv') {
    let afterDoubleDash = false;
    for (const tok of seg.args) {
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash || !tok.startsWith('-')) {
        return false;
      }
    }
    return true;
  }
  if (bin === 'set') {
    return seg.args.length === 0;
  }
  if (bin === 'export' || bin === 'declare' || bin === 'typeset') {
    if (seg.args.length === 0) return true;
    // Flag-only invocations without assignments (e.g. `export -p`, `export -px`, `declare -x`, `typeset -x`)
    // dump all exported/declared environment variables.
    return seg.args.every((a) => a.startsWith('-') && !a.includes('='));
  }
  return false;
}

/**
 * Evaluates whether a single parsed shell segment is strictly read-only and safe
 * to auto-allow without mutating workspace files, exfiltrating secrets, or reaching
 * outside authorized directories.
 */
export function isSegmentSafeReadonly(
  seg: ShellSegment,
  looksLikePath: (token: string) => boolean,
  isPathOutside: (candidate: string) => boolean,
): boolean {
  if (!seg.bin || seg.hasSubstitution || seg.hasHeredoc) return false;
  if (seg.outputRedirections.some((out) => out !== '/dev/null')) return false;
  if (hasFileWritingGitTraceAssignment(seg)) return false;
  if (isFullEnvironmentDumpSegment(seg)) return false;

  // Reject bare env/printenv/set/export.
  if (seg.bin === 'env' || seg.bin === 'printenv' || seg.bin === 'set' || seg.bin === 'export') return false;

  // Always check input redirections BEFORE any command-specific early return (e.g. `git log < /etc/passwd`).
  if (seg.inputRedirections.some((redir) => looksLikePath(redir) && isPathOutside(redir))) return false;

  // Keep external network fetch commands (`curl`) gated under normal approval policy / optional AI Auto-Review
  // rather than zero-approval `safe_readonly` so prompt-injected URL-path exfiltration cannot bypass approval.
  if (seg.bin === 'curl') {
    return false;
  }
  if (seg.bin === 'gh') {
    if (seg.args.some((arg) => looksLikePath(arg) && isPathOutside(arg))) return false;
    return isSafeReadonlyGh(seg.args);
  }
  if (seg.bin === 'git') {
    return isSafeReadonlyGit(seg.args, isPathOutside, looksLikePath);
  }

  // Reject any explicit path argument pointing outside workspace/tmp/authorized read-only dirs.
  const pathOperands = seg.args.filter(looksLikePath);
  if (pathOperands.some((p) => isPathOutside(p))) return false;

  if (isSafeReadonlyBinWithArgs(seg.bin, seg.args)) return true;

  if (seg.bin === 'find') {
    return !seg.args.some(
      (a) =>
        a === '-exec' ||
        a === '-execdir' ||
        a === '-delete' ||
        a === '-ok' ||
        a === '-okdir' ||
        a === '-fprint' ||
        a === '-fprintf' ||
        a === '-fprint0' ||
        a === '-fls',
    );
  }
  if (seg.bin === 'sed') {
    return isSafeReadonlySed(seg.args);
  }
  if (seg.bin === 'awk') {
    return isSafeReadonlyAwk(seg.args);
  }
  return false;
}
