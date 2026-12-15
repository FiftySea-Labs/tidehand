import { assessShellCommand, type ShellSegment } from '../policy/shell-guard';
import { unwrapCommand } from '../policy/shell-guard/parser';

const toSet = (words: string) => new Set(words.split(' '));
const POSIX_SHELL_BINS = toSet('sh bash zsh dash fish ksh csh tcsh ash');
const WINDOWS_SHELL_BINS = toSet('cmd cmd.exe');
const POWERSHELL_BINS = toSet('powershell powershell.exe pwsh pwsh.exe');
const ALWAYS_REPL_BINS = toSet('irb pry iex ghci');
const POSIX_VALUE_FLAGS = toSet('-o +o --rcfile --init-file');
const PS_EXEC_FLAGS = toSet('-c -command -f -file -e -enc -encodedcommand');

type ReplSpec = {
  interactive: ReadonlySet<string>;
  exec: ReadonlySet<string>;
  valueFlags: ReadonlySet<string>;
  shortInteractive?: string;
  checkModule?: boolean;
};

const REPL_SPECS: Readonly<Record<string, ReplSpec>> = {
  node: {
    interactive: toSet('-i --interactive'),
    exec: toSet('-e --eval -p --print -v --version -h --help'),
    valueFlags: toSet(
      '-r --require --import --loader --experimental-loader --env-file --env-file-if-exists -C --conditions --input-type -e --eval -p --print',
    ),
  },
  python: {
    interactive: toSet('-i'),
    exec: toSet('-c -V --version -h --help'),
    valueFlags: toSet('-c -m -W -X --check-hash-based-pycs'),
    shortInteractive: 'i',
    checkModule: true,
  },
  ruby: {
    interactive: new Set(),
    exec: toSet('-e -v --version -h --help'),
    valueFlags: toSet('-e -I -r -C -E -F -K --encoding'),
  },
  perl: {
    interactive: new Set(),
    exec: toSet('-e -E -v -V --version -h --help'),
    valueFlags: toSet('-e -E -I -M -m -C -x'),
  },
  php: {
    interactive: toSet('-a --interactive'),
    exec: toSet('-r -f -v --version -h --help'),
    valueFlags: toSet('-r -f -d -c -B -R -F -E'),
  },
};

function findPositionalOperand(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  let raw = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (raw) return arg;
    if (arg === '--') {
      raw = true;
      continue;
    }
    if (arg === '-') return '-';
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) return arg;
  }
  return undefined;
}

/**
 * Detects bare interactive shells and REPLs (including `-i`, `--login` alone,
 * stdin `-`/`-s` modes, and nested `exec`/`-c` wrappers) so `terminal_start`
 * never auto-allows an unconstrained interactive interpreter without approval.
 */
function detectInteractiveSegment(bin: string, args: readonly string[], depth: number): string | undefined {
  const lower = bin.toLowerCase();
  if (lower === 'exec') {
    let idx = 0;
    while (idx < args.length && args[idx]!.startsWith('-') && args[idx]!.length > 1) {
      if (args[idx] === '--') {
        idx += 1;
        break;
      }
      idx += args[idx] === '-a' ? 2 : 1;
    }
    const inner = unwrapCommand(args.slice(idx));
    return inner.bin && depth < 3 ? detectInteractiveSegment(inner.bin, inner.args, depth + 1) : undefined;
  }
  if (POSIX_SHELL_BINS.has(lower)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--') break;
      if (arg === '-i' || arg === '--interactive' || arg === '-s' || (/^-[A-Za-z]+$/.test(arg) && /[is]/.test(arg)))
        return lower;
      if (arg === '-c' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))) {
        let nextIdx = i + 1;
        while (nextIdx < args.length && (args[nextIdx] === '--' || args[nextIdx] === '-')) nextIdx += 1;
        const inner = args[nextIdx]?.trim();
        return !inner || depth >= 3
          ? lower
          : detectInteractiveShellOrRepl(inner, assessShellCommand(inner).segments, depth + 1);
      }
      if (POSIX_VALUE_FLAGS.has(arg)) i += 1;
    }
    const op = findPositionalOperand(args, POSIX_VALUE_FLAGS);
    return !op || op === '-' ? lower : undefined;
  }
  if (WINDOWS_SHELL_BINS.has(lower)) {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i]!.toLowerCase();
      if (flag === '/k') return lower;
      if (flag === '/c') {
        const inner = args
          .slice(i + 1)
          .join(' ')
          .trim();
        return !inner || depth >= 3
          ? lower
          : detectInteractiveShellOrRepl(inner, assessShellCommand(inner).segments, depth + 1);
      }
    }
    return lower;
  }
  if (POWERSHELL_BINS.has(lower)) {
    let hasExec = false;
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i]!.toLowerCase();
      if (flag === '-noexit') return lower;
      if (PS_EXEC_FLAGS.has(flag)) {
        const next = args[i + 1];
        if (!next || next === '-') return lower;
        hasExec = true;
        if ((flag === '-c' || flag === '-command') && depth < 3) {
          const nested = detectInteractiveShellOrRepl(next, assessShellCommand(next).segments, depth + 1);
          if (nested) return nested;
        }
        i += 1;
      }
    }
    const op = hasExec ? 'ok' : findPositionalOperand(args, new Set());
    return !op || op === '-' ? lower : undefined;
  }
  if (ALWAYS_REPL_BINS.has(lower)) return lower;
  const base = lower.replace(/\.exe$/, '');
  const replKey = base === 'nodejs' ? 'node' : (/^(python|ruby|perl|php)\d*(?:\.\d+)*$/.exec(base)?.[1] ?? base);
  const spec = REPL_SPECS[replKey];
  if (!spec) return undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (
      spec.interactive.has(arg) ||
      (spec.shortInteractive && /^-[A-Za-z]+$/.test(arg) && arg.includes(spec.shortInteractive))
    )
      return lower;
    if (spec.checkModule && arg === '-m') {
      const mod = args[i + 1]?.trim().toLowerCase();
      return !mod || mod === 'code' ? lower : undefined;
    }
    if (spec.exec.has(arg)) return undefined;
    if (spec.valueFlags.has(arg)) i += 1;
  }
  const op = findPositionalOperand(args, spec.valueFlags);
  return !op || op === '-' ? lower : undefined;
}

export function detectInteractiveShellOrRepl(
  _command: string,
  segments: readonly ShellSegment[],
  depth = 0,
): string | undefined {
  for (const seg of segments) {
    const matched = seg.bin ? detectInteractiveSegment(seg.bin, seg.args, depth) : undefined;
    if (matched) return matched;
  }
  return undefined;
}
