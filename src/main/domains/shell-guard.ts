import { homedir } from 'node:os';
import { isAbsolute, normalize, posix, resolve } from 'node:path';
import { isSensitiveWorkspacePath } from './turn-changes';

export type ShellRiskLevel = 'safe_readonly' | 'workspace_write' | 'dangerous_blocked';

export interface ShellSegment {
  rawWords: string[];
  bin: string;
  args: string[];
  inputRedirections: string[];
  outputRedirections: string[];
  hasSubstitution: boolean;
  hasHeredoc: boolean;
}

export interface ShellRiskAssessment {
  risk: ShellRiskLevel;
  /**
   * True only for catastrophic, irreversible host-destroying commands (e.g. deleting
   * `/`, `~`, or protected system directories, formatting disks, overwriting raw block
   * devices or protected system paths, fork bombs, or root privilege escalation).
   * Even `trusted` mode requires explicit approval when `catastrophic` is true, while
   * everyday dev/ops commands (`$(...)`, `source`, `git reset --hard`, `find -delete`,
   * networked commands, etc.) are allowed under `trusted`.
   */
  catastrophic: boolean;
  catastrophicReasons: string[];
  reasons: string[];
  segments: ShellSegment[];
  /**
   * Normalized session-level pre-authorization key (e.g. `run_shell:git status`),
   * strictly `undefined` for `dangerous_blocked` commands so high-risk actions
   * can never be remembered for a session.
   */
  prefixKey?: string;
  prefixLabel?: string;
}

const SAFE_READONLY_BINS: ReadonlySet<string> = new Set([
  'ls',
  'pwd',
  'echo',
  'printf',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'which',
  'type',
  'date',
  'whoami',
  'hostname',
  'uname',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'true',
  'false',
  'test',
  'id',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'tree',
  'du',
  'df',
  'ps',
  'diff',
  'cmp',
  'sort',
  'uniq',
  'cut',
  'tr',
  'column',
  'nl',
  'tac',
  'jq',
  'yq',
  'md5',
  'md5sum',
  'sha256sum',
  'shasum',
  'cksum',
  'sw_vers',
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'describe',
  'shortlog',
  'rev-list',
  'ls-tree',
  'cat-file',
  'merge-base',
  'name-rev',
]);

const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'env',
  'nohup',
  'nice',
  'ionice',
  'stdbuf',
  'timeout',
  'time',
  'command',
  'builtin',
  'caffeinate',
  'arch',
]);

const PRIVILEGED_OR_SYSTEM_BINS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'su',
  'pkexec',
  'launchctl',
  'diskutil',
  'mkfs',
  'fdisk',
  'parted',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'dd',
  'crontab',
  'csrutil',
  'dscl',
  'security',
  'osascript',
  'killall',
  'chroot',
  'mount',
  'umount',
]);

const SHELL_INTERPRETER_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'php',
  'pwsh',
]);

const NETWORK_FETCH_BINS: ReadonlySet<string> = new Set(['curl', 'wget', 'fetch', 'http', 'httpie']);

const CATASTROPHIC_PRIVILEGE_BINS: ReadonlySet<string> = new Set(['sudo', 'doas', 'su', 'pkexec']);

const CATASTROPHIC_SYSTEM_BINS: ReadonlySet<string> = new Set([
  'mkfs',
  'newfs',
  'fdisk',
  'sfdisk',
  'cfdisk',
  'parted',
  'gdisk',
  'wipefs',
  'blkdiscard',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'telinit',
  'csrutil',
]);

const NESTED_SHELL_BINS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

const RAW_BLOCK_DEVICE_PATTERN =
  /^(?:\/dev\/(?:r?disk\d|sd[a-z]|hd[a-z]|nvme\d|vd[a-z]|xvd[a-z]|mmcblk\d|loop\d)|\\\\\.\\PhysicalDrive\d+)/i;

const MAX_NESTED_SHELL_INSPECT_DEPTH = 3;

const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-I',
  '-J',
  '-L',
  '-n',
  '-P',
  '-s',
  '-d',
  '-E',
  '-a',
  '--replace',
  '--max-args',
  '--max-procs',
  '--max-lines',
  '--max-chars',
  '--delimiter',
  '--eof',
  '--arg-file',
  '--process-slot-var',
]);

