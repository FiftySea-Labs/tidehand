import type { ShellSegment } from './parser';

const SAFE_GIT_TRACE_VALUES = new Set(['', '0', '1', '2', 'true', 'false']);

const GIT_TRACE_ASSIGNMENT_RE = /^(GIT_TRACE[A-Za-z0-9_]*)=(.*)$/u;

const PKILL_SHORT_VALUE_FLAGS = new Set(['-F', '-G', '-O', '-P', '-U', '-d', '-g', '-j', '-s', '-t', '-u']);

const PKILL_LONG_VALUE_FLAGS = new Set([
  '--cgroup',
  '--delimiter',
  '--euid',
  '--group',
  '--ns',
  '--nslist',
  '--older',
  '--parent',
  '--pgroup',
  '--pidfile',
  '--session',
  '--signal',
  '--terminal',
  '--uid',
]);

const PKILL_SIGNAL_FLAG_RE = /^-(?:\d+|SIG[A-Z0-9]+|[A-Z]{2,}[0-9]*)$/u;

export interface GitTraceFileTarget {
  readonly name: string;
  readonly value: string;
}

/**
 * Extracts `GIT_TRACE*=<value>` assignments whose value writes trace logs to a
 * file path, socket (`af_unix:`), or non-standard descriptor rather than standard
 * boolean/stderr toggles (`''`, `'0'`, `'1'`, `'2'`, `'true'`, `'false'`).
 */
export function extractGitTraceFileTargets(seg: ShellSegment): GitTraceFileTarget[] {
  const candidates =
    seg.bin === 'export' || seg.bin === 'declare' || seg.bin === 'typeset'
      ? [...seg.rawWords, ...seg.args]
      : seg.rawWords;
  const seen = new Set<string>();
  const targets: GitTraceFileTarget[] = [];
  for (const word of candidates) {
    const match = GIT_TRACE_ASSIGNMENT_RE.exec(word);
    if (!match) continue;
    const name = match[1]!;
    const rawValue = match[2]!.trim();
    if (SAFE_GIT_TRACE_VALUES.has(rawValue.toLowerCase())) continue;
    const dedupKey = `${name}=${rawValue}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    targets.push({ name, value: rawValue });
  }
  return targets;
}

/**
 * Returns true when a shell segment sets any `GIT_TRACE*` variable to a file/socket/fd target.
 */
export function hasFileWritingGitTraceAssignment(seg: ShellSegment): boolean {
  return extractGitTraceFileTargets(seg).length > 0;
}

/**
 * Detects macOS/BSD `pkill` and `pgrep` invocations where option flags (`-n`, `-f`, `-9`, etc.)
 * are placed *after* the first positional pattern operand without `--`. On BSD `getopt`,
 * options after the pattern are not parsed as flags (or are treated as additional match tokens),
 * risking unintended process termination.
 */
export function findTrailingPkillOptionHazard(
  bin: string,
  args: readonly string[],
): { option: string; pattern: string } | undefined {
  if (bin !== 'pkill' && bin !== 'pgrep') return undefined;

  let firstPattern: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      // Explicit POSIX option terminator: remaining tokens are literal patterns.
      return undefined;
    }

    if (firstPattern !== undefined) {
      if (arg.startsWith('-') && arg.length > 1) {
        return { option: arg, pattern: firstPattern };
      }
      continue;
    }

    if (!arg.startsWith('-') || arg === '-') {
      firstPattern = arg;
      continue;
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      if (eqIdx < 0 && PKILL_LONG_VALUE_FLAGS.has(flagName) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }

    if (PKILL_SIGNAL_FLAG_RE.test(arg)) {
      continue;
    }

    if (arg.length === 2 && PKILL_SHORT_VALUE_FLAGS.has(arg)) {
      if (i + 1 < args.length) i += 1;
      continue;
    }

    // Bundled short flags such as `-lf` or `-fu` where the last character takes a value argument.
    const lastShortFlag = `-${arg[arg.length - 1]!}`;
    const hasAttachedValue =
      arg.length > 2 && PKILL_SHORT_VALUE_FLAGS.has(arg.slice(0, 2)) && !/^[A-Za-z]+$/u.test(arg.slice(1));
    if (!hasAttachedValue && arg.length > 2 && PKILL_SHORT_VALUE_FLAGS.has(lastShortFlag)) {
      if (i + 1 < args.length) i += 1;
    }
  }
  return undefined;
}

/**
 * Evaluates destructive or config-overriding `git` flags for `checkSegmentDanger`.
 */
export function checkGitSegmentDanger(args: readonly string[], reasons: string[]): void {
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
    args.some((a) => a === '-c' || a === '--config-env' || a.startsWith('--exec-path') || a.startsWith('--upload-pack'))
  ) {
    reasons.push('git config/exec override flag requires explicit review');
  }
}

/**
 * Derives a normalized session-level pre-authorization prefix key (e.g. `run_shell:git status`)
 * for safe multi-segment commands up to 3 segments.
 */
export function deriveShellSegmentPrefix(
  segments: readonly ShellSegment[],
): { key: string; label: string } | undefined {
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
