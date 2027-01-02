import type { ShellProjectProtectionReport } from '../project-shell-guard';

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
  /**
   * True when the command invokes a binary or subcommand whose primary intent is
   * outbound network access (e.g. `curl`, `ssh`, `git push`, `npm install`).
   * Offline sandbox auto-allow under `workspace_auto` stays gated when true.
   */
  hasNetworkIntent?: boolean;
  /**
   * True when the command dumps sensitive runtime context (such as the full
   * process environment via `env`/`printenv`/`export -p`) and must require
   * explicit confirmation each time with zero session-remembering.
   */
  promptEachTime?: boolean;
  /**
   * Canonical project-root-anchored `.tidehand/` and `immutableDirs` inspection
   * report computed by `inspectShellProjectProtection`.
   */
  projectProtection?: ShellProjectProtectionReport;
}

export const SAFE_READONLY_BINS: ReadonlySet<string> = new Set([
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

export const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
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

export const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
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

export const PRIVILEGED_OR_SYSTEM_BINS: ReadonlySet<string> = new Set([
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

export const SHELL_INTERPRETER_BINS: ReadonlySet<string> = new Set([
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

export const NETWORK_FETCH_BINS: ReadonlySet<string> = new Set(['curl', 'wget', 'fetch', 'http', 'httpie']);

export const CATASTROPHIC_PRIVILEGE_BINS: ReadonlySet<string> = new Set(['sudo', 'doas', 'su', 'pkexec']);

export const CATASTROPHIC_SYSTEM_BINS: ReadonlySet<string> = new Set([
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

export const NESTED_SHELL_BINS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

export const RAW_BLOCK_DEVICE_PATTERN =
  /^(?:\/dev\/(?:r?disk\d|sd[a-z]|hd[a-z]|nvme\d|vd[a-z]|xvd[a-z]|mmcblk\d|loop\d)|\\\\\.\\PhysicalDrive\d+)/i;

export const MAX_NESTED_SHELL_INSPECT_DEPTH = 3;

export const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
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

export const SYSTEM_PATH_PATTERNS: readonly RegExp[] = [
  /^\/(?:etc|proc|sys|boot|root)(?:\/|$)/i,
  /^\/private\/(?:etc|var\/db|var\/root)(?:\/|$)/i,
  /^\/(?:bin|sbin|lib(?:32|64|exec)?)(?:\/|$)/i,
  /^\/usr$/i,
  /^\/usr\/(?!local(?:\/|$))(?:bin|sbin|lib(?:32|64|exec)?|share|include)(?:\/|$)/i,
  /^\/var\/(?:log|db|root)(?:\/|$)/i,
  /^\/(?:System|Library)(?:\/|$)/i,
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$)/i,
];

export const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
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
export function extractEmbeddedSubstitutions(command: string): { substitutions: string[]; unclosed: boolean } {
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

export type Token = { kind: 'word'; value: string; hasSubstitution: boolean } | { kind: 'op'; value: string };

export function tokenizeShell(command: string): {
  tokens: Token[];
  hasSubstitution: boolean;
  hasUnclosedQuote: boolean;
} {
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
    // Decode ANSI-C quoted strings `$'...'` so obfuscated targets like `rm -rf $'/'` or `$'\x2f'`
    // cannot evade catastrophic path checks.
    if (ch === '$' && next === "'") {
      currentHasWord = true;
      let j = i + 2;
      let closed = false;
      while (j < command.length) {
        const c = command[j]!;
        if (c === "'") {
          closed = true;
          j += 1;
          break;
        }
        if (c === '\\' && j + 1 < command.length) {
          const esc = command[j + 1]!;
          if (esc === 'x' && /^[0-9a-fA-F]{1,2}/.test(command.slice(j + 2, j + 4))) {
            const hex = /^[0-9a-fA-F]{1,2}/.exec(command.slice(j + 2, j + 4))![0]!;
            current += String.fromCharCode(Number.parseInt(hex, 16));
            j += 2 + hex.length;
            continue;
          }
          if (esc === 'u' && /^[0-9a-fA-F]{1,4}/.test(command.slice(j + 2, j + 6))) {
            const hex = /^[0-9a-fA-F]{1,4}/.exec(command.slice(j + 2, j + 6))![0]!;
            current += String.fromCharCode(Number.parseInt(hex, 16));
            j += 2 + hex.length;
            continue;
          }
          if (esc === 'U' && /^[0-9a-fA-F]{1,8}/.test(command.slice(j + 2, j + 10))) {
            const hex = /^[0-9a-fA-F]{1,8}/.exec(command.slice(j + 2, j + 10))![0]!;
            const cp = Number.parseInt(hex, 16);
            if (cp <= 0x10ffff) current += String.fromCodePoint(cp);
            j += 2 + hex.length;
            continue;
          }
          if (esc === 'n') {
            current += '\n';
            j += 2;
            continue;
          }
          if (esc === 'r') {
            current += '\r';
            j += 2;
            continue;
          }
          if (esc === 't') {
            current += '\t';
            j += 2;
            continue;
          }
          if (/^[0-7]{1,3}/.test(command.slice(j + 1, j + 4))) {
            const oct = /^[0-7]{1,3}/.exec(command.slice(j + 1, j + 4))![0]!;
            current += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
            j += 1 + oct.length;
            continue;
          }
          current += esc;
          j += 2;
          continue;
        }
        current += c;
        j += 1;
      }
      if (!closed) {
        quote = "'";
        break;
      }
      i = j;
      continue;
    }
    // Bash localized double-quoted strings `$"..."` evaluate equivalently to `"..."`.
    if (ch === '$' && next === '"') {
      quote = '"';
      currentHasWord = true;
      i += 2;
      continue;
    }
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

export function isOutputRedirOp(op: string): boolean {
  return /^(?:\d*|&)>(?:>|\|)?$/.test(op) || /^(?:\d*)<>$/.test(op);
}

export function isInputRedirOp(op: string): boolean {
  return /^(?:\d*)<$/.test(op) || /^(?:\d*)<>$/.test(op);
}

export function isHeredocOp(op: string): boolean {
  return /^(?:\d*)<<[-<]?$/.test(op);
}

export function isSegmentSeparator(op: string): boolean {
  return (
    op === '|' || op === '||' || op === '&&' || op === ';' || op === '&' || op === ';;' || op === '(' || op === ')'
  );
}

export function basenameOf(word: string): string {
  const idx = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'));
  const base = (idx >= 0 ? word.slice(idx + 1) : word).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat)$/i, '');
}

export function unwrapCommand(words: string[]): { bin: string; args: string[]; isEnvOnly: boolean } {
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

export function extractPosixOperands(args: readonly string[]): string[] {
  const operands: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) continue;
    operands.push(arg);
  }
  return operands;
}

export function extractWindowsDeleteOperands(args: readonly string[]): string[] {
  const operands: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    // Windows & MSYS2 style switches: `/s`, `/q`, `//s`, `//q`, `-f`
    if (!afterDoubleDash && (/^\/\/?[A-Za-z](?::|$)/.test(arg) || arg.startsWith('-'))) {
      continue;
    }
    operands.push(arg);
  }
  return operands;
}

export function extractCmdNestedCommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (/^\/\/?[ckr]$/i.test(arg)) {
      const rest = args
        .slice(i + 1)
        .join(' ')
        .trim();
      return rest || undefined;
    }
  }
  return undefined;
}