const SYSTEM_PATH_PATTERNS: readonly RegExp[] = [
  /^\/(?:etc|proc|sys|boot|root)(?:\/|$)/i,
  /^\/private\/(?:etc|var\/db|var\/root)(?:\/|$)/i,
  /^\/(?:bin|sbin|lib(?:32|64|exec)?)(?:\/|$)/i,
  /^\/usr$/i,
  /^\/usr\/(?!local(?:\/|$))(?:bin|sbin|lib(?:32|64|exec)?|share|include)(?:\/|$)/i,
  /^\/var\/(?:log|db|root)(?:\/|$)/i,
  /^\/(?:System|Library)(?:\/|$)/i,
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$)/i,
];

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(?:^|[\\/])\.aws(?:[\\/]|$)/i,
  /(?:^|[\\/])\.gnupg(?:[\\/]|$)/i,
  /(?:^|[\\/])\.kube(?:[\\/]|$)/i,
  /(?:^|[\\/])\.docker[\\/]config\.json$/i,
  /(?:^|[\\/])\.claude(?:[\\/]|$)/i,
  /(?:^|[\\/])\.codex(?:[\\/]|$)/i,
  /(?:^|[\\/])Library[\\/]Keychains(?:[\\/]|$)/i,
  /(?:^|[\\/])\.(?:npmrc|pypirc|netrc|git-credentials)$/i,
  /(?:^|[\\/])\.env(?:\.[^\\/]+)?$/i,
  /(?:^|[\\/])(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

/**
 * Reads a balanced `$(...)`, `<(...)`, or `>(...)` substitution starting at the `(` index.
 * Respects nested parentheses, single/double quotes, backticks, and backslash escapes.
 */
function scanBalancedSub(command: string, openParenIdx: number): { endIdx: number; inner: string; closed: boolean } {
  let i = openParenIdx + 1;
  let parenDepth = 1;
  let quote: "'" | '"' | null = null;
  let inBacktick = false;

  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (inBacktick) {
      if (ch === '\\' && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === '`') inBacktick = false;
      i += 1;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        return { endIdx: i, inner: command.slice(openParenIdx + 1, i), closed: true };
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return { endIdx: command.length - 1, inner: command.slice(openParenIdx + 1), closed: false };
}

/**
 * Reads a backtick substitution starting at the opening `` ` `` index.
 */
function scanBacktickSub(command: string, openTickIdx: number): { endIdx: number; inner: string; closed: boolean } {
  let i = openTickIdx + 1;
  let inner = '';
  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (ch === '\\' && next !== undefined) {
      if (next === '$' || next === '`' || next === '\\') {
        inner += next;
      } else {
        inner += ch + next;
      }
      i += 2;
      continue;
    }
    if (ch === '`') {
      return { endIdx: i, inner, closed: true };
    }
    inner += ch;
    i += 1;
  }
  return { endIdx: command.length - 1, inner, closed: false };
}

/**
 * Extracts all executable command/process substitutions (`$(...)`, `` `...` ``,
 * `<(...)`, `>(...)`) from a shell string while ignoring single-quoted literals.
 */
function extractEmbeddedSubstitutions(command: string): { substitutions: string[]; unclosed: boolean } {
  const substitutions: string[] = [];
  let unclosed = false;
  let quote: "'" | '"' | null = null;
  let i = 0;

  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        const sub = scanBalancedSub(command, i + 1);
        if (sub.inner.trim()) substitutions.push(sub.inner);
        if (!sub.closed) unclosed = true;
        i = sub.endIdx + 1;
        continue;
      }
      if (ch === '`') {
        const sub = scanBacktickSub(command, i);
        if (sub.inner.trim()) substitutions.push(sub.inner);
        if (!sub.closed) unclosed = true;
        i = sub.endIdx + 1;
        continue;
      }
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === '\\' && next !== undefined) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const sub = scanBalancedSub(command, i + 1);
      if (sub.inner.trim()) substitutions.push(sub.inner);
      if (!sub.closed) unclosed = true;
      i = sub.endIdx + 1;
      continue;
    }
    if (ch === '`') {
      const sub = scanBacktickSub(command, i);
      if (sub.inner.trim()) substitutions.push(sub.inner);
      if (!sub.closed) unclosed = true;
      i = sub.endIdx + 1;
      continue;
    }
    i += 1;
  }

  return { substitutions, unclosed };
}

type Token = { kind: 'word'; value: string; hasSubstitution: boolean } | { kind: 'op'; value: string };

function tokenizeShell(command: string): { tokens: Token[]; hasSubstitution: boolean; hasUnclosedQuote: boolean } {
  const tokens: Token[] = [];
  let current = '';
  let currentHasWord = false;
  let currentHasSub = false;
  let globalHasSub = false;
  let quote: "'" | '"' | null = null;
  let i = 0;

  const flushWord = () => {
    if (currentHasWord) {
      tokens.push({ kind: 'word', value: current, hasSubstitution: currentHasSub });
      current = '';
      currentHasWord = false;
      currentHasSub = false;
    }
  };

  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      currentHasWord = true;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
        } else {
          current += ch + next;
        }
        currentHasWord = true;
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        currentHasWord = true;
        i += 1;
        continue;
      }
      if ((ch === '$' && next === '(') || ch === '`') {
        currentHasSub = true;
        globalHasSub = true;
      }
      current += ch;
      currentHasWord = true;
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === '\\' && next !== undefined) {
      if (next !== '\n') {
        current += next;
        currentHasWord = true;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      currentHasWord = true;
      i += 1;
      continue;
    }
    if (ch === '#' && !currentHasWord) {
      const nl = command.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushWord();
      i += 1;
      continue;
    }
    if (ch === '\n') {
      flushWord();
      tokens.push({ kind: 'op', value: ';' });
      i += 1;
      continue;
    }

    // Command substitution / process substitution: consume balanced block as part of current word
    // so internal spaces/parens do not corrupt outer segment boundaries.
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const sub = scanBalancedSub(command, i + 1);
      currentHasSub = true;
      globalHasSub = true;
      current += command.slice(i, sub.endIdx + 1);
      currentHasWord = true;
      i = sub.endIdx + 1;
      continue;
    }
    if (ch === '`') {
      const sub = scanBacktickSub(command, i);
      currentHasSub = true;
      globalHasSub = true;
      current += command.slice(i, sub.endIdx + 1);
      currentHasWord = true;
      i = sub.endIdx + 1;
      continue;
    }

    // Multi-character operators & redirections
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|') || (ch === ';' && next === ';')) {
      flushWord();
      tokens.push({ kind: 'op', value: ch + next });
      i += 2;
      continue;
    }
    if ((ch === '&' && next === '>') || (ch === '>' && (next === '>' || next === '|' || next === '&'))) {
      flushWord();
      if (ch === '&' && next === '>' && command[i + 2] === '>') {
        tokens.push({ kind: 'op', value: '&>>' });
        i += 3;
      } else {
        tokens.push({ kind: 'op', value: ch + next });
        i += 2;
      }
      continue;
    }
    if (ch === '<' && (next === '<' || next === '>' || next === '&')) {
      flushWord();
      if (ch === '<' && next === '<' && (command[i + 2] === '<' || command[i + 2] === '-')) {
        tokens.push({ kind: 'op', value: ch + next + command[i + 2]! });
        i += 3;
      } else {
        tokens.push({ kind: 'op', value: ch + next });
        i += 2;
      }
      continue;
    }
    // Numeric fd prefix before redirection, e.g. `2>` or `1>>`
    if (/^\d+$/.test(current) && (ch === '>' || ch === '<')) {
      const fd = current;
      current = '';
      currentHasWord = false;
      currentHasSub = false;
      let op = ch;
      let step = 1;
      if (ch === '>' && (next === '>' || next === '|' || next === '&')) {
        op += next;
        step = 2;
      } else if (ch === '<' && (next === '<' || next === '>' || next === '&')) {
        op += next;
        step = 2;
      }
      tokens.push({ kind: 'op', value: fd + op });
      i += step;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&' || ch === '>' || ch === '<' || ch === '(' || ch === ')') {
      flushWord();
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }

    current += ch;
    currentHasWord = true;
    i += 1;
  }

  flushWord();
  return { tokens, hasSubstitution: globalHasSub, hasUnclosedQuote: quote !== null };
}

function isOutputRedirOp(op: string): boolean {
  return /^(?:\d*|&)>(?:>|\|)?$/.test(op) || /^(?:\d*)<>$/.test(op);
}

function isInputRedirOp(op: string): boolean {
  return /^(?:\d*)<$/.test(op) || /^(?:\d*)<>$/.test(op);
}

function isHeredocOp(op: string): boolean {
  return /^(?:\d*)<<[-<]?$/.test(op);
}

function isSegmentSeparator(op: string): boolean {
  return (
    op === '|' || op === '||' || op === '&&' || op === ';' || op === '&' || op === ';;' || op === '(' || op === ')'
  );
}

function basenameOf(word: string): string {
  const idx = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'));
  return (idx >= 0 ? word.slice(idx + 1) : word).toLowerCase();
}

function unwrapCommand(words: string[]): { bin: string; args: string[]; isEnvOnly: boolean } {
  let idx = 0;
  let sawEnvWrapper = false;
  while (idx < words.length) {
    const word = words[idx]!;
    // Strip POSIX command-group / negation prefixes (`{ rm -rf /; }`, `! rm -rf /`).
    if ((word === '{' || word === '!') && idx + 1 < words.length) {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      idx += 1;
      continue;
    }
    const base = basenameOf(word);
    if (!COMMAND_WRAPPERS.has(base)) break;
    if (base === 'env') sawEnvWrapper = true;
    idx += 1;
    // Skip short/long wrapper flags before the inner command.
    while (idx < words.length) {
      const flag = words[idx]!;
      if (flag === '--') {
        idx += 1;
        break;
      }
      if (base === 'timeout' && (/^-\w/.test(flag) || /^\d+(?:\.\d+)?[smhd]?$/.test(flag))) {
        idx += 1;
        continue;
      }
      if (base === 'nice' && (flag === '-n' || /^-\d+$/.test(flag))) {
        idx += flag === '-n' ? 2 : 1;
        continue;
      }
      if (
        base === 'env' &&
        (/^[A-Za-z_][A-Za-z0-9_]*=/.test(flag) || flag === '-u' || flag === '-i' || flag === '-0')
      ) {
        idx += flag === '-u' ? 2 : 1;
        continue;
      }
      if (flag.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  if (idx >= words.length) {
    return { bin: sawEnvWrapper ? 'env' : '', args: [], isEnvOnly: sawEnvWrapper };
  }
  return {
    bin: basenameOf(words[idx]!),
    args: words.slice(idx + 1),
    isEnvOnly: false,
  };
}

function normalizedHostHomeDir(): string {
  try {
    const raw = homedir().replace(/\\/g, '/').trim();
    if (!raw) return '';
    return posix.normalize(raw).replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

/**
 * Normalizes a POSIX-like path token (collapsing `/./`, `/tmp/..`, duplicate slashes,
 * and expanding `~` / `$HOME` / `${HOME}` when traversing with `.` or `..`) so path
 * traversal tricks cannot evade catastrophic deletion or system-path guards.
 */
function normalizeSafetyPath(candidate: string): string {
  const cleaned = candidate.replace(/\\/g, '/').trim();
  if (!cleaned) return '';

  const home = normalizedHostHomeDir();
  if (home && home !== '/') {
    const homePrefixMatch = /^(?:~|\$\{?HOME\}?)(?:\/(.*))?$/.exec(cleaned);
    if (homePrefixMatch) {
      const rest = homePrefixMatch[1];
      if (rest === undefined || rest === '') return home;
      const joined = `${home}/${rest}`;
      const norm = posix.normalize(joined);
      return norm === '/' ? '/' : norm.replace(/\/+$/, '');
    }
  }

  if (cleaned.startsWith('/')) {
    const norm = posix.normalize(cleaned);
    return norm === '/' ? '/' : norm.replace(/\/+$/, '');
  }

  return cleaned.replace(/\/+$/, '') || cleaned;
}

function isProtectedSystemPath(candidate: string): boolean {
  const raw = candidate.replace(/\\/g, '/').trim();
  if (raw === '/dev/null' || raw === '/dev/stdout' || raw === '/dev/stderr') return false;
  const normalized = normalizeSafetyPath(raw);
  if (normalized === '/dev/null' || normalized === '/dev/stdout' || normalized === '/dev/stderr') return false;
  return SYSTEM_PATH_PATTERNS.some((re) => re.test(normalized));
}

function isRawBlockDevicePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (RAW_BLOCK_DEVICE_PATTERN.test(trimmed)) return true;
  if (trimmed.startsWith('/')) {
    return RAW_BLOCK_DEVICE_PATTERN.test(posix.normalize(trimmed));
  }
  return false;
}

function isCatastrophicDeletionTarget(candidate: string): boolean {
  const raw = candidate.replace(/\\/g, '/').trim();
  if (!raw) return false;
  const rawTrimmed = raw.replace(/\/+$/, '') || '/';
  const normalized = normalizeSafetyPath(raw);
  const home = normalizedHostHomeDir();

  for (const target of [rawTrimmed, normalized]) {
    if (
      target === '/' ||
      target === '/*' ||
      target === '~' ||
      target === '~/*' ||
      target === '/Users' ||
      target === '/Users/*' ||
      target === '/home' ||
      target === '/home/*' ||
      target === '/Applications' ||
      target === '/Applications/*' ||
      target === '/usr' ||
      target === '/usr/*' ||
      target === '/var' ||
      target === '/var/*' ||
      target === '/private' ||
      target === '/private/*' ||
      (home && home !== '/' && (target === home || target === `${home}/*`)) ||
      /^\$\{?HOME\}?(?:\/\*?)?$/.test(target) ||
      /^\.\.(?:\/\.\.)*$/.test(target) ||
      /^[A-Za-z]:(?:\/\*?)?$/i.test(target)
    ) {
      return true;
    }
  }
  return isProtectedSystemPath(normalized);
}

function isCatastrophicDiskutilArgs(args: readonly string[]): boolean {
  const subcommands = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
  const first = subcommands[0];
  if (!first) return false;
  if (
    first.startsWith('erase') ||
    first.startsWith('partition') ||
    first === 'zerodisk' ||
    first === 'randomdisk' ||
    first === 'secureerase' ||
    first === 'reformat' ||
    first === 'unmountdisk' ||
    first === 'resetfusion'
  ) {
    return true;
  }
  if (first === 'apfs') {
    const second = subcommands[1] ?? '';
    return second.startsWith('delete') || second.startsWith('erase') || second.startsWith('destroy');
  }
  return false;
}

function extractNestedShellCommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '-c' || arg === '-lc' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))) {
      let nextIdx = i + 1;
      // POSIX shells allow an optional `--` or `-` option terminator between `-c` and the script body.
      while (nextIdx < args.length && (args[nextIdx] === '--' || args[nextIdx] === '-')) {
        nextIdx += 1;
      }
      const next = args[nextIdx];
      if (next && next.trim()) return next;
    }
  }
  return undefined;
}

function unwrapExecArgs(args: readonly string[]): string[] {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx]!;
    if (token === '--') {
      idx += 1;
      break;
    }
    if (token === '-a') {
      idx += 2;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      idx += 1;
      continue;
    }
    break;
  }
  return args.slice(idx);
}

function unwrapXargsTargetWords(args: readonly string[]): string[] {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx]!;
    if (token === '--') {
      idx += 1;
      break;
    }
    if (XARGS_VALUE_FLAGS.has(token)) {
      idx += 2;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      idx += 1;
      continue;
    }
    break;
  }
  return args.slice(idx);
}

function extractPipeOperandTokens(leftSeg: ShellSegment): string[] {
  const tokens: string[] = [];
  for (const arg of leftSeg.args) {
    if (arg.startsWith('-')) continue;
    // Expand escaped newlines/nulls commonly emitted by `printf '%s\0' /` or `echo "/ /etc"`.
    const expanded = arg.replace(/\\n|\\t|\\0/g, ' ');
    for (const part of expanded.split(/[\s\0]+/)) {
      const cleaned = part.trim().replace(/^['"]|['"]$/g, '');
      if (cleaned) tokens.push(cleaned);
    }
  }
  return tokens;
}

function checkSegmentCatastrophic(
  seg: ShellSegment,
  workspaceRoot: string | undefined,
  catastrophicReasons: string[],
  depth: number,
): void {
  const { bin, args } = seg;

  if (CATASTROPHIC_PRIVILEGE_BINS.has(bin)) {
    catastrophicReasons.push(`Privileged root escalation command "${bin}" requires explicit approval`);
  }
  if (CATASTROPHIC_SYSTEM_BINS.has(bin) || bin.startsWith('mkfs.') || bin.startsWith('newfs_')) {
    catastrophicReasons.push(`Catastrophic disk or system command "${bin}" requires explicit approval`);
  }
  if (bin === 'init' && args.some((a) => a === '0' || a === '6')) {
    catastrophicReasons.push('System halt/reboot via init requires explicit approval');
  }
  if (bin === 'diskutil' && isCatastrophicDiskutilArgs(args)) {
    catastrophicReasons.push('Destructive diskutil operation requires explicit approval');
  }
  if (bin === 'dd') {
    for (const arg of args) {
      if (arg.toLowerCase().startsWith('of=')) {
        const target = arg.slice(3);
        if (isRawBlockDevicePath(target) || isProtectedSystemPath(target)) {
          catastrophicReasons.push(`Raw disk or system write via dd (${target}) requires explicit approval`);
        }
      }
    }
  }
  if (bin === 'shred') {
    for (const arg of args.filter((a) => !a.startsWith('-'))) {
      if (isRawBlockDevicePath(arg) || isProtectedSystemPath(arg)) {
        catastrophicReasons.push(`Destructive shred targeting system/device path (${arg}) requires explicit approval`);
      }
    }
  }

  for (const out of seg.outputRedirections) {
    if (isProtectedSystemPath(out) || isRawBlockDevicePath(out)) {
      catastrophicReasons.push(`Output redirection targets protected system or device path: ${out}`);
    }
  }

  if (bin === 'rm' || bin === 'rmdir') {
    const operands = args.filter((a) => !a.startsWith('-'));
    for (const op of operands) {
      if (isCatastrophicDeletionTarget(op)) {
        catastrophicReasons.push(`Catastrophic deletion target blocked: ${op}`);
      }
    }
  }

  if (bin === 'find') {
    const hasDelete = args.includes('-delete');
    const execIdx = args.findIndex((a) => a === '-exec' || a === '-execdir');
    const execBin = execIdx >= 0 && args[execIdx + 1] ? basenameOf(args[execIdx + 1]!) : '';
    const isDestructiveFind = hasDelete || execBin === 'rm' || execBin === 'rmdir' || execBin === 'shred';
    if (isDestructiveFind) {
      const roots: string[] = [];
      for (const arg of args) {
        if (arg.startsWith('-') || arg === '!' || arg === '(') break;
        roots.push(arg);
      }
      for (const root of roots) {
        if (isCatastrophicDeletionTarget(root)) {
          catastrophicReasons.push(`Destructive find targeting critical path: ${root}`);
        }
      }
    }
  }

  if (bin === 'chmod' || bin === 'chown') {
    for (const arg of args) {
      if (!looksLikePathToken(arg)) continue;
      const norm = normalizeSafetyPath(arg);
      if (
        norm === '/' ||
        norm === '/*' ||
        norm === '/Users' ||
        norm === '/home' ||
        norm === '/Applications' ||
        norm === '/usr' ||
        isProtectedSystemPath(arg)
      ) {
        catastrophicReasons.push(`System permission/ownership change (${bin} ${arg}) requires explicit approval`);
      }
    }
  }

  if (
    bin === 'cp' ||
    bin === 'mv' ||
    bin === 'ln' ||
    bin === 'install' ||
    bin === 'rsync' ||
    bin === 'tee' ||
    bin === 'truncate'
  ) {
    const operands = args.filter((a) => !a.startsWith('-'));
    const destCandidates = bin === 'tee' || bin === 'truncate' ? operands : operands.slice(-1);
    for (const dest of destCandidates) {
      if (isProtectedSystemPath(dest) || isRawBlockDevicePath(dest)) {
        catastrophicReasons.push(`Write command "${bin}" targets protected system or device path: ${dest}`);
      }
    }
  }

  // Recursively inspect `exec` wrappers without altering `ask`/`workspace_auto` danger flags.
  if (bin === 'exec') {
    const innerWords = unwrapExecArgs(args);
    if (innerWords.length > 0) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push('Nested exec wrapper exceeded maximum inspection depth');
      } else {
        const inner = unwrapCommand(innerWords);
        if (inner.bin) {
          checkSegmentCatastrophic(
            {
              rawWords: innerWords,
              bin: inner.bin,
              args: inner.args,
              inputRedirections: seg.inputRedirections,
              outputRedirections: seg.outputRedirections,
              hasSubstitution: seg.hasSubstitution,
              hasHeredoc: seg.hasHeredoc,
            },
            workspaceRoot,
            catastrophicReasons,
            depth + 1,
          );
        }
      }
    }
  }

  // Recursively inspect `eval` payloads; fail closed if recursion depth is exceeded.
  if (bin === 'eval') {
    const evalArgs = args[0] === '--' ? args.slice(1) : args;
    const joined = evalArgs.join(' ').trim();
    if (joined) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push('Dynamic eval payload exceeded maximum inspection depth');
      } else {
        const nested = assessShellCommandInternal(joined, workspaceRoot, depth + 1);
        if (nested.catastrophic) {
          for (const reason of nested.catastrophicReasons) {
            catastrophicReasons.push(`Dynamic eval: ${reason}`);
          }
        }
      }
    }
  }

  // Inspect direct `xargs <cmd> ...` targets (pipe-supplied targets are checked alongside pipe links).
  if (bin === 'xargs') {
    const innerWords = unwrapXargsTargetWords(args);
    if (innerWords.length > 0) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push('Nested xargs target exceeded maximum inspection depth');
      } else {
        const inner = unwrapCommand(innerWords);
        if (inner.bin) {
          checkSegmentCatastrophic(
            {
              rawWords: innerWords,
              bin: inner.bin,
              args: inner.args,
              inputRedirections: seg.inputRedirections,
              outputRedirections: seg.outputRedirections,
              hasSubstitution: seg.hasSubstitution,
              hasHeredoc: seg.hasHeredoc,
            },
            workspaceRoot,
            catastrophicReasons,
            depth + 1,
          );
        }
      }
    }
  }

  // Recursively inspect nested shell invocations (e.g. `bash -c "rm -rf /"`) so catastrophic
  // commands cannot bypass the narrow trusted floor, while benign scripts like `bash -c "pnpm test"` pass.
  // Fail closed when recursion depth exceeds MAX_NESTED_SHELL_INSPECT_DEPTH.
  if (NESTED_SHELL_BINS.has(bin)) {
    const inner = extractNestedShellCommand(args);
    if (inner) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push(`Nested shell (${bin} -c) exceeded maximum inspection depth`);
      } else {
        const nested = assessShellCommandInternal(inner, workspaceRoot, depth + 1);
        if (nested.catastrophic) {
          for (const reason of nested.catastrophicReasons) {
            catastrophicReasons.push(`Nested shell (${bin} -c): ${reason}`);
          }
        }
      }
    }
  }
}

function isSensitiveTarget(candidate: string): boolean {
  const cleaned = candidate.replace(/^~/, '/home/user');
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(cleaned))) return true;
  if (isSensitiveWorkspacePath(candidate)) return true;
  return false;
}

function isPathOutsideWorkspace(candidate: string, workspaceRoot?: string): boolean {
  if (!candidate || candidate === '-' || candidate.startsWith('-')) return false;
  if (candidate === '/dev/null' || candidate === '/dev/stdout' || candidate === '/dev/stderr') return false;
  if (candidate.startsWith('http://') || candidate.startsWith('https://')) return false;
  if (candidate.startsWith('~/') || candidate === '~' || candidate.includes('$HOME')) return true;
  if (!workspaceRoot) return isAbsolute(candidate);
  const normRoot = normalize(resolve(workspaceRoot));
  if (isAbsolute(candidate)) {
    const normCand = normalize(resolve(candidate));
    if (normCand === '/tmp' || normCand.startsWith('/tmp/') || normCand.startsWith('/private/tmp/')) {
      return false;
    }
    return normCand !== normRoot && !normCand.startsWith(`${normRoot}/`);
  }
  if (candidate.includes('..')) {
    const normCand = normalize(resolve(normRoot, candidate));
    return normCand !== normRoot && !normCand.startsWith(`${normRoot}/`);
  }
  return false;
}

function looksLikePathToken(token: string): boolean {
  if (!token || token.startsWith('-')) return false;
  return (
    token.includes('/') ||
    token.includes('\\') ||
    token.startsWith('~') ||
    token.startsWith('.') ||
    token.includes('$HOME')
  );
}

function checkSegmentDanger(seg: ShellSegment, workspaceRoot: string | undefined, reasons: string[]): void {
  const { bin, args } = seg;

  if (seg.hasSubstitution) {
    reasons.push('Command or process substitution is blocked from auto-approval');
  }
  if (PRIVILEGED_OR_SYSTEM_BINS.has(bin)) {
    reasons.push(`Privileged or system command "${bin}" requires explicit review`);
  }
  if (bin === 'eval' || bin === 'exec' || bin === 'source' || bin === '.') {
    reasons.push(`Dynamic shell evaluation "${bin}" is high risk`);
  }
  if (
    (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash') &&
    args.some((a) => a === '-c' || a === '-lc')
  ) {
    reasons.push(`Nested shell invocation "${bin} -c" requires explicit review`);
  }

  // Inspect all tokens and redirections for sensitive credential paths.
  const allTargets = [...seg.rawWords, ...seg.inputRedirections, ...seg.outputRedirections];
  for (const target of allTargets) {
    if (isSensitiveTarget(target)) {
      reasons.push(`Sensitive credential path referenced: ${target.slice(0, 80)}`);
      break;
    }
  }

  // Output redirections to system paths or outside workspace.
  for (const out of seg.outputRedirections) {
    if (isProtectedSystemPath(out)) {
      reasons.push(`Output redirection targets protected system path: ${out}`);
    } else if (isPathOutsideWorkspace(out, workspaceRoot)) {
      reasons.push(`Output redirection targets path outside workspace: ${out}`);
    }
  }

  // Destructive rm checks.
  if (bin === 'rm' || bin === 'rmdir') {
    const hasRecursive = args.some((a) => a === '--recursive' || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a)));
    const operands = args.filter((a) => !a.startsWith('-'));
    for (const op of operands) {
      const trimmed = op.replace(/\/+$/, '') || '/';
      if (
        trimmed === '/' ||
        trimmed === '~' ||
        trimmed === '$HOME' ||
        trimmed === '..' ||
        trimmed === '/*' ||
        isProtectedSystemPath(op)
      ) {
        reasons.push(`Destructive deletion target blocked: ${op}`);
      } else if (hasRecursive && isPathOutsideWorkspace(op, workspaceRoot)) {
        reasons.push(`Recursive deletion outside workspace: ${op}`);
      }
    }
  }

  // chmod / chown dangerous patterns.
  if (bin === 'chmod') {
    if (args.some((a) => /(?:^|,)0?777$/.test(a) || a === 'a+rwx')) {
      reasons.push('World-writable chmod 777 is high risk');
    }
    if (
      args.some((a) => looksLikePathToken(a) && (isProtectedSystemPath(a) || isPathOutsideWorkspace(a, workspaceRoot)))
    ) {
      reasons.push('chmod outside workspace requires explicit review');
    }
  }
  if (bin === 'chown') {
    reasons.push('Ownership change (chown) requires explicit review');
  }

  // File copy/move/write targeting protected system paths or outside workspace.
  if (
    bin === 'cp' ||
    bin === 'mv' ||
    bin === 'ln' ||
    bin === 'install' ||
    bin === 'rsync' ||
    bin === 'tee' ||
    bin === 'truncate'
  ) {
    const operands = args.filter((a) => !a.startsWith('-'));
    const destCandidates = bin === 'tee' || bin === 'truncate' ? operands : operands.slice(-1);
    for (const dest of destCandidates) {
      if (isProtectedSystemPath(dest)) {
        reasons.push(`Write command "${bin}" targets protected system path: ${dest}`);
      } else if (isPathOutsideWorkspace(dest, workspaceRoot)) {
        reasons.push(`Write command "${bin}" targets outside workspace: ${dest}`);
      }
    }
  }

  // find with -exec / -delete
  if (bin === 'find' && args.some((a) => a === '-exec' || a === '-execdir' || a === '-delete' || a === '-ok')) {
    reasons.push('find with -exec/-delete can mutate arbitrary files');
  }

  // Destructive git operations
  if (bin === 'git') {
    const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (sub === 'push' && args.some((a) => a === '-f' || a === '--force' || a === '--force-with-lease')) {
      reasons.push('Force git push is destructive');
    }
    if (sub === 'reset' && args.includes('--hard')) {
      reasons.push('git reset --hard discards uncommitted work');
    }
    if (sub === 'clean' && args.some((a) => /^-[A-Za-z]*f/.test(a))) {
      reasons.push('git clean -f permanently removes untracked files');
    }
    if (
      args.some(
        (a) => a === '-c' || a === '--config-env' || a.startsWith('--exec-path') || a.startsWith('--upload-pack'),
      )
    ) {
      reasons.push('git config/exec override flag requires explicit review');
    }
  }
}

function isSegmentSafeReadonly(seg: ShellSegment, workspaceRoot: string | undefined): boolean {
  if (!seg.bin || seg.hasSubstitution || seg.hasHeredoc) return false;
  if (seg.outputRedirections.some((out) => out !== '/dev/null')) return false;

  // Reject bare env/printenv/set
  if (seg.bin === 'env' || seg.bin === 'printenv' || seg.bin === 'set' || seg.bin === 'export') return false;

  // Reject any explicit path argument pointing outside workspace/tmp
  const pathOperands = [...seg.args, ...seg.inputRedirections].filter(looksLikePathToken);
  if (pathOperands.some((p) => isPathOutsideWorkspace(p, workspaceRoot))) return false;

  if (SAFE_READONLY_BINS.has(seg.bin)) return true;

  if (seg.bin === 'find') {
    return !seg.args.some(
      (a) => a === '-exec' || a === '-execdir' || a === '-delete' || a === '-ok' || a === '-fprint',
    );
  }
  if (seg.bin === 'sed') {
    return !seg.args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place');
  }
  if (seg.bin === 'awk') {
    return !seg.args.some((a) => /\bsystem\s*\(|\bgetline\b|>\s*["']/.test(a));
  }
  if (seg.bin === 'git') {
    const sub = seg.args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (!sub) return false;
    if (SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
    if (sub === 'branch') {
      return !seg.args.some(
        (a) => a === '-d' || a === '-D' || a === '-m' || a === '-M' || a === '-c' || a === '-C' || a === '-f',
      );
    }
    if (sub === 'tag') {
      return seg.args.includes('-l') || seg.args.includes('--list') || seg.args.length === 1;
    }
    return false;
  }
  return false;
}

function derivePrefix(segments: readonly ShellSegment[]): { key: string; label: string } | undefined {
  const nonEmpty = segments.filter((s) => s.bin);
  if (nonEmpty.length === 0 || nonEmpty.length > 3) return undefined;
  const parts = nonEmpty.map((seg) => {
    const firstSub = seg.args.find(
      (a) => /^[a-z0-9][a-z0-9:_-]{0,31}$/i.test(a) && !a.includes('/') && !a.includes('.'),
    );
    if (
      (seg.bin === 'git' ||
        seg.bin === 'npm' ||
        seg.bin === 'pnpm' ||
        seg.bin === 'yarn' ||
        seg.bin === 'cargo' ||
        seg.bin === 'docker' ||
        seg.bin === 'gh') &&
      firstSub
    ) {
      return `${seg.bin} ${firstSub}`;
    }
    return seg.bin;
  });
  const label = parts.join(' | ');
  return { key: `run_shell:${label.toLowerCase()}`, label };
}

/**
 * Deterministic POSIX shell lexical, pipeline, and input-redirection risk classifier.
 */
export function assessShellCommand(command: string, workspaceRoot?: string): ShellRiskAssessment {
  return assessShellCommandInternal(command, workspaceRoot, 0);
}

function assessShellCommandInternal(
  command: string,
  workspaceRoot: string | undefined,
  depth: number,
): ShellRiskAssessment {
  const trimmed = command.trim();
  const reasons: string[] = [];
  const catastrophicReasons: string[] = [];

  if (!trimmed) {
    return {
      risk: 'dangerous_blocked',
      catastrophic: true,
      catastrophicReasons: ['Empty command'],
      reasons: ['Empty command'],
      segments: [],
    };
  }

  // Fork bomb / raw null-byte sanity guard.
  if (trimmed.includes('\0') || /:\(\)\s*\{.*:\s*\|\s*:/.test(trimmed)) {
    const msg = 'Malformed or fork-bomb command pattern';
    return {
      risk: 'dangerous_blocked',
      catastrophic: true,
      catastrophicReasons: [msg],
      reasons: [msg],
      segments: [],
    };
  }

  const { tokens, hasSubstitution, hasUnclosedQuote } = tokenizeShell(trimmed);
  if (hasUnclosedQuote) {
    reasons.push('Unclosed quote in shell command');
  }
  if (hasSubstitution) {
    reasons.push('Shell command/process substitution requires explicit review');
  }

  const segments: ShellSegment[] = [];
  const pipeLinks: Array<{ leftIndex: number; rightIndex: number }> = [];

  let words: string[] = [];
  let inputRedirs: string[] = [];
  let outputRedirs: string[] = [];
  let segHasSub = false;
  let segHasHeredoc = false;

  const commitSegment = () => {
    if (words.length === 0 && inputRedirs.length === 0 && outputRedirs.length === 0) return;
    const unwrapped = unwrapCommand(words);
    segments.push({
      rawWords: words,
      bin: unwrapped.bin,
      args: unwrapped.args,
      inputRedirections: inputRedirs,
      outputRedirections: outputRedirs,
      hasSubstitution: segHasSub,
      hasHeredoc: segHasHeredoc,
    });
    words = [];
    inputRedirs = [];
    outputRedirs = [];
    segHasSub = false;
    segHasHeredoc = false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'word') {
      words.push(tok.value);
      if (tok.hasSubstitution) segHasSub = true;
      continue;
    }
    const op = tok.value;
    if (isSegmentSeparator(op)) {
      const prevLen = segments.length;
      commitSegment();
      if (op === '|' && segments.length > prevLen) {
        pipeLinks.push({ leftIndex: segments.length - 1, rightIndex: segments.length });
      }
      continue;
    }
    if (isHeredocOp(op)) {
      segHasHeredoc = true;
      const target = tokens[i + 1];
      if (target?.kind === 'word') i += 1;
      continue;
    }
    if (isOutputRedirOp(op) || isInputRedirOp(op)) {
      const target = tokens[i + 1];
      if (target?.kind === 'word') {
        if (isOutputRedirOp(op)) outputRedirs.push(target.value);
        if (isInputRedirOp(op)) inputRedirs.push(target.value);
        if (target.hasSubstitution) segHasSub = true;
        i += 1;
      } else {
        reasons.push(`Unresolved redirection target after "${op}"`);
      }
    }
  }
  commitSegment();

  if (segments.length === 0) {
    const fallback = reasons.length ? reasons : ['No executable command found'];
    return {
      risk: 'dangerous_blocked',
      catastrophic: true,
      catastrophicReasons: fallback,
      reasons: fallback,
      segments,
    };
  }

  // Recursively inspect all embedded command/process substitutions (`$(...)`, `` `...` ``,
  // `<(...)`, `>(...)`) so catastrophic commands hidden inside substitutions cannot bypass
  // the trusted safety floor. Fail closed when recursion depth exceeds the bound.
  const embedded = extractEmbeddedSubstitutions(trimmed);
  for (const sub of embedded.substitutions) {
    if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
      catastrophicReasons.push('Command or process substitution exceeded maximum inspection depth');
      break;
    }
    const nested = assessShellCommandInternal(sub, workspaceRoot, depth + 1);
    if (nested.catastrophic) {
      for (const reason of nested.catastrophicReasons) {
        catastrophicReasons.push(`Command substitution: ${reason}`);
      }
    }
  }
  if (embedded.unclosed && embedded.substitutions.length === 0) {
    catastrophicReasons.push('Unclosed command substitution cannot be safely verified');
  }

  // Detect curl/wget piped directly into a shell or scripting interpreter, and inspect
  // piped targets fed into `xargs rm/rmdir/chmod/chown/shred/dd`.
  for (const link of pipeLinks) {
    const left = segments[link.leftIndex];
    const right = segments[link.rightIndex];
    if (left && right && NETWORK_FETCH_BINS.has(left.bin) && SHELL_INTERPRETER_BINS.has(right.bin)) {
      reasons.push(`Remote download piped to interpreter (${left.bin} | ${right.bin})`);
    }
    if (left && right && right.bin === 'xargs') {
      const targetWords = unwrapXargsTargetWords(right.args);
      const inner = targetWords.length > 0 ? unwrapCommand(targetWords) : undefined;
      const targetBin = inner?.bin ?? '';
      if (
        targetBin === 'rm' ||
        targetBin === 'rmdir' ||
        targetBin === 'shred' ||
        targetBin === 'chmod' ||
        targetBin === 'chown' ||
        targetBin === 'dd'
      ) {
        const pipedCandidates = extractPipeOperandTokens(left);
        for (const cand of pipedCandidates) {
          if ((targetBin === 'rm' || targetBin === 'rmdir') && isCatastrophicDeletionTarget(cand)) {
            catastrophicReasons.push(`Piped xargs ${targetBin} targets catastrophic path: ${cand}`);
          } else if (
            (targetBin === 'shred' || targetBin === 'dd') &&
            (isRawBlockDevicePath(cand) || isProtectedSystemPath(cand))
          ) {
            catastrophicReasons.push(`Piped xargs ${targetBin} targets protected system/device path: ${cand}`);
          } else if (
            (targetBin === 'chmod' || targetBin === 'chown') &&
            (isCatastrophicDeletionTarget(cand) || isProtectedSystemPath(cand))
          ) {
            catastrophicReasons.push(`Piped xargs ${targetBin} targets protected system path: ${cand}`);
          }
        }
      }
    }
  }

  for (const seg of segments) {
    checkSegmentDanger(seg, workspaceRoot, reasons);
    checkSegmentCatastrophic(seg, workspaceRoot, catastrophicReasons, depth);
  }

  const uniqueCatastrophic = [...new Set(catastrophicReasons)];
  const uniqueReasons = [...new Set([...reasons, ...uniqueCatastrophic])];
  if (uniqueReasons.length > 0) {
    return {
      risk: 'dangerous_blocked',
      catastrophic: uniqueCatastrophic.length > 0,
      catastrophicReasons: uniqueCatastrophic,
      reasons: uniqueReasons,
      segments,
    };
  }

  const allReadonly = segments.every((seg) => isSegmentSafeReadonly(seg, workspaceRoot));
  const prefix = derivePrefix(segments);

  return {
    risk: allReadonly ? 'safe_readonly' : 'workspace_write',
    catastrophic: false,
    catastrophicReasons: [],
    reasons: [],
    segments,
    ...(prefix ? { prefixKey: prefix.key, prefixLabel: prefix.label } : {}),
  };
}
